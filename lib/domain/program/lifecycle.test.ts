import { describe, expect, it } from "bun:test";
import {
  APPROVAL_GATE_TARGET,
  advanceProgram,
  createProgramRecord,
  findProgramByScheduleKey,
  isTerminalProgramPhase,
  type ProgramRecord,
  pendingApprovalGate,
  withAnnouncementDraft,
} from "./lifecycle";

const planning = createProgramRecord({
  id: "program-1",
  title: "  年末流行語大賞  ",
  description: " 今年の言葉を振り返る ",
  at: 1_000,
  scheduleKey: "yearly:2026-12-31T12:00:00.000Z",
  scheduledStartAt: 1_800_000,
  scheduledEndAt: 1_830_000,
});

describe("program lifecycle", () => {
  it("creates a planning record with normalized text and history", () => {
    expect(planning.title).toBe("年末流行語大賞");
    expect(planning.description).toBe("今年の言葉を振り返る");
    expect(planning.phase).toBe("planning");
    expect(planning.history).toEqual([
      { at: 1_000, to: "planning", actor: "agent" },
    ]);
    expect(planning.scheduleKey).toBe("yearly:2026-12-31T12:00:00.000Z");
  });

  it("requires a human gate for planning to preparation", () => {
    const result = advanceProgram(planning, {
      target: "preparing",
      actor: "agent",
      at: 2_000,
    });
    expect(result).toEqual({ kind: "approvalRequired", gate: "plan" });
  });

  it("records the approval time when a human opens the gate", () => {
    const result = advanceProgram(planning, {
      target: "preparing",
      actor: "human",
      at: 3_000,
      approvalAt: 3_000,
      note: "企画を確認しました",
    });
    expect(result.kind).toBe("advanced");
    if (result.kind !== "advanced") return;
    expect(result.record.phase).toBe("preparing");
    expect(result.record.approvals.plan).toBe(3_000);
    expect(result.record.history.at(-1)).toEqual({
      at: 3_000,
      from: "planning",
      to: "preparing",
      actor: "human",
      note: "企画を確認しました",
    });
    expect(planning.phase).toBe("planning");
  });

  it("rejects a human approval without an approval time", () => {
    expect(
      advanceProgram(planning, {
        target: "preparing",
        actor: "human",
        at: 3_000,
      }),
    ).toEqual({ kind: "invalid", reason: "approvalMissing" });
  });

  it("lets the agent run the ungated transitions after announcement approval", () => {
    const announced: ProgramRecord = {
      ...planning,
      phase: "announced",
      approvals: { plan: 2_000, announcement: 2_500 },
    };
    const running = advanceProgram(announced, {
      target: "running",
      actor: "agent",
      at: 4_000,
    });
    expect(running.kind).toBe("advanced");
    if (running.kind !== "advanced") return;
    const retrospective = advanceProgram(running.record, {
      target: "retrospective",
      actor: "agent",
      at: 5_000,
    });
    expect(retrospective.kind).toBe("advanced");
    if (retrospective.kind !== "advanced") return;
    expect(
      advanceProgram(retrospective.record, {
        target: "completed",
        actor: "agent",
        at: 6_000,
      }),
    ).toEqual({ kind: "approvalRequired", gate: "report" });
  });

  it("rejects skipped or backwards transitions", () => {
    expect(
      advanceProgram(planning, {
        target: "running",
        actor: "human",
        at: 2_000,
        approvalAt: 2_000,
      }),
    ).toEqual({ kind: "invalid", reason: "forbiddenTransition" });
    expect(
      advanceProgram(planning, {
        target: "planning",
        actor: "agent",
        at: 2_000,
      }),
    ).toEqual({ kind: "invalid", reason: "samePhase" });
  });

  it("derives the approval gate from the current phase", () => {
    expect(pendingApprovalGate(planning)).toBe("plan");
    expect(pendingApprovalGate({ ...planning, phase: "preparing" })).toBe(
      "announcement",
    );
    expect(
      pendingApprovalGate({
        ...planning,
        phase: "preparing",
        approvals: { announcement: 1 },
      }),
    ).toBeUndefined();
    expect(
      pendingApprovalGate({ ...planning, phase: "running" }),
    ).toBeUndefined();
    expect(APPROVAL_GATE_TARGET.report).toBe("completed");
  });

  it("keeps an announcement draft until it is completed", () => {
    const draft = withAnnouncementDraft(planning, {
      headline: "まもなく開始",
      speech: "まもなく始まります",
    });
    expect(draft.announcementDraft?.headline).toBe("まもなく開始");
    expect(planning.announcementDraft).toBeUndefined();
    const result = advanceProgram(
      { ...draft, phase: "retrospective" },
      { target: "completed", actor: "human", at: 9_000, approvalAt: 9_000 },
    );
    expect(result.kind).toBe("advanced");
    if (result.kind !== "advanced") return;
    expect(result.record.announcementDraft).toBeUndefined();
  });

  it("finds the latest program for a schedule key and treats terminal phases as final", () => {
    const older = planning;
    const newer = { ...planning, id: "program-2", phase: "completed" as const };
    expect(
      findProgramByScheduleKey([older, newer], planning.scheduleKey ?? ""),
    ).toBe(newer);
    expect(findProgramByScheduleKey([], "missing")).toBeUndefined();
    expect(isTerminalProgramPhase("completed")).toBe(true);
    expect(isTerminalProgramPhase("planning")).toBe(false);
  });
});
