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
 * The confirmation is skipped for failures that cannot be warm-up (a collapsed
 * black screen, silence, a stalled clock or an aborted measurement): those go
 * straight to reporting and recovery so a real emergency is not delayed.
 * `check-stream.ts` sets its `blackScreen` flag from a minimum of 0 changed fps
 * in both regions, not from a luminance reading, so a picture that is merely
 * changing very slowly also carries that flag (issue #1828: min 0/0 but 1.2 /
 * 0.9 average fps). Such a measurement still has to be confirmed: restarting
 * the encoder when it is producing frames only puts it back at the start of the
 * same ramp. A collapsed picture with no measured frame changes is reported at
 * once.
 *
 * Issue #1869: a picture that averages ~18 changed fps yet drops to 0 changed
 * frames for a whole one-second bucket in *both* regions is not a slow ramp —
 * it is an intermittently vanishing composite. The 15:49 check on 2026-12-30
 * measured exactly that on its confirmation pass and deferred it as "measurably
 * alive/recovering", leaving 21 minutes for the picture to collapse to a full
 * black screen. {@link isIntermittentCollapse} keeps that signature out of the
 * deferral predicates so the next 15-minute cycle is not spent on a known
 * unstable composite.
 *
 * Issue #1892: the same intermittent collapse also occurs with mid-range
 * averages. On 2026-12-31 the 15:17 check (17.5 / 19.2 avg fps, min 4 / 4) was
 * confirmed at 15:20 with `videoMinFps=0, videoAvgFps=6.8, gameMinFps=0,
 * gameAvgFps=7.2, blackScreen=true`. Both averages fell below the original
 * 10 fps cutoff, so `isSlowButAliveWarmup` deferred it as a slow ramp; two more
 * deferrals later the picture collapsed to 0 / 0 fps at 15:55. Lowering the
 * cutoff to 5 fps caught that case, but #1924 showed the same signature at
 * 3-5 fps averages. The threshold now matches `SLOW_BUT_ALIVE_MIN_AVG_FPS` so
 * any picture that is "alive" by that metric but loses a whole one-second
 * bucket in both regions is treated as intermittent collapse, not a steady
 * ramp, without misclassifying the uniformly slow #1828 picture (1.2 / 0.9 fps).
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
 * Minimum average changed fps, for both regions, that proves a measurement
 * still saw frames being drawn. `check-stream.ts` already rejects pixel noise
 * below its tolerance before counting a change, so a picture averaging at
 * least half a changed frame per second is not a uniformly black picture.
 *
 * The 2026-12-20 03:21 incident (#1828) was flagged `blackScreen` from a zero
 * minimum bucket while its averages were 1.2 / 0.9 fps. A genuinely collapsed
 * black screen samples no changes at all (0 / 0 fps) and stays decisive.
 */
export const FRAME_PRODUCING_MIN_AVG_FPS = 0.5;

/** Whether both regions were seen changing during the sampling window. */
const didProduceFrames = (evidence: ConfirmationEvidence): boolean => {
  const videoAvg = evidence.videoAvgFps;
  const gameAvg = evidence.gameAvgFps;
  return (
    typeof videoAvg === "number" &&
    typeof gameAvg === "number" &&
    videoAvg >= FRAME_PRODUCING_MIN_AVG_FPS &&
    gameAvg >= FRAME_PRODUCING_MIN_AVG_FPS
  );
};

/**
 * True when a failed measurement has the warm-up signature: the player is
 * alive (audio decoded, media clock advanced) but the measured picture is
 * below the 24 fps floor, without being a collapsed black screen.
 *
 * The check's `blackScreen` flag comes from a zero *minimum* bucket, not from
 * measuring luminance, so it also appears on slow-but-changing pictures. When
 * both averages show that frames were produced, the failure is deferred to the
 * confirmation measurement instead of being treated as an emergency.
 *
 * This reuses `shouldRecoverDeliveredStream` for the audio/clock/fps part so
 * the confirmation and recovery decisions cannot drift apart.
 */
export const isWarmupSignature = (evidence: ConfirmationEvidence): boolean =>
  shouldRecoverDeliveredStream(evidence) &&
  (evidence.blackScreen !== true || didProduceFrames(evidence));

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
  if (isIntermittentCollapse(after)) return false;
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
 * True when the re-measured picture is still below the 24 fps floor but was
 * seen drawing frames. That covers two flat slow-ramp cases
 * {@link isRecoveringWarmup} misses:
 *
 * - the encoder is alive, clock advancing and no bucket is completely still,
 *   but the averages are not improving fast enough to cross the gain threshold
 *   (issue #1826, averages >= 3 fps);
 * - the check flagged a black screen because a one-second bucket had no
 *   changes, yet the window as a whole saw changes in both regions (issue
 *   #1828, averages 1.2 / 0.9 fps).
 *
 * Restarting either picture puts the encoder back at the start of the same
 * ramp, so the next cycle decides. A picture with no measured changes, or one
 * that is silent / clock-stalled, is collapsed rather than alive and still
 * reports at once.
 */
export const isSlowButAliveWarmup = (
  evidence: ConfirmationEvidence,
): boolean => {
  if (!isWarmupSignature(evidence)) return false;
  if (isIntermittentCollapse(evidence)) return false;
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
  if (!didProduceFrames(evidence)) return false;
  if (videoMin > 0 && gameMin > 0) {
    return (
      videoAvg >= SLOW_BUT_ALIVE_MIN_AVG_FPS &&
      gameAvg >= SLOW_BUT_ALIVE_MIN_AVG_FPS
    );
  }
  // A zero bucket means one second of the window had no changes, not that the
  // picture was collapsed. Both regions still averaged changed frames above
  // the noise floor over the window, so an empty bucket alone is not grounds
  // for resetting the encoder ramp (with or without the check's black flag).
  return true;
};

/**
 * Minimum average changed fps, on both regions, that separates an
 * intermittently vanishing composite from a slow encoder ramp.
 *
 * A warm-up ramp (issues #1820, #1822, #1826, #1828) produces few changed
 * frames across the whole window: its minimum and average fps rise together.
 * A picture averaging at least this many changed fps while at least one
 * one-second bucket in *both* regions recorded zero changes is different: the
 * composite is losing the entire picture for a second at a time between healthy
 * bursts, which is the signature that preceded the full black collapse in
 * #1869 (15:49 confirmation: `videoMinFps=0, videoAvgFps=18.3,
 * gameMinFps=0, gameAvgFps=18.7, blackScreen=true`) and #1892 (15:20
 * confirmation: `videoMinFps=0, videoAvgFps=6.8, gameMinFps=0,
 * gameAvgFps=7.2, blackScreen=true`). The threshold matches
 * {@link SLOW_BUT_ALIVE_MIN_AVG_FPS}: any picture that is "alive" by that
 * metric but still lost a whole one-second bucket in both regions is
 * unstable, not a steady ramp (issue #1924).
 */
export const INTERMITTENT_COLLAPSE_MIN_AVG_FPS = SLOW_BUT_ALIVE_MIN_AVG_FPS;

/**
 * True when a measurement shows the whole picture intermittently disappearing
 * rather than ramping up slowly.
 *
 * Both regions must have a zero one-second bucket (`minFps === 0`) *and* a
 * window average of at least {@link INTERMITTENT_COLLAPSE_MIN_AVG_FPS}. A low
 * average with a zero bucket is the slow/low-avg picture already covered by
 * {@link isSlowButAliveWarmup}; missing or negative values fail closed (return
 * false) so only this measured signature is excluded.
 */
export const isIntermittentCollapse = (
  evidence: ConfirmationEvidence,
): boolean => {
  const videoMin = evidence.videoMinFps;
  const gameMin = evidence.gameMinFps;
  const videoAvg = evidence.videoAvgFps;
  const gameAvg = evidence.gameAvgFps;
  return (
    videoMin === 0 &&
    gameMin === 0 &&
    typeof videoAvg === "number" &&
    typeof gameAvg === "number" &&
    videoAvg >= INTERMITTENT_COLLAPSE_MIN_AVG_FPS &&
    gameAvg >= INTERMITTENT_COLLAPSE_MIN_AVG_FPS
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
