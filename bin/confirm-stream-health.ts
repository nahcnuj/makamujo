#!/usr/bin/env bun
/**
 * Confirm a warm-up-looking stream failure with a second measurement before
 * the health workflow files an incident and restarts the broadcast stack.
 *
 * `scripts/check-stream.ts` stays the authority on whether a picture is
 * healthy (contract #807). This script only decides whether a reported failure
 * needs a confirmation window first, and writes `skip=true` when the second
 * picture recovered or is still recovering so the workflow leaves the stream
 * alone.
 */
import { execFile } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIRMATION_CHECK_TIMEOUT_MS,
  type ConfirmationCheckResult,
  type ConfirmationEvidence,
  createStreamHealthConfirmer,
} from "../composition/streamHealthConfirmation";

const env = process.env;
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const resultPath = join(repoRoot, "stream-check-result.json");
const checkScriptPath = join(repoRoot, "scripts", "check-stream.ts");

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

const readEvidence = (): ConfirmationEvidence | undefined => {
  if (!existsSync(resultPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
      details?: ConfirmationEvidence;
    };
    return parsed.details;
  } catch {
    return undefined;
  }
};

/** Re-run the full browser check; a zero exit code means a healthy picture. */
const runStreamCheck = async (): Promise<ConfirmationCheckResult> => {
  // Only trust evidence the re-check actually wrote. Without this, a crashed
  // re-check would leave the first result in place and look like a second,
  // unchanged measurement (which would still report, but with misleading data).
  const previousMtimeMs = existsSync(resultPath)
    ? statSync(resultPath).mtimeMs
    : undefined;
  const healthy = await new Promise<boolean>((resolveRun) => {
    execFile(
      process.execPath,
      [checkScriptPath],
      { cwd: repoRoot, timeout: CONFIRMATION_CHECK_TIMEOUT_MS, env },
      (error, stdout, stderr) => {
        if (stdout.length > 0) process.stdout.write(String(stdout));
        if (stderr.length > 0) process.stderr.write(String(stderr));
        if (error !== null) {
          console.error(
            "[ERROR] the confirmation stream check did not report a healthy picture:",
            error.message,
          );
        }
        resolveRun(error === null);
      },
    );
  });
  const currentMtimeMs = existsSync(resultPath)
    ? statSync(resultPath).mtimeMs
    : undefined;
  const evidence =
    currentMtimeMs !== undefined && currentMtimeMs !== previousMtimeMs
      ? readEvidence()
      : undefined;
  return { healthy, evidence };
};

const evidence = readEvidence();
if (evidence === undefined) {
  console.log(
    "[INFO] no measured failure to confirm; keeping the reported incident",
  );
} else {
  const confirm = createStreamHealthConfirmer({
    evidence,
    runCheck: runStreamCheck,
  });
  const result = await confirm();
  if (result.recovered) {
    console.log(
      `[INFO] waited ${Math.round(result.delayMs / 1000)}s and re-measured the delivered picture; it recovered`,
    );
  } else if (result.recovering) {
    console.log(
      `[INFO] waited ${Math.round(result.delayMs / 1000)}s and re-measured the delivered picture; ` +
        "it is still below the fps floor but measurably alive/recovering, so the next check decides",
    );
  } else if (result.reconfirmed) {
    console.log(
      `[INFO] waited ${Math.round(result.delayMs / 1000)}s and re-measured the delivered picture; still unhealthy`,
    );
  } else {
    console.log(
      "[INFO] the failure is not a warm-up signature; reporting without a confirmation wait",
    );
  }
  if (result.recovered) {
    writeOutput("recovered", "true");
  }
  if (result.recovered || result.recovering) {
    // Leave `skip` unset on any other path so an absent/failed step still
    // reports a real incident (the workflow gates on `skip != 'true'`).
    writeOutput("skip", "true");
  }
}
