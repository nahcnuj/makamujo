/**
 * Confirm a failed delivered-stream measurement before it becomes a GitHub
 * incident and another stack restart.
 *
 * Issue #1820: the 15-minute workflow run that reported the 5 fps picture was
 * created 14 seconds before the warm-up guard (d96e1f7) was merged, so GitHub
 * Actions gave that job the pre-fix workflow — the guard never ran. CD from the
 * merge had just restarted the app units, and the check measured the classic
 * warm-up signature: audio and the media clock advanced while the composite
 * stayed at 5 fps. One measurement taken in that window is not evidence of an
 * outage, but the job filed an issue and restarted the whole stack again.
 *
 * A scheduled run can always be created before a merge and measure after CD
 * restarted the units, so a guard that lives only in the workflow file cannot
 * cover every run. Waiting out the warm-up window and measuring the picture a
 * second time decides from the stream itself, with no dependency on SSH or on
 * which workflow revision the run was created from.
 *
 * Issue #1822: the second measurement can still be below the fps floor while
 * clearly recovering (1 -> 5 fps over the three-minute wait). Restarting the
 * stack then puts the encoder back at the start of the same ramp, so a picture
 * that is measurably recovering is deferred to the next 15-minute cycle just
 * like the first warm-up measurement. A flat or worsening picture is still
 * reported at once.
 *
 * The confirmation is skipped for failures that cannot be warm-up (a black
 * screen, silence, a stalled clock or an aborted measurement): those go
 * straight to reporting and recovery so a real emergency is not delayed.
 */

import type { DeliveredStreamEvidence } from "./streamRecovery";
import { shouldRecoverDeliveredStream } from "./streamRecovery";

/**
 * How long after the failed measurement the confirmation picture is sampled.
 *
 * Matches the three-minute unit warm-up window in `restartWarmup.ts`; a check
 * taken 20 seconds after CD restarted the encoder is re-taken after it should
 * have settled.
 */
export const CONFIRMATION_DELAY_MS = 180_000;

/**
 * Upper bound for the second `check-stream.ts` run. Together with the wait it
 * fits inside the confirm step's seven-minute budget; a timeout is treated as
 * "still unhealthy" so a real incident is never hidden by a slow re-check.
 */
export const CONFIRMATION_CHECK_TIMEOUT_MS = 210_000;

/**
 * Minimum average-fps gain, for both the whole picture and the game region,
 * that counts as an encoder still ramping up rather than a stalled stream.
 *
 * A single one-second fps bucket is noisy; the average over the ten-second
 * window is the stable signal. Two fps is well above the bucket jitter and
 * small enough to catch the 2.3 -> 6.6 fps recovery measured in issue #1822.
 */
export const FPS_RECOVERY_MIN_GAIN = 2;

/** The failed result's details plus the black-screen flag the checker emits. */
export interface ConfirmationEvidence extends DeliveredStreamEvidence {
  blackScreen?: boolean;
  videoAvgFps?: number;
  gameAvgFps?: number;
}

/**
 * True when a failed measurement has the warm-up signature: the player is
 * alive (audio decoded, media clock advanced) but the measured picture is
 * below the 24 fps floor, without being the emergency black-screen case.
 *
 * This is exactly the anomaly `shouldRecoverDeliveredStream` would restart
 * for, minus a black screen; reusing the recovery gate keeps the two decisions
 * from drifting apart.
 */
export const isWarmupSignature = (evidence: ConfirmationEvidence): boolean =>
  evidence.blackScreen !== true && shouldRecoverDeliveredStream(evidence);

/**
 * True when the re-measured picture is still below the fps floor but has
 * clearly improved since the first measurement. That is an encoder finishing
 * its ramp-up, not a stream that a restart can fix; deferring gives it the
 * remaining 15-minute cycle to settle without shaking the stack again.
 *
 * Both regions must improve and both averages must be present: a missing
 * average is an unmeasured picture (fail closed to reporting), and one region
 * moving while the other stays flat is not evidence of a global ramp-up.
 */
export const isRecoveringWarmup = (
  before: ConfirmationEvidence,
  after: ConfirmationEvidence,
): boolean => {
  if (!isWarmupSignature(before) || !isWarmupSignature(after)) return false;
  const beforeVideo = before.videoAvgFps;
  const afterVideo = after.videoAvgFps;
  const beforeGame = before.gameAvgFps;
  const afterGame = after.gameAvgFps;
  if (
    typeof beforeVideo !== "number" ||
    typeof afterVideo !== "number" ||
    typeof beforeGame !== "number" ||
    typeof afterGame !== "number"
  ) {
    return false;
  }
  return (
    afterVideo - beforeVideo >= FPS_RECOVERY_MIN_GAIN &&
    afterGame - beforeGame >= FPS_RECOVERY_MIN_GAIN
  );
};

/**
 * Minimum average fps on both regions to treat a still-slow picture as
 * "alive but not yet at the floor". A collapsed / wedged picture sits near
 * 0 fps; a ramping or encoder-stuttered picture (issue #1826: 3-5 fps,
 * audio/clock alive) is still producing frames. Restarting the stack in that
 * state resets the encoder ramp, so defer to the next 15-minute cycle.
 */
export const SLOW_BUT_ALIVE_MIN_AVG_FPS = 3;

/**
 * True when the re-measured picture is still below the 24 fps floor but is
 * clearly producing frames (not collapsed to near-zero). This covers the flat
 * slow-ramp case that {@link isRecoveringWarmup} misses: the encoder is alive
 * and advancing the clock, yet its average fps is not improving fast enough to
 * cross the gain threshold. Restarting would put it back at the start of the
 * same ramp, so the next cycle decides. A near-zero / black / silent /
 * clock-stalled picture is not "alive" and still reports at once.
 */
export const isSlowButAliveWarmup = (
  evidence: ConfirmationEvidence,
): boolean => {
  if (!isWarmupSignature(evidence)) return false;
  const videoAvg = evidence.videoAvgFps;
  const gameAvg = evidence.gameAvgFps;
  const videoMin = evidence.videoMinFps;
  const gameMin = evidence.gameMinFps;
  if (
    typeof videoAvg !== "number" ||
    typeof gameAvg !== "number" ||
    typeof videoMin !== "number" ||
    typeof gameMin !== "number"
  ) {
    return false;
  }
  return (
    videoMin > 0 &&
    gameMin > 0 &&
    videoAvg >= SLOW_BUT_ALIVE_MIN_AVG_FPS &&
    gameAvg >= SLOW_BUT_ALIVE_MIN_AVG_FPS
  );
};

/** Outcome of the second `check-stream.ts` run used for confirmation. */
export interface ConfirmationCheckResult {
  /** Zero exit code from `check-stream.ts`. */
  healthy: boolean;
  /** Parsed `stream-check-result.json` details, when a fresh result exists. */
  evidence?: ConfirmationEvidence;
}

export interface StreamHealthConfirmationOptions {
  /** Details of the first, failed measurement. */
  evidence: ConfirmationEvidence;
  /** Re-runs the full check; resolves with its health and measured details. */
  runCheck: () => Promise<ConfirmationCheckResult>;
  sleep?: (ms: number) => Promise<void>;
  delayMs?: number;
}

export interface StreamHealthConfirmationResult {
  /** Whether the workflow should report the incident and recover the stack. */
  act: boolean;
  /** Whether a second measurement was actually taken. */
  reconfirmed: boolean;
  /** Whether that second measurement found a healthy picture. */
  recovered: boolean;
  /** Whether it found a still-bad but clearly recovering picture. */
  recovering: boolean;
  /** Milliseconds waited before the confirmation measurement. */
  delayMs: number;
}

/**
 * Gate the incident on a second measurement when the first one looks like
 * warm-up. A decisive failure (or an unreadable result) is acted on at once.
 *
 * A thrown confirmation is treated as "still unhealthy", not as recovery:
 * failing open keeps a real incident reportable when the re-check cannot run.
 */
export const createStreamHealthConfirmer = (
  options: StreamHealthConfirmationOptions,
): (() => Promise<StreamHealthConfirmationResult>) => {
  const sleep = options.sleep ?? Bun.sleep;
  const delayMs = options.delayMs ?? CONFIRMATION_DELAY_MS;

  return async (): Promise<StreamHealthConfirmationResult> => {
    if (!isWarmupSignature(options.evidence)) {
      return {
        act: true,
        reconfirmed: false,
        recovered: false,
        recovering: false,
        delayMs: 0,
      };
    }

    await sleep(delayMs);
    let check: ConfirmationCheckResult = { healthy: false };
    try {
      check = await options.runCheck();
    } catch {
      check = { healthy: false };
    }
    if (check.healthy) {
      return {
        act: false,
        reconfirmed: true,
        recovered: true,
        recovering: false,
        delayMs,
      };
    }
    const recovering =
      check.evidence !== undefined &&
      (isRecoveringWarmup(options.evidence, check.evidence) ||
        isSlowButAliveWarmup(check.evidence));
    return {
      act: !recovering,
      reconfirmed: true,
      recovered: false,
      recovering,
      delayMs,
    };
  };
};
