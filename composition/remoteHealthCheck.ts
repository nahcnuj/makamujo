/**
 * External reachability / service-state probe for the streaming host.
 *
 * The 2026-12-16 incident combined two failures: the delivered picture sat on
 * a static menu and SSH from GitHub Actions timed out, so neither the in-process
 * watchdog nor the CD deploy path could heal anything, and nobody was told for
 * hours. This module keeps the probe behind ports: `ssh` and `systemctl` are
 * external commands, so tests replace the command runner with a double. The
 * scheduled workflow only wires real commands to these functions.
 */

import { execFile } from "node:child_process";
import type {
  HealthAlert,
  HealthNotifier,
} from "../lib/application/healthNotification";
import {
  classifySshFailure,
  formatSshDiagnosis,
  isPermanentSshFailure,
  type SshFailureKind,
  type TailnetPeerState,
} from "./sshFailureDiagnosis";

export interface RemoteProbeResult {
  reachable: boolean;
  /** Why SSH failed, or why the service-state command could not be read. */
  error?: string;
  /** Failure class of `error`, so the alert can say what to check first. */
  failureKind?: SshFailureKind;
  /** Units that did not answer `is-active` while SSH was reachable. */
  inactiveServices: string[];
  /**
   * True when CD explicitly marked a deploy window on the host: the app units
   * are stopped on purpose while the shared streaming infra is restarted, so
   * an inactive state right then is not a `service-down` incident.
   */
  deployInProgress?: boolean;
}

/**
 * Marker written by the CD playbook (2_makamujo.yml) before it stops the app
 * units and removed after it starts them again. `/run` is tmpfs, so a reboot
 * cannot leave a stale marker behind.
 */
export const DEPLOY_MARKER_PATH = "/run/makamujo-deploy-in-progress";
/** Line prefix emitted by {@link buildServiceStateScript} for the marker. */
export const DEPLOY_MARKER_PREFIX = "DEPLOY_IN_PROGRESS";
/** Bound a stale marker left by a crashed deploy so real outages stay visible. */
export const DEPLOY_MARKER_MAX_AGE_MS = 10 * 60_000;
/** Tolerate a small clock skew between the runner and the streaming host. */
export const DEPLOY_MARKER_CLOCK_SKEW_MS = 60_000;

export type RemoteCommand = (
  command: string,
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface SshArgsOptions {
  host: string;
  user?: string;
  keyPath?: string;
  sshTimeoutMs?: number;
}

/**
 * SSH connection arguments shared by every remote probe / recovery command:
 * deploy key, batch mode, bounded connect timeout and no host-key bookkeeping.
 */
export const buildSshArgs = (options: SshArgsOptions): string[] => {
  const user = options.user?.trim() || "root";
  const keyPath = options.keyPath ?? "";
  const sshTimeoutMs = options.sshTimeoutMs ?? 10_000;
  return [
    ...(keyPath.length > 0 ? ["-i", keyPath] : []),
    "-o",
    "BatchMode=yes",
    "-o",
    `ConnectTimeout=${Math.max(1, Math.round(sshTimeoutMs / 1000))}`,
    "-o",
    "StrictHostKeyChecking=no",
    "-o",
    "UserKnownHostsFile=/dev/null",
    `${user}@${options.host}`,
  ];
};

export interface SshProbeOptions {
  host: string;
  user?: string;
  keyPath?: string;
  /** Units expected to be active after boot / a recovery. */
  serviceUnits?: readonly string[];
  /** Path of the CD deploy marker on the streaming host. */
  deployMarkerPath?: string;
  commandTimeoutMs?: number;
  sshTimeoutMs?: number;
  command?: RemoteCommand;
  now?: () => number;
}

export const DEFAULT_REMOTE_SERVICE_UNITS = [
  "makamujo-screen.service",
  "makamujo-browser.service",
  "makamujo-obs.service",
] as const;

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

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const shellQuote = (value: string): string =>
  `'${value.replaceAll("'", "'\\''")}'`;

/**
 * Read the app units' `is-active` state and the CD deploy marker in one SSH
 * round trip, so a unit stopped by CD is never observed without its marker.
 * A missing or unreadable marker yields an empty timestamp and fails open.
 */
export const buildServiceStateScript = (
  serviceUnits: readonly string[] = DEFAULT_REMOTE_SERVICE_UNITS,
  deployMarkerPath: string = DEPLOY_MARKER_PATH,
): string =>
  `for unit in ${serviceUnits.join(" ")}; do systemctl is-active --quiet "$unit" || echo "$unit"; done; ` +
  `printf '${DEPLOY_MARKER_PREFIX} %s\\n' "$(cat ${shellQuote(deployMarkerPath)} 2>/dev/null || true)"`;

export interface DeployMarkerState {
  /** True only when the marker holds a fresh CD deploy start timestamp. */
  active: boolean;
  /** Epoch milliseconds recorded in the marker, if readable. */
  startedAtMs: number | undefined;
}

/** Parse the `DEPLOY_IN_PROGRESS <epoch>` line from {@link buildServiceStateScript}. */
export const parseDeployMarker = (
  stdout: string,
  nowMs: number,
  maxAgeMs: number = DEPLOY_MARKER_MAX_AGE_MS,
): DeployMarkerState => {
  for (const rawLine of stdout.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith(`${DEPLOY_MARKER_PREFIX} `)) continue;
    const epochSeconds = Number.parseInt(
      line.slice(DEPLOY_MARKER_PREFIX.length + 1).trim(),
      10,
    );
    if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) {
      return { active: false, startedAtMs: undefined };
    }
    const startedAtMs = epochSeconds * 1_000;
    const ageMs = nowMs - startedAtMs;
    return {
      active: ageMs >= -DEPLOY_MARKER_CLOCK_SKEW_MS && ageMs < maxAgeMs,
      startedAtMs,
    };
  }
  return { active: false, startedAtMs: undefined };
};

/**
 * Probe SSH first, then ask the host which app units are inactive. A host that
 * answers SSH but has no OBS/browser/screen is just as unusable as an
 * unreachable one, and is reported as `service-down` — unless CD has marked a
 * deploy window, in which case the units are intentionally stopped.
 */
export const createSshProbe = (
  options: SshProbeOptions,
): (() => Promise<RemoteProbeResult>) => {
  const run = options.command ?? defaultCommand;
  const serviceUnits = options.serviceUnits ?? DEFAULT_REMOTE_SERVICE_UNITS;
  const now = options.now ?? Date.now;
  const args = buildSshArgs({
    host: options.host,
    user: options.user,
    keyPath: options.keyPath,
    sshTimeoutMs: options.sshTimeoutMs,
  });

  return async (): Promise<RemoteProbeResult> => {
    try {
      await run("ssh", [...args, "true"]);
    } catch (error) {
      const errorText = errorMessage(error);
      return {
        reachable: false,
        error: errorText,
        failureKind: classifySshFailure(errorText),
        inactiveServices: [],
        deployInProgress: false,
      };
    }

    const script = buildServiceStateScript(
      serviceUnits,
      options.deployMarkerPath,
    );
    try {
      const { stdout } = await run("ssh", [...args, script]);
      const inactiveServices = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => serviceUnits.includes(line));
      const deployMarker = parseDeployMarker(stdout, now());
      return {
        reachable: true,
        inactiveServices,
        deployInProgress: deployMarker.active,
      };
    } catch (error) {
      return {
        reachable: true,
        error: `could not read the service states: ${errorMessage(error)}`,
        inactiveServices: [...serviceUnits],
        deployInProgress: false,
      };
    }
  };
};

export interface RemoteHealthCheckOptions {
  probe: () => Promise<RemoteProbeResult>;
  notify: HealthNotifier;
  /** Retries inside one workflow run so a single dropped packet is not an incident. */
  attempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  host?: string;
  /** Optional `tailscale status --json` view of the host, gathered by the CLI. */
  tailnetPeer?: TailnetPeerState;
  log?: Pick<Console, "warn" | "error"> & { info?: Console["info"] };
  now?: () => number;
}

export interface RemoteHealthCheckResult {
  ok: boolean;
  kind: HealthAlert["kind"] | undefined;
  lastResult: RemoteProbeResult | undefined;
}

/**
 * Run the probe until it succeeds or the attempts are exhausted, then notify
 * humans with one alert. Returns `ok: false` on a real anomaly so the CLI can
 * mark the workflow step accordingly; notification failures are swallowed by
 * the notifier so they never mask the probe result.
 */
export const runRemoteHealthCheck = async (
  options: RemoteHealthCheckOptions,
): Promise<RemoteHealthCheckResult> => {
  const attempts = Math.max(1, options.attempts ?? 3);
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  const sleep = options.sleep ?? Bun.sleep;
  const log = options.log ?? console;
  const now = options.now ?? Date.now;

  let lastResult: RemoteProbeResult | undefined;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      lastResult = await options.probe();
    } catch (error) {
      const errorText = errorMessage(error);
      lastResult = {
        reachable: false,
        error: errorText,
        failureKind: classifySshFailure(errorText),
        inactiveServices: [],
      };
    }
    const healthy =
      lastResult.reachable &&
      lastResult.error === undefined &&
      (lastResult.deployInProgress === true ||
        lastResult.inactiveServices.length === 0);
    if (healthy) {
      if (lastResult.deployInProgress === true) {
        log.info?.(
          `[INFO] CD deploy window is active on ${options.host ?? "the streaming host"}; skipping service-down alert`,
        );
      }
      return { ok: true, kind: undefined, lastResult };
    }
    if (attempt + 1 < attempts) {
      // A Tailscale policy denial, bad key, changed host key or unresolvable
      // tailnet name repeats on every attempt over the same SSH path. Retrying
      // only delays the alert and duplicates the same raw error (issue #1851).
      if (isPermanentSshFailure(lastResult.error ?? "")) {
        log.warn?.(
          `[WARN] non-transient SSH failure on attempt ${attempt + 1}/${attempts}; skipping retries`,
        );
        break;
      }
      log.warn?.(
        `[WARN] remote health probe failed (attempt ${attempt + 1}/${attempts}); retrying`,
      );
      await sleep(retryDelayMs);
    }
  }

  const result = lastResult ?? {
    reachable: false,
    error: "no probe result",
    inactiveServices: [],
  };
  const host = options.host ?? "unknown";
  const failureKind =
    result.failureKind ??
    (result.error === undefined ? "unknown" : classifySshFailure(result.error));
  const alert: HealthAlert = result.reachable
    ? {
        kind: "service-down",
        summary: `the streaming host ${host} is reachable but app units are inactive`,
        detail:
          `inactive: ${result.inactiveServices.join(", ") || "unknown"}\n${result.error ?? ""}`.trim(),
        detectedAtMs: now(),
      }
    : {
        kind: "ssh-unreachable",
        summary: `SSH to the streaming host ${host} is unreachable`,
        detail: [
          `last error: ${result.error ?? "unknown"}`,
          "CD cannot deploy and remote recovery is impossible; check the host console / power state directly.",
          formatSshDiagnosis(failureKind, options.tailnetPeer),
        ]
          .join("\n")
          .trim(),
        detectedAtMs: now(),
      };
  log.error(`[ERROR] ${alert.summary}: ${alert.detail.replace(/\s+/g, " ")}`);
  await options.notify(alert);
  return { ok: false, kind: alert.kind, lastResult: result };
};
