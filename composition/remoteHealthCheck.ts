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
}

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
  commandTimeoutMs?: number;
  sshTimeoutMs?: number;
  command?: RemoteCommand;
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

/**
 * Probe SSH first, then ask the host which app units are inactive. A host that
 * answers SSH but has no OBS/browser/screen is just as unusable as an
 * unreachable one, and is reported as `service-down`.
 */
export const createSshProbe = (
  options: SshProbeOptions,
): (() => Promise<RemoteProbeResult>) => {
  const run = options.command ?? defaultCommand;
  const serviceUnits = options.serviceUnits ?? DEFAULT_REMOTE_SERVICE_UNITS;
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
      };
    }

    const script = `for unit in ${serviceUnits.join(" ")}; do systemctl is-active --quiet "$unit" || echo "$unit"; done`;
    try {
      const { stdout } = await run("ssh", [...args, script]);
      const inactiveServices = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => serviceUnits.includes(line));
      return { reachable: true, inactiveServices };
    } catch (error) {
      return {
        reachable: true,
        error: `could not read the service states: ${errorMessage(error)}`,
        inactiveServices: [...serviceUnits],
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
  log?: Pick<Console, "warn" | "error">;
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
      lastResult.inactiveServices.length === 0 &&
      lastResult.error === undefined;
    if (healthy) {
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
