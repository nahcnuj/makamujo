/**
 * Pure policy that turns a repeating anomaly into a *human-facing* alert.
 *
 * The composite-freeze ladder deliberately does not recover from an ambiguous
 * still picture (a legitimate menu / tutorial / result screen looks exactly like
 * a stuck non-black picture). Restarting on that evidence produced a black-screen
 * ⇄ menu loop on 2026-12-16 and the stream stayed unusable for hours. Not acting
 * is only safe if the anomaly is *reported*: a menu that never changes for an
 * hour is not a legitimate pause any more. This policy keeps the anchor of the
 * current anomalous run across the server's 11-minute restarts and emits an
 * alert once the run is long enough, then repeats at a bounded cadence so a
 * multi-hour incident is not announced once and then forgotten.
 */

export interface AnomalyAlertConfig {
  /** How long the anomaly must continue before the first alert. */
  alertAfterMs: number;
  /** Minimum gap between repeated alerts for the same uninterrupted run. */
  alertRepeatMs: number;
}

export const ANOMALY_ALERT_DEFAULT_CONFIG: AnomalyAlertConfig = {
  // Five minutes is well past any legitimate static screen (menu, tutorial,
  // result) but still far earlier than the hours-long 2026-12-16 incident.
  alertAfterMs: 300_000,
  alertRepeatMs: 300_000,
};

export interface AnomalyAlertState {
  /** Start of the current uninterrupted anomalous run. */
  sinceMs: number | undefined;
  /** Last time an alert was emitted for that run. */
  lastAlertAtMs: number | undefined;
}

export const createAnomalyAlertState = (): AnomalyAlertState => ({
  sinceMs: undefined,
  lastAlertAtMs: undefined,
});

export interface AnomalyObservation {
  /** `true` while the anomaly is present in this cycle. */
  active: boolean;
  nowMs: number;
}

export interface AnomalyAlertDecision {
  state: AnomalyAlertState;
  /** Duration of the anomalous run when an alert should be sent. */
  alertAfterMs: number | undefined;
}

/**
 * Fold one observation into the alert state.
 *
 * A clean cycle ends the run and clears both anchors, so a later incident starts
 * from zero. While the anomaly continues the anchor survives (the caller keeps
 * the state in `var/` across process restarts), and an alert is emitted at most
 * once per `alertRepeatMs`.
 */
export const observeAnomaly = (
  state: AnomalyAlertState,
  observation: AnomalyObservation,
  config: AnomalyAlertConfig = ANOMALY_ALERT_DEFAULT_CONFIG,
): AnomalyAlertDecision => {
  if (!observation.active) {
    return { state: createAnomalyAlertState(), alertAfterMs: undefined };
  }

  const sinceMs = state.sinceMs ?? observation.nowMs;
  const durationMs = Math.max(0, observation.nowMs - sinceMs);
  const nextState: AnomalyAlertState = { ...state, sinceMs };
  const due =
    durationMs >= config.alertAfterMs &&
    (state.lastAlertAtMs === undefined ||
      observation.nowMs - state.lastAlertAtMs >= config.alertRepeatMs);
  if (!due) {
    return { state: nextState, alertAfterMs: undefined };
  }
  return {
    state: { ...nextState, lastAlertAtMs: observation.nowMs },
    alertAfterMs: durationMs,
  };
};
