/**
 * Wait out a broadcast stack that is still warming up after a restart.
 *
 * Every merge to `main` triggers CD, which stops the app units and starts
 * them again, and both recovery paths (`broadcastFreezeWatchdog` on the host
 * and `remote-recover-stream` over SSH) restart them too. The scheduled
 * health check knows nothing about those restarts. In the 2026-12-18 01:50
 * incident the CD deploy had brought the units back 25 seconds before the
 * delivered-picture check opened the watch page: the freshly started OBS and
 * browser delivered only 9-14 fps while audio and the media clock advanced,
 * so the check reported `stream-unhealthy`, opened a fresh issue and the
 * workflow restarted the whole stack again. The picture recovers on its own
 * once the new encoder has settled, so a measurement taken inside that window
 * is not evidence of a broken stream.
 *
 * The decision is kept pure and the SSH read is behind the same
 * `RemoteCommand` port as the reachability probe, so tests run without a host.
 */

import { execFile } from "node:child_process";
import type { RemoteCommand } from "./remoteHealthCheck";
import { buildSshArgs } from "./remoteHealthCheck";
import {
  type ConfirmationEvidence,
  isIntermittentCollapse,
  isWarmupSignature,
} from "./streamHealthConfirmation";

/**
 * How long after the most recent app-unit (re)start a delivered-picture
 * measurement is treated as warm-up. CD finished starting the units at
 * 16:50:11 and the check still measured 9 fps at 16:50:58 (~50 s later);
 * three minutes covers that settle without skipping more than one 15-minute
 * cycle even if a restart happens right before a check.
 */
export const RESTART_WARMUP_WINDOW_MS = 180_000;

/** The units whose restart means the delivered composite was redrawn. */
export const WARMUP_SERVICE_UNITS = [
  "makamujo-xvfb.service",
  "makamujo-browser.service",
  "makamujo-obs.service",
  "makamujo-screen.service",
] as const;

/** One app unit's current state and when it last became active. */
export interface AppUnitRestartState {
  unit: string;
  active: boolean;
  /** Wall-clock milliseconds of the last transition to active, if known. */
  activeEnterMs: number | undefined;
}

export interface RestartWarmupEvidence {
  nowMs: number;
  units: readonly AppUnitRestartState[];
  /** Details of the failed `scripts/check-stream.ts` measurement, if available. */
  checkEvidence?: ConfirmationEvidence;
}

/**
 * True only when the whole app stack is active again, at least one unit
 * entered active inside the warm-up window, and the failed measurement itself
 * looks like warm-up.
 *
 * An inactive unit is not warm-up: that is a `service-down` incident and must
 * stay reportable. A missing activation time is unknown, not a fresh restart,
 * so it also falls through to reporting. Fail-open is deliberate: deferring a
 * real incident is worse than one extra issue.
 *
 * The measured picture also has to look like warm-up (issue #1880): on
 * 2026-12-30 the in-process watchdog kept restarting the broken stack every
 * ~30 s while the delivered picture was a total 0/0 fps black screen, so the
 * activation timestamp was always inside this 3-minute window. Deferring on
 * the restart timestamp alone hid a real outage for over two hours. A
 * collapsed black screen, silence or a stalled clock is not an encoder ramp
 * (the same decision {@link isWarmupSignature} uses for confirmation), so it
 * is reported and recovered even right after a restart.
 *
 * An intermittent total collapse is also not warm-up (issues #1886, #1869,
 * #1892, #1924): a picture averaging at least `SLOW_BUT_ALIVE_MIN_AVG_FPS` but
 * dropping to 0 changed frames for a whole one-second bucket in both regions
 * is the unstable composite that preceded a full black screen. The confirmer
 * already refuses to defer that signature; the restart-timestamp gate must
 * agree, otherwise a watchdog/CD restart loop keeps the stack "recently
 * restarted" and hides the outage.
 */
export const shouldDeferStreamCheck = (
  evidence: RestartWarmupEvidence,
  warmupWindowMs: number = RESTART_WARMUP_WINDOW_MS,
): boolean => {
  if (
    evidence.checkEvidence !== undefined &&
    !isWarmupSignature(evidence.checkEvidence)
  ) {
    return false;
  }
  if (
    evidence.checkEvidence !== undefined &&
    isIntermittentCollapse(evidence.checkEvidence)
  ) {
    return false;
  }
  if (evidence.units.length === 0) return false;
  let latestRestartMs = Number.NEGATIVE_INFINITY;
  for (const unit of evidence.units) {
    if (!unit.active) return false;
    if (unit.activeEnterMs === undefined) return false;
    if (unit.activeEnterMs > latestRestartMs) {
      latestRestartMs = unit.activeEnterMs;
    }
  }
  const elapsedMs = evidence.nowMs - latestRestartMs;
  return elapsedMs >= 0 && elapsedMs < warmupWindowMs;
};

/** Parse the `unit state epoch` lines printed by {@link buildRestartStateScript}. */
export const parseUnitRestartStates = (
  stdout: string,
  serviceUnits: readonly string[] = WARMUP_SERVICE_UNITS,
): AppUnitRestartState[] => {
  const parsed = new Map<string, AppUnitRestartState>();
  for (const rawLine of stdout.split("\n")) {
    const fields = rawLine.trim().split(/\s+/);
    const unit = fields[0];
    if (unit === undefined || !serviceUnits.includes(unit)) continue;
    // `systemctl --timestamp=unix` prints `@<seconds>` (e.g. @1765990200).
    const epochToken = (fields[2] ?? "").replace(/^@/, "");
    const epochSeconds = Number.parseInt(epochToken, 10);
    parsed.set(unit, {
      unit,
      active: fields[1] === "active",
      activeEnterMs:
        Number.isFinite(epochSeconds) && epochSeconds > 0
          ? epochSeconds * 1_000
          : undefined,
    });
  }
  return serviceUnits.map(
    (unit) =>
      parsed.get(unit) ?? { unit, active: false, activeEnterMs: undefined },
  );
};

/** One SSH round trip that reports each unit's is-active state and last start. */
export const buildRestartStateScript = (
  serviceUnits: readonly string[] = WARMUP_SERVICE_UNITS,
): string =>
  `for unit in ${serviceUnits.join(" ")}; do ` +
  `state=$(systemctl is-active "$unit" 2>/dev/null || true); ` +
  `stamp=$(systemctl show -p ActiveEnterTimestamp --timestamp=unix --value "$unit" 2>/dev/null || true); ` +
  `echo "$unit $state $stamp"; ` +
  `done`;

export interface RemoteUnitRestartReaderOptions {
  host: string;
  user?: string;
  keyPath?: string;
  serviceUnits?: readonly string[];
  command?: RemoteCommand;
  sshTimeoutMs?: number;
}

const defaultCommand: RemoteCommand = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: 20_000 },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message} ${String(stderr).trim()}`.trim()));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

/** Reads the app units' restart state over SSH; rejects when SSH fails. */
export const createRemoteUnitRestartReader = (
  options: RemoteUnitRestartReaderOptions,
): (() => Promise<AppUnitRestartState[]>) => {
  const run = options.command ?? defaultCommand;
  const serviceUnits = options.serviceUnits ?? WARMUP_SERVICE_UNITS;
  const args = buildSshArgs({
    host: options.host,
    user: options.user,
    keyPath: options.keyPath,
    sshTimeoutMs: options.sshTimeoutMs,
  });
  return async (): Promise<AppUnitRestartState[]> => {
    const { stdout } = await run("ssh", [
      ...args,
      buildRestartStateScript(serviceUnits),
    ]);
    return parseUnitRestartStates(stdout, serviceUnits);
  };
};
