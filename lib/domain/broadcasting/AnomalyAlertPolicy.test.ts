import { describe, expect, it } from "bun:test";
import {
  ANOMALY_ALERT_DEFAULT_CONFIG,
  createAnomalyAlertState,
  observeAnomaly,
} from "./AnomalyAlertPolicy";

const config = {
  alertAfterMs: 300_000,
  alertRepeatMs: 300_000,
};

describe("observeAnomaly", () => {
  it("stays quiet until the anomaly has lasted long enough", () => {
    const first = observeAnomaly(
      createAnomalyAlertState(),
      { active: true, nowMs: 1_000 },
      config,
    );
    expect(first.alertAfterMs).toBeUndefined();
    expect(first.state.sinceMs).toBe(1_000);

    const before = observeAnomaly(
      first.state,
      { active: true, nowMs: 300_999 },
      config,
    );
    expect(before.alertAfterMs).toBeUndefined();
    expect(before.state.sinceMs).toBe(1_000);
  });

  it("alerts once at the threshold and repeats on the cadence", () => {
    const first = observeAnomaly(
      createAnomalyAlertState(),
      { active: true, nowMs: 1_000 },
      config,
    );
    const alerted = observeAnomaly(
      first.state,
      { active: true, nowMs: 301_000 },
      config,
    );
    expect(alerted.alertAfterMs).toBe(300_000);
    expect(alerted.state.lastAlertAtMs).toBe(301_000);

    expect(
      observeAnomaly(alerted.state, { active: true, nowMs: 400_000 }, config)
        .alertAfterMs,
    ).toBeUndefined();
    const again = observeAnomaly(
      alerted.state,
      { active: true, nowMs: 601_000 },
      config,
    );
    expect(again.alertAfterMs).toBe(600_000);
    expect(again.state.lastAlertAtMs).toBe(601_000);
  });

  it("clears both anchors when the anomaly ends", () => {
    const alerted = observeAnomaly(
      createAnomalyAlertState(),
      { active: true, nowMs: 1_000 },
      { ...config, alertAfterMs: 0 },
    );
    expect(alerted.alertAfterMs).toBe(0);

    const cleared = observeAnomaly(
      alerted.state,
      { active: false, nowMs: 2_000 },
      config,
    );
    expect(cleared.state).toEqual(createAnomalyAlertState());

    // A later incident starts from zero rather than inheriting the old anchor.
    const next = observeAnomaly(
      cleared.state,
      { active: true, nowMs: 2_000 },
      config,
    );
    expect(next.state.sinceMs).toBe(2_000);
    expect(next.alertAfterMs).toBeUndefined();
  });

  it("keeps the anchor after a process restart loads an old state", () => {
    const resumed = observeAnomaly(
      { sinceMs: 1_000, lastAlertAtMs: 301_000 },
      { active: true, nowMs: 601_000 },
      config,
    );
    expect(resumed.alertAfterMs).toBe(600_000);
  });

  it("uses the documented default thresholds", () => {
    expect(ANOMALY_ALERT_DEFAULT_CONFIG).toEqual(config);
  });
});
