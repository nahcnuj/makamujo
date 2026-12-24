#!/usr/bin/env bun
/**
 * Log whether the app stack is still warming up after a recent restart.
 *
 * `scripts/check-stream.ts` measures a freshly restarted stack as unhealthy:
 * OBS and the browser need tens of seconds before the encoder reaches the
 * 24 fps floor, while audio and the media clock already advance (issue #1815,
 * measured ~50 s after CD started the units). CD on every merge and both
 * recovery paths restart the units, so the scheduled check cannot assume a
 * bad measurement right after one is a real outage.
 *
 * This script reads the units' activation times over SSH and logs restart /
 * failure context. It does not defer the incident on its own: the measured
 * failure details come from a job artifact (untrusted input) and must not
 * control a security-sensitive bypass (CodeQL js/user-controlled-bypass). The
 * confirmation step is the authority that decides whether a warm-up-looking
 * failure is reported or skipped after a second measurement.
 *
 * Any failure (missing host, SSH error, unreadable state) exits non-zero so
 * the workflow keeps the incident reportable: hiding a real incident is worse
 * than an extra issue.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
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

const readUnitRestartStates = createRemoteUnitRestartReader({
  host,
  user: env.VPS_SSH_USER,
  keyPath: env.VPS_SSH_KEY_PATH ?? defaultSshKeyPath(),
});

try {
  const units = await readUnitRestartStates();
  const nowMs = Date.now();

  // The SSH restart state is the trusted signal: it tells us whether the stack
  // was restarted recently. The measured failure comes from the check result
  // file (job-internal, but still untrusted input) and is used only for
  // diagnostics. It must not control deferral (CodeQL js/user-controlled-bypass):
  // the confirm step is the authority that decides whether a warm-up-looking
  // failure is reported or skipped after a second measurement.
  const recentlyRestarted = shouldDeferStreamCheck({ nowMs, units });
  const failure = readFailureEvidence();

  if (recentlyRestarted) {
    console.log(
      `[INFO] the app stack was restarted within the last ${Math.round(RESTART_WARMUP_WINDOW_MS / 1000)}s`,
    );
  } else {
    console.log("[INFO] the app stack is not warming up from a recent restart");
  }

  if (failure === undefined) {
    console.log("[INFO] no measured failure details were available");
  } else if (isWarmupSignature(failure)) {
    console.log(
      "[INFO] the measured failure looks like a warm-up signature; the confirmation step will decide",
    );
  } else {
    console.log(
      "[INFO] the measured failure is not a warm-up signature; the confirmation step will decide",
    );
  }
} catch (error) {
  console.error(
    "[ERROR] could not read the app unit restart states; keeping the delivered-stream incident:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
