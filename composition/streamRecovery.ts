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
import type { RemoteCommand } from "./remoteHealthCheck";
import {
  classifySshFailure,
  formatSshDiagnosis,
  type SshFailureKind,
} from "./sshFailureDiagnosis";
import { CLOCK_ADVANCE_MIN_SECONDS } from "./watchPageBrowser";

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

export interface RemoteRestartCommandOptions {
  host: string;
  user?: string;
  keyPath?: string;
  service: string;
  sshTimeoutMs?: number;
}

/** Build the SSH command that restarts one systemd unit on the streaming host. */
export const buildRemoteRestartCommand = (
  options: RemoteRestartCommandOptions,
): { command: string; args: string[] } => {
  const user = options.user?.trim() || "root";
  const keyPath = options.keyPath ?? "";
  const sshTimeoutMs = options.sshTimeoutMs ?? EXTERNAL_RECOVERY_SSH_TIMEOUT_MS;
  return {
    command: "ssh",
    args: [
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
      `systemctl restart ${options.service}`,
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

/** SSH key path used when the workflow does not provide one. */
export const defaultSshKeyPath = (): string =>
  join(homedir(), ".ssh", "id_deploy");

/**
 * SSH failures that no subsequent `systemctl restart` can work around: every
 * unit goes over the same SSH identity and host, so a Tailscale policy denial,
 * bad credentials, changed host key, or unresolvable tailnet name repeats for
 * each one. Stopping after the first denial keeps the diagnosis short and
 * avoids burning the recovery step's time budget.
 */
export const PERMANENT_SSH_FAILURE_KINDS: ReadonlySet<SshFailureKind> = new Set(
  ["tailnet-policy", "authentication", "host-key", "dns-failure"],
);

/**
 * True when an error carries an SSH-layer signature, as opposed to stderr
 * from `systemctl` on the host (which can also mention "Permission denied").
 */
const looksLikeSshFailure = (message: string): boolean =>
  /ssh:|tailscale:|known hosts|host key|could not resolve hostname|permission denied \(/i.test(
    message,
  );

/** True when a recovery error is a non-transient SSH access failure. */
export const isPermanentSshFailure = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (
    looksLikeSshFailure(message) &&
    PERMANENT_SSH_FAILURE_KINDS.has(classifySshFailure(message))
  );
};

/**
 * Actionable diagnosis for a failed remote recovery, or `undefined` when the
 * error is not a recognizable SSH failure (e.g. a `systemctl` unit error on
 * the host). Reuses the same classifier as the `ssh-unreachable` alert so both
 * paths give the operator the same next step (issue #1847).
 */
export const formatRemoteRecoveryDiagnosis = (
  error: unknown,
): string | undefined => {
  const message = error instanceof Error ? error.message : String(error);
  if (!looksLikeSshFailure(message)) return undefined;
  const kind = classifySshFailure(message);
  return kind === "unknown" ? undefined : formatSshDiagnosis(kind);
};
