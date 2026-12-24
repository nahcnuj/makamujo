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
 * Only a warm-up signature is eligible for deferral: a collapsed black screen,
 * silence or a stalled media clock is a real incident even right after a
 * restart (issue #1836, where repeated watchdog restarts kept `ActiveEnter`
 * fresh and the guard deferred a 0/0 black screen forever).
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
import {
  type ConfirmationEvidence,
  isWarmupSignature,
} from "../composition/streamHealthConfirmation";
import { defaultSshKeyPath } from "../composition/streamRecovery";

const env = process.env;
const host = env.VPS_SSH_HOST;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resultPath = join(repoRoot, "stream-check-result.json");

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

const asBoolean = (value: unknown): boolean | undefined => {
  if (value === true) return true;
  if (value === false) return false;
  return undefined;
};

const asFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Number(value);
};

const readFailureEvidence = (): ConfirmationEvidence | undefined => {
  if (!existsSync(resultPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as unknown;
    if (parsed === null || typeof parsed !== "object") return undefined;
    const details = (parsed as Record<string, unknown>).details;
    if (details === null || typeof details !== "object") return undefined;
    const record = details as Record<string, unknown>;

    // Rebuild from validated primitives so the warm-up decision is based only
    // on values that pass explicit type/range checks, not on untrusted JSON
    // structure (CodeQL js/user-controlled-bypass).
    const audioPlaying = asBoolean(record.audioPlaying);
    const videoCurrentTimeStart = asFiniteNumber(record.videoCurrentTimeStart);
    const videoCurrentTimeEnd = asFiniteNumber(record.videoCurrentTimeEnd);
    const videoMinFps = asFiniteNumber(record.videoMinFps);
    const gameMinFps = asFiniteNumber(record.gameMinFps);
    if (
      audioPlaying === undefined ||
      videoCurrentTimeStart === undefined ||
      videoCurrentTimeEnd === undefined ||
      videoMinFps === undefined ||
      gameMinFps === undefined
    ) {
      return undefined;
    }

    const evidence: ConfirmationEvidence = {
      audioPlaying,
      videoCurrentTimeStart,
      videoCurrentTimeEnd,
      videoMinFps,
      gameMinFps,
    };
    const videoPlaying = asBoolean(record.videoPlaying);
    if (videoPlaying !== undefined) evidence.videoPlaying = videoPlaying;
    const gameScreenPlaying = asBoolean(record.gameScreenPlaying);
    if (gameScreenPlaying !== undefined) {
      evidence.gameScreenPlaying = gameScreenPlaying;
    }
    const videoAvgFps = asFiniteNumber(record.videoAvgFps);
    if (videoAvgFps !== undefined) evidence.videoAvgFps = videoAvgFps;
    const gameAvgFps = asFiniteNumber(record.gameAvgFps);
    if (gameAvgFps !== undefined) evidence.gameAvgFps = gameAvgFps;
    const blackScreen = asBoolean(record.blackScreen);
    if (blackScreen !== undefined) evidence.blackScreen = blackScreen;
    return evidence;
  } catch {
    return undefined;
  }
};

if (host === undefined || host.trim().length === 0) {
  console.error(
    "[ERROR] VPS_SSH_HOST is not set; cannot tell whether the stack is warming up",
  );
  process.exit(1);
}

const failure = readFailureEvidence();
if (failure === undefined) {
  console.log(
    "[INFO] no measured failure to classify as warm-up; keeping the delivered-stream incident",
  );
} else if (!isWarmupSignature(failure)) {
  console.log(
    "[INFO] the measured failure is not a warm-up signature; keeping the delivered-stream incident",
  );
} else {
  const readUnitRestartStates = createRemoteUnitRestartReader({
    host,
    user: env.VPS_SSH_USER,
    keyPath: env.VPS_SSH_KEY_PATH ?? defaultSshKeyPath(),
  });

  try {
    const units = await readUnitRestartStates();
    const nowMs = Date.now();
    if (shouldDeferStreamCheck({ nowMs, units, failure })) {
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
}
