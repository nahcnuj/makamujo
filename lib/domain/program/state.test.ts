import { describe, expect, it } from "bun:test";
import type { ProgramReport } from "./report";
import {
  appendProgramReport,
  createEmptyProgramOperationState,
  PROGRAM_REPORT_HISTORY_LIMIT,
} from "./state";

const reportWithId = (id: string): ProgramReport => ({
  id,
  programId: "program-1",
  title: "企画",
  outcome: "completed",
  headline: "完了",
  details: "",
  anomalies: [],
  at: 0,
});

describe("createEmptyProgramOperationState", () => {
  it("returns independent empty collections", () => {
    const state = createEmptyProgramOperationState();
    expect(state.programs).toEqual([]);
    expect(state.completedScheduleActions).toEqual([]);
    expect(state.reports).toEqual([]);
    expect(createEmptyProgramOperationState()).not.toBe(state);
  });
});

describe("appendProgramReport", () => {
  it("keeps a report once and puts newer reports first", () => {
    const empty = createEmptyProgramOperationState();
    const first = appendProgramReport(empty, reportWithId("r1"));
    const second = appendProgramReport(first, reportWithId("r2"));
    const duplicate = appendProgramReport(second, reportWithId("r1"));

    expect(second.reports.map((entry) => entry.id)).toEqual(["r2", "r1"]);
    expect(duplicate).toBe(second);
    expect(second.reports).toHaveLength(2);
    expect(empty.reports).toEqual([]);
  });

  it("drops the oldest reports beyond the history limit", () => {
    let state = createEmptyProgramOperationState();
    for (let index = 0; index < PROGRAM_REPORT_HISTORY_LIMIT + 5; index += 1) {
      state = appendProgramReport(state, reportWithId(`r${index}`));
    }
    expect(state.reports).toHaveLength(PROGRAM_REPORT_HISTORY_LIMIT);
    expect(state.reports[0]?.id).toBe(`r${PROGRAM_REPORT_HISTORY_LIMIT + 4}`);
    expect(state.reports.at(-1)?.id).toBe("r5");
  });
});
