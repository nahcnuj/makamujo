import { describe, expect, it } from "bun:test";
import { createProgramRecord } from "./lifecycle";
import { createProgramReport, formatProgramReport } from "./report";

const record = {
  ...createProgramRecord({
    id: "program-1",
    title: "年末流行語大賞",
    description: "定例企画",
    at: 1_000,
  }),
  phase: "retrospective" as const,
  history: [
    { at: 1_000, to: "planning" as const, actor: "agent" as const },
    { at: 2_000, to: "preparing" as const, actor: "human" as const },
    { at: 3_000, to: "announced" as const, actor: "human" as const },
    { at: 4_000, to: "running" as const, actor: "agent" as const },
    { at: 5_000, to: "retrospective" as const, actor: "agent" as const },
  ],
};

describe("program report", () => {
  it("reports a clean run as completed", () => {
    const report = createProgramReport(record, { at: 6_000 });
    expect(report).toMatchObject({
      programId: "program-1",
      outcome: "completed",
      headline: "「年末流行語大賞」が完了しました",
      anomalies: [],
    });
    expect(report.details).toContain(
      "preparing → announced → running → retrospective",
    );
  });

  it("flags anomalies as needing human attention", () => {
    const report = createProgramReport(record, {
      at: 6_000,
      anomalies: ["告知の承認が間に合わず開始できませんでした", " "],
    });
    expect(report.outcome).toBe("needsAttention");
    expect(report.anomalies).toEqual([
      "告知の承認が間に合わず開始できませんでした",
    ]);
    expect(formatProgramReport(report)).toContain(
      "- 告知の承認が間に合わず開始できませんでした",
    );
  });
});
