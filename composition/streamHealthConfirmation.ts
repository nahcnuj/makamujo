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

/** The failed result's details plus the black-screen flag the checker emits. */
export interface ConfirmationEvidence extends DeliveredStreamEvidence {
  blackScreen?: boolean;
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

export interface StreamHealthConfirmationOptions {
  /** Details of the first, failed measurement. */
  evidence: ConfirmationEvidence;
  /** Re-runs the full check; resolves true when the second picture is healthy. */
  runCheck: () => Promise<boolean>;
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
      return { act: true, reconfirmed: false, recovered: false, delayMs: 0 };
    }

    await sleep(delayMs);
    let healthy = false;
    try {
      healthy = await options.runCheck();
    } catch {
      healthy = false;
    }
    return {
      act: !healthy,
      reconfirmed: true,
      recovered: healthy,
      delayMs,
    };
  };
};
