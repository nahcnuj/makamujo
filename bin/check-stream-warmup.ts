#!/usr/bin/env bun
/**
 * Defer a delivered-stream incident while the app stack is still warming up
 * after a restart.
 *
 * `scripts/check-stream.ts` measures a freshly restarted stack as unhealthy:
 * OBS and the browser need tens of seconds before the encoder reaches the
 * 24 fps floor, while audio and the media clock already advance (issue #1815,
 * measured ~50 s after CD started the units). CD on every merge and both
 * recovery paths restart the units, so the scheduled check cannot assume a
 * bad measurement right after one is a real outage. This script reads the
 * units' activation times over SSH and writes `defer=true` to GITHUB_OUTPUT
 * when the whole stack is active and was restarted inside the warm-up window;
 * the workflow then skips reporting and restarting it again.
 *
 * Any failure (missing host, SSH error, unreadable state) leaves `defer`
 * unset so the workflow reports as before: hiding a real incident is worse
 * than an extra issue.
 */
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRemoteUnitRestartReader,
  RESTART_WARMUP_WINDOW_MS,
  shouldDeferStreamCheck,
} from "../composition/restartWarmup";
import type { ConfirmationEvidence } from "../composition/streamHealthConfirmation";
import { defaultSshKeyPath } from "../composition/streamRecovery";

const env = process.env;
const host = env.VPS_SSH_HOST;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resultPath = join(repoRoot, "stream-check-result.json");

/**
 * Read the failed check's measured picture so a collapsed screen is not
 * deferred just because a watchdog restart loop keeps resetting the unit
 * activation timestamps (issue #1880). An unreadable or missing result is
 * treated as an empty measurement, which fails open to reporting.
 */
const readCheckEvidence = (): ConfirmationEvidence => {
  if (!existsSync(resultPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
      details?: ConfirmationEvidence;
    };
    return parsed.details ?? {};
  } catch {
    return {};
  }
};

const resolveGithubOutputPath = (
  raw: string | undefined,
): string | undefined => {
  if (raw === undefined) return undefined;
  const base = env.RUNNER_TEMP;
  if (base === undefined) return undefined;
  const baseResolved = resolve(base);
  const resolved = resolve(raw);
  if (!resolved.startsWith(`${baseResolved}${sep}`)) {
    return undefined;
  }
  return resolved;
};

const writeOutput = (key: string, value: string): void => {
  const outputPath = resolveGithubOutputPath(env.GITHUB_OUTPUT);
  if (outputPath === undefined) return;
  appendFileSync(outputPath, `${key}=${value}\n`, "utf8");
};

if (host === undefined || host.trim().length === 0) {
  console.error(
    "[ERROR] VPS_SSH_HOST is not set; cannot tell whether the stack is warming up",
  );
  process.exit(1);
}

const readUnitRestartStates = createRemoteUnitRestartReader({
  host,
  user: env.VPS_SSH_USER,
  keyPath: env.VPS_SSH_KEY_PATH ?? defaultSshKeyPath(),
});

try {
  const units = await readUnitRestartStates();
  const nowMs = Date.now();
  const checkEvidence = readCheckEvidence();
  if (shouldDeferStreamCheck({ nowMs, units, checkEvidence })) {
    console.log(
      `[INFO] the app stack was restarted within the last ${Math.round(RESTART_WARMUP_WINDOW_MS / 1000)}s; deferring the delivered-stream incident until the next check`,
    );
    writeOutput("defer", "true");
  } else {
    console.log(
      "[INFO] the app stack is not warming up from a recent restart; keeping the delivered-stream incident",
    );
  }
} catch (error) {
  console.error(
    "[ERROR] could not read the app unit restart states; keeping the delivered-stream incident:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
