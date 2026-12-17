import { describe, expect, it } from "bun:test";
import type { ProgramAnnouncement } from "../domain/program/announcement";
import type { ProgramReport } from "../domain/program/report";
import {
  JST_OFFSET_MS,
  type ProgramScheduleRule,
} from "../domain/program/schedule";
import { ProgramOperationsService } from "./ProgramOperationsService";
import {
  createInMemoryProgramOperationStore,
  type ProgramOperationStore,
} from "./programOperationStore";

const START_AT = Date.UTC(2026, 11, 31, 21) - JST_OFFSET_MS;
const RULE: ProgramScheduleRule = {
  id: "yearly-buzzword",
  title: "年末流行語大賞",
  description: "今年の言葉を振り返る",
  month: 12,
  day: 31,
  hour: 21,
  minute: 0,
  durationMinutes: 30,
  planLeadMs: 7 * 24 * 60 * 60_000,
  announcementLeadMs: 24 * 60 * 60_000,
};

const silentLog = { log: () => {}, warn: () => {} };

const createHarness = (
  overrides: {
    store?: ProgramOperationStore;
    speak?: (text: string) => Promise<void>;
    report?: (report: ProgramReport) => void | Promise<void>;
  } = {},
) => {
  let now = START_AT - RULE.planLeadMs;
  const spoken: string[] = [];
  const published: Array<ProgramAnnouncement | undefined> = [];
  const reported: ProgramReport[] = [];
  const service = new ProgramOperationsService({
    rules: [RULE],
    now: () => now,
    store: overrides.store ?? createInMemoryProgramOperationStore(),
    speak: overrides.speak ?? (async (text) => void spoken.push(text)),
    publish: (announcement) => published.push(announcement),
    report:
      overrides.report ??
      ((report) => {
        reported.push(report);
      }),
    log: silentLog,
  });
  return {
    service,
    spoken,
    published,
    reported,
    setNow: (value: number) => {
      now = value;
    },
  };
};

describe("ProgramOperationsService", () => {
  it("creates one plan at the scheduled planning time", async () => {
    const harness = createHarness();
    await harness.service.tick();
    expect(
      harness.service.getState().programs.map((program) => program.phase),
    ).toEqual(["planning"]);
    await harness.service.tick();
    expect(harness.service.getState().programs).toHaveLength(1);
    expect(harness.spoken).toEqual([]);
  });

  it("walks through human approval gates and agent-run phases", async () => {
    const store = createInMemoryProgramOperationStore();
    const harness = createHarness({ store });
    const programId = `${RULE.id}:${START_AT}`;

    await harness.service.tick();
    expect(harness.service.getSnapshot().pendingApprovals[0]?.gate).toBe(
      "plan",
    );
    expect(await harness.service.approve(programId, "plan")).toBe(true);
    expect(await harness.service.approve(programId, "plan")).toBe(false);
    expect(harness.service.getState().programs[0]?.phase).toBe("preparing");

    harness.setNow(START_AT - RULE.announcementLeadMs);
    await harness.service.tick();
    expect(
      harness.service.getState().programs[0]?.announcementDraft?.headline,
    ).toBe("まもなく「年末流行語大賞」が始まります");
    expect(harness.service.getSnapshot().pendingApprovals[0]?.gate).toBe(
      "announcement",
    );
    expect(await harness.service.approve(programId, "announcement")).toBe(true);

    harness.setNow(START_AT);
    await harness.service.tick();
    expect(harness.service.getState().programs[0]?.phase).toBe("running");
    expect(harness.published.at(-1)?.headline).toBe(
      "「年末流行語大賞」開催中！",
    );
    expect(harness.spoken).toEqual([
      "ただいまから「年末流行語大賞」を始めます。",
    ]);

    harness.setNow(START_AT + 30 * 60_000);
    await harness.service.tick();
    expect(harness.service.getState().programs[0]?.phase).toBe("retrospective");
    expect(harness.published.at(-1)?.phase).toBe("retrospective");
    // ゲート待ちの報告（plan / announcement / report）と完了報告の 4 件。
    expect(harness.reported).toHaveLength(4);
    expect(harness.reported.map((report) => report.outcome)).toEqual([
      "needsAttention",
      "needsAttention",
      "completed",
      "needsAttention",
    ]);
    expect(harness.reported[2]?.headline).toContain("完了しました");
    expect(harness.service.getSnapshot().pendingApprovals[0]?.gate).toBe(
      "report",
    );
    expect(await harness.service.approve(programId, "report")).toBe(true);
    expect(harness.service.getState().programs[0]?.phase).toBe("completed");
    expect(harness.service.getSnapshot().announcement).toBeUndefined();

    // A fresh service resumes from the persisted state without replaying actions.
    const resumed = new ProgramOperationsService({
      rules: [RULE],
      now: () => START_AT + 31 * 60_000,
      store,
      speak: async () => {},
      publish: () => {},
      report: () => {},
      log: silentLog,
    });
    await resumed.tick();
    expect(resumed.getState().programs[0]?.phase).toBe("completed");
    expect(resumed.getState().programs).toHaveLength(1);
  });

  it("reports an anomaly when the announcement approval missed the start", async () => {
    const harness = createHarness();
    const programId = `${RULE.id}:${START_AT}`;
    await harness.service.tick();
    await harness.service.approve(programId, "plan");
    harness.setNow(START_AT - RULE.announcementLeadMs);
    await harness.service.tick();
    harness.setNow(START_AT);
    await harness.service.tick();
    expect(harness.service.getState().programs[0]?.phase).toBe("preparing");
    expect(harness.published).toEqual([]);
    // ゲート待ちの報告 2 件と、開始に失敗した anomaly 報告の 3 件。
    expect(harness.reported).toHaveLength(3);
    const anomalyReport = harness.reported.find((report) =>
      report.anomalies.some((anomaly) =>
        anomaly.includes("告知の承認が間に合わず"),
      ),
    );
    expect(anomalyReport).toBeDefined();
    expect(anomalyReport?.outcome).toBe("needsAttention");
    expect(harness.service.getSnapshot().reports[0]?.outcome).toBe(
      "needsAttention",
    );
  });

  it("does not report an anomaly when the announcement was approved early", async () => {
    const harness = createHarness();
    const programId = `${RULE.id}:${START_AT}`;
    await harness.service.tick();
    await harness.service.approve(programId, "plan");
    await harness.service.approve(programId, "announcement");

    harness.setNow(START_AT - RULE.announcementLeadMs);
    await harness.service.tick();
    harness.setNow(START_AT);
    await harness.service.tick();

    expect(harness.service.getState().programs[0]?.phase).toBe("running");
    // 計画作成直後の plan 承認待ちのみ。異常は出ない。
    expect(harness.reported).toHaveLength(1);
    expect(harness.reported[0]?.outcome).toBe("needsAttention");
    expect(harness.reported[0]?.anomalies).toContain("承認待ち: plan");
  });

  it("reports a speech failure but keeps the state and the overlay", async () => {
    const harness = createHarness({
      speak: async () => {
        throw new Error("tts down");
      },
    });
    const programId = `${RULE.id}:${START_AT}`;
    await harness.service.tick();
    await harness.service.approve(programId, "plan");
    harness.setNow(START_AT - RULE.announcementLeadMs);
    await harness.service.tick();
    await harness.service.approve(programId, "announcement");
    harness.setNow(START_AT);
    await harness.service.tick();
    expect(harness.service.getState().programs[0]?.phase).toBe("running");
    expect(harness.published.at(-1)?.phase).toBe("running");
    // ゲート待ちの報告と発話失敗の報告が混ざる。
    expect(harness.reported.length).toBeGreaterThan(0);
    const speechFailureReport = harness.reported.find((report) =>
      report.anomalies.includes("発話に失敗しました"),
    );
    expect(speechFailureReport).toBeDefined();
  });

  it("cancels a plan without a gate and clears the announcement", async () => {
    const harness = createHarness();
    await harness.service.tick();
    const programId = `${RULE.id}:${START_AT}`;
    expect(await harness.service.cancel(programId, "やめる")).toBe(true);
    expect(harness.service.getState().programs[0]?.phase).toBe("cancelled");
    expect(harness.service.getState().programs[0]?.history.at(-1)?.note).toBe(
      "やめる",
    );
    expect(await harness.service.cancel(programId)).toBe(false);

    harness.setNow(START_AT);
    await harness.service.tick();
    harness.setNow(START_AT + 30 * 60_000);
    await harness.service.tick();
    // 計画作成直後の plan 承認待ちのみ。異常は出ない。
    expect(harness.reported).toHaveLength(1);
    expect(harness.reported[0]?.outcome).toBe("needsAttention");
    expect(harness.reported[0]?.anomalies).toContain("承認待ち: plan");
  });
});
