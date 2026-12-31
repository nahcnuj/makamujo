/**
 * The in-process watchdog cannot heal every bad delivered picture. It
 * deliberately leaves a still, non-black frame alone because a legitimate menu
 * / free-talk hold looks identical, and its own recovery ladder can fail (or
 * the host can be wedged) while the external health check keeps seeing a black
 * or near-static picture. The scheduled check is authoritative: when it opens a
 * fresh incident issue, the workflow is the one place that can reach the host
 * over SSH and actually redraw the composite.
 *
 * This module keeps the decision and the SSH command construction pure so the
 * workflow wiring can be verified without a host, a Tailnet or a real restart.
 * It restarts the display / game browser / OBS / screen in that order — the
 * same units as the deepest in-process rung. Unlike the in-process watchdog,
 * this runs over SSH so it can safely restart the app server (`makamujo-screen`)
 * too; leaving it out would miss freezes rooted in the screen server.
 */

import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { RECOVERY_SERVICES, restartServices } from "./broadcastFreezeWatchdog";
import { buildSshArgs, type RemoteCommand } from "./remoteHealthCheck";
import {
  classifySshFailure,
  formatSshDiagnosis,
  isPermanentSshFailure,
  looksLikeSshFailure,
  type TailnetPeerState,
} from "./sshFailureDiagnosis";
import { CLOCK_ADVANCE_MIN_SECONDS } from "./watchPageBrowser";

export {
  isPermanentSshFailure,
  PERMANENT_SSH_FAILURE_KINDS,
} from "./sshFailureDiagnosis";

/**
 * Units a frozen composite needs to be redrawn from scratch: the same list as
 * the deepest in-process rung. Deriving it keeps the two recovery paths from
 * drifting apart. The app server is last in that rung on purpose; restarting it
 * is safe here because this recovery runs over SSH (not inside the server).
 */
export const DELIVERED_STREAM_RECOVERY_SERVICES =
  RECOVERY_SERVICES.browserAndBroadcastStack;

/** Gap between the unit restarts so XSHM can re-attach the new display. */
export const RECOVERY_SETTLE_MS = 3_000;
/** A hung `ssh` must not keep the workflow step alive forever. */
export const RECOVERY_COMMAND_TIMEOUT_MS = 60_000;

/** Extra time a remote `systemctl` needs while Xen/KVM is busy. */
export const EXTERNAL_RECOVERY_SSH_TIMEOUT_MS = 20_000;

/** The part of `stream-check-result.json` the recovery decision needs. */
export interface DeliveredStreamEvidence {
  audioPlaying?: boolean;
  videoPlaying?: boolean;
  gameScreenPlaying?: boolean;
  videoCurrentTimeStart?: number;
  videoCurrentTimeEnd?: number;
  videoMinFps?: number;
  gameMinFps?: number;
}

/**
 * True only for the anomaly the health check reported: the player kept
 * decoding audio and advancing its media clock while the delivered picture was
 * unhealthy. The recovery script only runs after the external health check has
 * already declared the stream unhealthy, so a genuinely healthy (>= 24 fps)
 * picture never reaches this gate. We therefore restart when a measured
 * frame-rate floor is below the healthy threshold, covering both a total freeze
 * (0 fps) and a degraded/non-black picture (e.g. 7 fps) that reports
 * `videoPlaying=false` / `gameScreenPlaying=false`. An aborted measurement
 * (playing/FPS/clock missing) or a silent/stalled player is not something we
 * should restart the host for.
 */
export const shouldRecoverDeliveredStream = (
  evidence: DeliveredStreamEvidence,
): boolean => {
  const start = evidence.videoCurrentTimeStart;
  const end = evidence.videoCurrentTimeEnd;
  const videoFps = evidence.videoMinFps;
  const gameFps = evidence.gameMinFps;
  const clockAdvanced =
    typeof start === "number" &&
    typeof end === "number" &&
    end - start > CLOCK_ADVANCE_MIN_SECONDS;
  const videoMeasured =
    typeof evidence.videoPlaying === "boolean" && typeof videoFps === "number";
  const gameMeasured =
    typeof evidence.gameScreenPlaying === "boolean" &&
    typeof gameFps === "number";
  if (!videoMeasured || !gameMeasured) return false;
  const videoUnhealthy = evidence.videoPlaying === false && videoFps < 24;
  const gameUnhealthy = evidence.gameScreenPlaying === false && gameFps < 24;
  return (
    evidence.audioPlaying === true &&
    clockAdvanced &&
    (videoUnhealthy || gameUnhealthy)
  );
};

export interface RemoteStreamHostOptions {
  host: string;
  user?: string;
  keyPath?: string;
  sshTimeoutMs?: number;
}

export interface RemoteRestartCommandOptions extends RemoteStreamHostOptions {
  service: string;
}

/** Shared display / audio prerequisites of the three watched app units. */
export const SERVICE_DOWN_INFRA_UNITS = [
  "makamujo-xvfb.service",
  "makamujo-pipewire.service",
] as const;

/** Watched app units in boot / restart dependency order. */
export const SERVICE_DOWN_APP_UNITS = [
  "makamujo-screen.service",
  "makamujo-browser.service",
  "makamujo-obs.service",
] as const;

export const ALLOWED_SERVICE_DOWN_UNITS = new Set<string>([
  ...SERVICE_DOWN_INFRA_UNITS,
  ...SERVICE_DOWN_APP_UNITS,
]);

/** Build the SSH command that restarts one systemd unit on the streaming host. */
export const buildRemoteRestartCommand = (
  options: RemoteRestartCommandOptions,
): { command: string; args: string[] } => ({
  command: "ssh",
  args: [
    ...buildSshArgs({
      host: options.host,
      user: options.user,
      keyPath: options.keyPath,
      sshTimeoutMs: options.sshTimeoutMs ?? EXTERNAL_RECOVERY_SSH_TIMEOUT_MS,
    }),
    `systemctl restart ${options.service}`,
  ],
});

/**
 * Clear a failed state and start the shared prerequisites before restarting
 * any app unit. `systemctl start` is a no-op on an active unit, unlike
 * `restart`, which would stop the app units through PartOf=.
 */
export const buildServiceDownPrerequisitesCommand = (
  options: RemoteStreamHostOptions,
): { command: string; args: string[] } => {
  const units = SERVICE_DOWN_INFRA_UNITS.join(" ");
  return {
    command: "ssh",
    args: [
      ...buildSshArgs({
        host: options.host,
        user: options.user,
        keyPath: options.keyPath,
        sshTimeoutMs: options.sshTimeoutMs ?? EXTERNAL_RECOVERY_SSH_TIMEOUT_MS,
      }),
      `systemctl reset-failed ${units} && systemctl start ${units}`,
    ],
  };
};

const defaultCommand: RemoteCommand = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: RECOVERY_COMMAND_TIMEOUT_MS },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(new Error(`${error.message} ${String(stderr).trim()}`.trim()));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
  });

export interface RemoteStreamRecoveryOptions {
  host: string;
  user?: string;
  keyPath?: string;
  services?: readonly string[];
  command?: RemoteCommand;
  sleep?: (ms: number) => Promise<void>;
  sshTimeoutMs?: number;
}

/**
 * Restart the display stack over SSH. Failures of one unit do not stop the
 * others; `restartServices` reports them together so the workflow log shows
 * whether the picture has any chance of coming back.
 */
export const createRemoteStreamRecovery = (
  options: RemoteStreamRecoveryOptions,
): (() => Promise<void>) => {
  const run = options.command ?? defaultCommand;
  const services = options.services ?? DELIVERED_STREAM_RECOVERY_SERVICES;
  const sleep = options.sleep ?? Bun.sleep;
  return async (): Promise<void> => {
    await restartServices(
      services,
      async (service) => {
        const { command, args } = buildRemoteRestartCommand({
          host: options.host,
          user: options.user,
          keyPath: options.keyPath,
          service,
          sshTimeoutMs: options.sshTimeoutMs,
        });
        await run(command, args);
      },
      RECOVERY_SETTLE_MS,
      sleep,
      isPermanentSshFailure,
    );
  };
};

/**
 * Restore the watched stack after a `service-down` alert. All three app units
 * depend on makamujo-pipewire.service (Requires=/PartOf=), so a failed audio
 * stack takes them all down at once (issue #1874): ensure the prerequisites
 * first, then restart the inactive app units in dependency order.
 */
export const createServiceDownRecovery = (
  options: RemoteStreamRecoveryOptions,
): (() => Promise<void>) => {
  const run = options.command ?? defaultCommand;
  const requested = options.services ?? SERVICE_DOWN_APP_UNITS;
  const appServices = SERVICE_DOWN_APP_UNITS.filter((service) =>
    requested.includes(service),
  );
  const restarter = createRemoteStreamRecovery({
    ...options,
    services: appServices,
  });
  return async (): Promise<void> => {
    const failures: string[] = [];
    const { command, args } = buildServiceDownPrerequisitesCommand(options);
    try {
      await run(command, args);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failures.push(message);
      if (isPermanentSshFailure(message)) throw new Error(message);
    }

    if (appServices.length > 0) {
      try {
        await restarter();
      } catch (error) {
        failures.push(error instanceof Error ? error.message : String(error));
      }
    }
    if (failures.length > 0) {
      throw new Error(failures.join("; "));
    }
  };
};

/** SSH key path used when the workflow does not provide one. */
export const defaultSshKeyPath = (): string =>
  join(homedir(), ".ssh", "id_deploy");

/**
 * Actionable diagnosis for a failed remote recovery, or `undefined` when the
 * error is not a recognizable SSH failure (e.g. a `systemctl` unit error on
 * the host). Reuses the same classifier as the `ssh-unreachable` alert so both
 * paths give the operator the same next step (issue #1847).
 */
export const formatRemoteRecoveryDiagnosis = (
  error: unknown,
  tailnetPeer?: TailnetPeerState,
): string | undefined => {
  const message = error instanceof Error ? error.message : String(error);
  if (!looksLikeSshFailure(message)) return undefined;
  const kind = classifySshFailure(message);
  return kind === "unknown" ? undefined : formatSshDiagnosis(kind, tailnetPeer);
};
