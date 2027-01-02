/**
 * Reaction policy for the delivered picture that stays still for minutes.
 *
 * The scheduled health checker reads the watch page from the outside, so it is
 * the authority that *detects* anomalies — but it cannot heal them, and the
 * browser-session watchdogs only see Chromium. No probe inside the session
 * watches the **composite output** (the x264 encode fed by the XSHM capture of
 * Xorg :10 — the picture nicovideo actually delivers): when that composite
 * freezes while the game page keeps animating, only restarting OBS / Xorg
 * helps. Recovery therefore has to run where the restart commands exist — on
 * the streaming host. The decidable part lives here as a pure policy:
 * fold per-cycle observations "the delivered picture measured still" and take
 * the next rung of the escalation ladder only after consecutive still cycles
 * while the cooldown since the previous recovery has elapsed. A legitimately
 * still stretch (result screen during free-talk, an expired program) is over
 * within one check cycle, so a multi-cycle run is required before acting.
 */

/** Recovery actions in escalation order. Deeper ones restart more services. */
export const COMPOSITE_FREEZE_RECOVERIES = [
  "obs",
  "xorgAndObs",
  "browserAndBroadcastStack",
] as const;

export type CompositeFreezeRecovery =
  (typeof COMPOSITE_FREEZE_RECOVERIES)[number];

export interface CompositeFreezeState {
  /** Consecutive cycles in a row that measured the picture still. */
  stillCycles: number;
  /** Which rung of the recovery ladder is next. */
  recoveryIndex: number;
  /** When the last recovery ran (`undefined` = nothing has run yet). */
  lastRecoveryAtMs: number | undefined;
  /**
   * When the current uninterrupted run of still observations began. Unlike
   * `stillCycles`, this survives the streak reset after a recovery, so the
   * watchdog can tell how long the picture has been failing to recover even
   * while it keeps shaking the ladder. Cleared by a moving picture (and by the
   * watchdog on an off-air cycle).
   */
  stalledSinceMs: number | undefined;
  /** Recoveries run since the picture last moved; drives cooldown backoff. */
  recoveriesRun?: number;
}

export const createCompositeFreezeState = (): CompositeFreezeState => ({
  stillCycles: 0,
  recoveryIndex: 0,
  lastRecoveryAtMs: undefined,
  stalledSinceMs: undefined,
  recoveriesRun: 0,
});
/**
 * One cycle's measurement of the delivered picture.
 * `still` — the sampler saw the picture stop changing while presenting frames;
 * `moving` — the picture kept changing (healthy);
 * `unknown` — unmeasurable (no video yet, mid-roll advertisement, player
 * rebuilding its element, the sampling racing a navigation). Mid-roll
 * advertisements freeze the live `<video>` exactly like a stall, so judging
 * them would report healthy streams as still and bridging the streak across
 * one would let an advertisement carry a freeze streak. Unmeasurable cycles
 * therefore reset the streak — but nothing else: the recovery ladder and the
 * cooldown are the record of recoveries that already ran, and "this cycle
 * could not be measured" is not evidence that the composite recovered.
 */
export type CompositeFreezeMotion = "still" | "moving" | "unknown";

export interface CompositeFreezeCycle {
  motion: CompositeFreezeMotion;
  nowMs: number;
}

export interface CompositeFreezeConfig {
  /** Still cycles must continue in a row before any recovery runs. */
  cyclesRequired: number;
  /** Minimum gap between two recoveries. */
  recoveryCooldownMs: number;
}

export const COMPOSITE_FREEZE_DEFAULT_CONFIG: CompositeFreezeConfig = {
  // One cycle below 1 fps is already a dead picture: the delivered program
  // keeps its motion unless the composite output stalled, so a single measured
  // zero-fps window is a stall ([2026-10-21 08:22:54 JST] videoMinFps=0,
  // videoAvgFps=0.1). The former 3-cycle default held the recovery back for
  // minutes while the scheduled health check raised the issue every hour, and
  // a legitimately still stretch is excluded upstream by `isOnAirFromClock`
  // (its media clock does not advance), not by the streak length.
  cyclesRequired: 1,
  // A still window has already proven the composite stalled. The cooldown is
  // only there to let a recovery settle before the next, deeper rung; a full
  // minute spent waiting between rungs left the picture black for minutes
  // after the 2026-12-14 freeze. 30s is enough for OBS/Xorg to come back.
  recoveryCooldownMs: 30_000,
};

export type CompositeFreezeDecision = {
  state: CompositeFreezeState;
  /** `undefined` = keep watching; otherwise run this recovery now. */
  action: CompositeFreezeRecovery | undefined;
};

const frozenState = (
  state: CompositeFreezeState,
  nowMs: number,
): CompositeFreezeState => ({
  ...state,
  stillCycles: state.stillCycles + 1,
  stalledSinceMs: state.stalledSinceMs ?? nowMs,
});

const resetState = (): CompositeFreezeState => createCompositeFreezeState();

/**
 * Take one cycle's measurement into the running state.
 *
 * `moving` (the picture proved healthy) resets everything: the streak, the
 * ladder, and the cooldown anchor, so the next freeze starts from the first
 * rung. `unknown` resets only the streak: an unmeasurable cycle is not proof
 * that the composite recovered, so the ladder position and the cooldown of a
 * recovery that already ran are kept — otherwise a stream that cannot be
 * measured every cycle (mid-roll advertisements, the player rebuilding its
 * element, the process restarting) would never climb past the first rung and
 * the deepest rungs would stay unreachable for exactly the freezes they exist
 * for.
 *
 * A `still` streak accumulates; `cyclesRequired` (`1` by default) is reached
 * after that many consecutive still cycles. Once it is reached and the
 * cooldown has elapsed, the next rung of the ladder runs and the streak
 * restarts from the following cycle, with the ladder position advanced for the
 * next time. While the cooldown has not elapsed the streak is kept — it does
 * not build toward the next rung — so the next still cycle after the cooldown
 * takes that rung.
 */
export const observeCompositeFreezeCycle = (
  state: CompositeFreezeState,
  cycle: CompositeFreezeCycle,
  config: CompositeFreezeConfig = COMPOSITE_FREEZE_DEFAULT_CONFIG,
): CompositeFreezeDecision => {
  if (cycle.motion === "moving") {
    return { state: resetState(), action: undefined };
  }
  if (cycle.motion === "unknown") {
    return { state: { ...state, stillCycles: 0 }, action: undefined };
  }

  const stillCycles = state.stillCycles + 1;
  // A freeze that survives every rung must not restart the whole stack every
  // cooldown forever: on 2026-12-31 the deepest rung ran 418 times in nine
  // hours, and the restart load itself kept the delivered picture degraded,
  // so the watchdog fed the condition it was measuring. Back the cooldown
  // off exponentially with how long the picture has been stalled (doubling
  // every five minutes, capped at fifteen), so a long unrecovered freeze is
  // retried occasionally instead of continuously, while a fresh freeze still
  // climbs the ladder at the base cooldown.
  const effectiveCooldownMs = Math.min(
    config.recoveryCooldownMs *
      2 ** Math.max(0, (state.recoveriesRun ?? 0) - 2),
    15 * 60_000,
  );
  const cooldownActive =
    state.lastRecoveryAtMs !== undefined &&
    cycle.nowMs - state.lastRecoveryAtMs < effectiveCooldownMs;
  if (stillCycles < config.cyclesRequired) {
    return { state: frozenState(state, cycle.nowMs), action: undefined };
  }
  if (cooldownActive) {
    // The cooldown spaces recoveries; a still cycle observed inside it does
    // not count toward the next rung, so the streak stays as it is instead
    // of building up while the previous recovery is still settling.
    return { state, action: undefined };
  }

  const rungIndex = Math.min(
    state.recoveryIndex,
    COMPOSITE_FREEZE_RECOVERIES.length - 1,
  );
  return {
    state: {
      stillCycles: 0,
      recoveryIndex: Math.min(
        rungIndex + 1,
        COMPOSITE_FREEZE_RECOVERIES.length - 1,
      ),
      // The cooldown is anchored to when the recovery actually runs, so the
      // measured picture has a fair chance to settle before the next rung.
      lastRecoveryAtMs: cycle.nowMs,
      // Keep the original anchor across the streak reset: the watchdog uses it
      // to report a picture that stays broken after the deepest rung.
      stalledSinceMs: state.stalledSinceMs ?? cycle.nowMs,
      recoveriesRun: (state.recoveriesRun ?? 0) + 1,
    },
    action: COMPOSITE_FREEZE_RECOVERIES[rungIndex],
  };
};
