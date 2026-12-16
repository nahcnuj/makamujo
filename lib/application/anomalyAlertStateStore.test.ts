import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAnomalyAlertState } from "../domain/broadcasting/AnomalyAlertPolicy";
import {
  ANOMALY_ALERT_STATE_BASENAME,
  loadAnomalyAlertState,
  parseAnomalyAlertState,
  saveAnomalyAlertState,
} from "./anomalyAlertStateStore";

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "anomaly-alert-state-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("parseAnomalyAlertState", () => {
  it("starts fresh for missing or corrupt input", () => {
    expect(parseAnomalyAlertState(undefined)).toEqual(
      createAnomalyAlertState(),
    );
    expect(parseAnomalyAlertState("nope")).toEqual(createAnomalyAlertState());
  });

  it("keeps valid anchors and drops invalid ones", () => {
    expect(
      parseAnomalyAlertState({ sinceMs: 1_000, lastAlertAtMs: -1 }),
    ).toEqual({ sinceMs: 1_000, lastAlertAtMs: undefined });
  });
});

describe("anomaly alert state files", () => {
  it("round-trips the anchors across a restart", () => {
    const filePath = join(makeTempDir(), ANOMALY_ALERT_STATE_BASENAME);
    const state = { sinceMs: 1_000, lastAlertAtMs: 301_000 };
    saveAnomalyAlertState(filePath, state);
    expect(loadAnomalyAlertState(filePath)).toEqual(state);
    expect(readFileSync(filePath, "utf8").endsWith("\n")).toBe(true);
  });

  it("starts fresh when the file is truncated", () => {
    const filePath = join(makeTempDir(), ANOMALY_ALERT_STATE_BASENAME);
    writeFileSync(filePath, "{ broken", "utf8");
    expect(loadAnomalyAlertState(filePath)).toEqual(createAnomalyAlertState());
  });
});
