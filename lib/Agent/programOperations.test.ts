import { describe, expect, it } from "bun:test";
import {
  PROGRAM_ANNOUNCEMENT_TTL_MS,
  type ProgramAnnouncement,
} from "../domain/program/announcement";
import type { ProgramReport } from "../domain/program/report";
import type { ProgramScheduleRule } from "../domain/program/schedule";
import {
  createEmptyProgramOperationState,
  type ProgramOperationState,
} from "../domain/program/state";
import {
  MakaMujo,
  PROGRAM_OPERATION_TICK_MS,
  type ProgramOperationsPolicy,
  type TalkModel,
  type TTS,
} from ".";

const START_AT = Date.UTC(2026, 11, 31, 12, 0, 0); // 2026-12-31 21:00 JST
const PLAN_AT = START_AT - 7 * 60 * 60_000;
const ANNOUNCE_AT = START_AT - 60 * 60_000;
const END_AT = START_AT + 30 * 60_000;

const RULE: ProgramScheduleRule = {
  id: "yearly-test",
  title: "流行語大賞",
  description: "今年の言葉を振り返る",
  month: 12,
  day: 31,
  hour: 21,
  minute: 0,
  durationMinutes: 30,
  planLeadMs: 7 * 60 * 60_000,
  announcementLeadMs: 60 * 60_000,
};

const PROGRAM_ID = `${RULE.id}:${START_AT}`;

const stubTalkModel: TalkModel = {
  generate: () => "",
  learn: () => {},
  unlearn: () => {},
  toJSON: () => "{}",
};

const createHarness = () => {
  const backing = { state: createEmptyProgramOperationState() };
  const clock = { now: PLAN_AT };
  const ttsTexts: string[] = [];
  const published: Array<ProgramAnnouncement | undefined> = [];
  const reports: ProgramReport[] = [];

  const store = {
    load: (): ProgramOperationState => structuredClone(backing.state),
    save: (state: ProgramOperationState): void => {
      backing.state = structuredClone(state);
    },
  };

  const policy: ProgramOperationsPolicy = {
    rules: [RULE],
    store,
    publish: () => {
      published.push(
        agent.getProgramOperationsSnapshot(clock.now).announcement,
      );
    },
    report: async (report) => {
      reports.push(report);
    },
    now: () => clock.now,
  };

  const tts: TTS = {
    speech: async (text: string) => {
      ttsTexts.push(text);
    },
  };

  const agent = MakaMujo.empty(stubTalkModel, tts, {
    programOperationsPolicy: policy,
  });

  return {
    agent,
    backing,
    clock,
    ttsTexts,
    published,
    reports,
    store,
    policy,
    stubTalkModel,
    tts,
  };
};

describe("MakaMujo program operations (agent-owned)", () => {
  it("creates a scheduled program record on plan tick and exposes it via snapshot", async () => {
    const h = createHarness();

    await h.agent.tickProgramOperations(PLAN_AT);

    const snapshot = h.agent.getProgramOperationsSnapshot(PLAN_AT);
    expect(snapshot.programs).toHaveLength(1);
    expect(snapshot.programs[0]?.id).toBe(PROGRAM_ID);
    expect(snapshot.programs[0]?.phase).toBe("planning");
    expect(snapshot.pendingApprovals).toEqual([
      {
        programId: PROGRAM_ID,
        title: "流行語大賞",
        gate: "plan",
        targetPhase: "preparing",
        headline: "流行語大賞：準備の承認をお願いします",
      },
    ]);
    // persisted by the agent-owned store port
    expect(h.backing.state.programs[0]?.phase).toBe("planning");
  });

  it("requires human approval gates (agent cannot self-approve) and advances only on approval", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);

    // wrong gate is rejected
    expect(await h.agent.approveProgramOperation(PROGRAM_ID, "report")).toBe(
      false,
    );
    expect(
      h.agent.getProgramOperationsSnapshot(PLAN_AT).programs[0]?.phase,
    ).toBe("planning");

    // human approves plan -> preparing
    expect(await h.agent.approveProgramOperation(PROGRAM_ID, "plan")).toBe(
      true,
    );
    expect(
      h.agent.getProgramOperationsSnapshot(PLAN_AT).programs[0]?.phase,
    ).toBe("preparing");

    // announce action drafts announcement but still needs human approval
    h.clock.now = ANNOUNCE_AT;
    await h.agent.tickProgramOperations(ANNOUNCE_AT);
    const afterAnnounce = h.agent.getProgramOperationsSnapshot(ANNOUNCE_AT);
    expect(afterAnnounce.programs[0]?.phase).toBe("preparing");
    expect(afterAnnounce.programs[0]?.announcementDraft?.headline).toContain(
      "流行語大賞",
    );
    expect(afterAnnounce.pendingApprovals[0]?.gate).toBe("announcement");

    // cannot skip to running without announcement approval
    h.clock.now = START_AT;
    await h.agent.tickProgramOperations(START_AT);
    const afterStart = h.agent.getProgramOperationsSnapshot(START_AT);
    expect(afterStart.programs[0]?.phase).toBe("preparing");
    // agent reports the anomaly (missed start) through the report port
    expect(
      h.reports.some((r) =>
        r.anomalies.some((a) => a.includes("開始できませんでした")),
      ),
    ).toBe(true);
  });

  it("runs the approved lifecycle and delivers report through the injected port", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "plan");

    h.clock.now = ANNOUNCE_AT;
    await h.agent.tickProgramOperations(ANNOUNCE_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "announcement");

    h.clock.now = START_AT;
    await h.agent.tickProgramOperations(START_AT);
    expect(
      h.agent.getProgramOperationsSnapshot(START_AT).programs[0]?.phase,
    ).toBe("running");
    // start speech was spoken
    expect(h.ttsTexts.some((t) => t.includes("流行語大賞"))).toBe(true);

    h.clock.now = END_AT;
    await h.agent.tickProgramOperations(END_AT);
    const afterEnd = h.agent.getProgramOperationsSnapshot(END_AT);
    expect(afterEnd.programs[0]?.phase).toBe("retrospective");
    expect(afterEnd.pendingApprovals[0]?.gate).toBe("report");
    // report delivered via injected port (not by app service)
    expect(
      h.reports.some(
        (r) => r.programId === PROGRAM_ID && r.outcome === "completed",
      ),
    ).toBe(true);

    // completing requires human report approval
    expect(await h.agent.approveProgramOperation(PROGRAM_ID, "report")).toBe(
      true,
    );
    expect(
      h.agent.getProgramOperationsSnapshot(END_AT).programs[0]?.phase,
    ).toBe("completed");
  });

  it("startProgramOperationTick drives ticks on an injected interval", async () => {
    const h = createHarness();
    const callbacks: Array<() => void> = [];
    let cleared: unknown;
    const driver = h.agent.startProgramOperationTick({
      intervalMs: 123_000,
      setIntervalFn: ((cb: () => void, ms?: number) => {
        expect(ms).toBe(123_000);
        callbacks.push(cb);
        return { unref: () => {} } as unknown as ReturnType<typeof setInterval>;
      }) as typeof setInterval,
      clearIntervalFn: ((t: ReturnType<typeof setInterval>) => {
        cleared = t;
      }) as typeof clearInterval,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.agent.getProgramOperationsSnapshot().programs[0]?.phase).toBe(
      "planning",
    );
    expect(callbacks).toHaveLength(1);
    driver.stop();
    expect(cleared).toBeDefined();
  });

  it("exposes the default tick interval constant", () => {
    expect(PROGRAM_OPERATION_TICK_MS).toBe(60_000);
  });

  it("notifies humans once per pending approval gate through the report port", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);
    await h.agent.tickProgramOperations(PLAN_AT + 60_000);

    const pending = h.reports.filter(
      (r) => r.id === `${PROGRAM_ID}-pending-plan`,
    );
    expect(pending).toHaveLength(1);
    expect(pending[0]?.headline).toContain("承認待ち");
    expect(pending[0]?.outcome).toBe("needsAttention");
  });

  it("does not replay a scheduled plan after a restart", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);
    expect(await h.agent.approveProgramOperation(PROGRAM_ID, "plan")).toBe(
      true,
    );

    const restarted = MakaMujo.empty(
      h.stubTalkModel,
      {
        speech: async () => {},
      },
      {
        programOperationsPolicy: h.policy,
      },
    );
    await restarted.tickProgramOperations(PLAN_AT);
    await restarted.tickProgramOperations(ANNOUNCE_AT);

    const snapshot = restarted.getProgramOperationsSnapshot(ANNOUNCE_AT);
    expect(snapshot.programs).toHaveLength(1);
    expect(snapshot.programs[0]?.phase).toBe("preparing");
    expect(snapshot.pendingApprovals[0]?.gate).toBe("announcement");
  });

  it("hides the announcement after its TTL expires", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "plan");
    await h.agent.tickProgramOperations(ANNOUNCE_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "announcement");
    await h.agent.tickProgramOperations(START_AT);

    expect(
      h.agent.getProgramOperationsSnapshot(START_AT).announcement?.headline,
    ).toContain("流行語大賞");
    expect(
      h.agent.getProgramOperationsSnapshot(
        START_AT + PROGRAM_ANNOUNCEMENT_TTL_MS,
      ).announcement,
    ).toBeUndefined();
  });

  it("keeps program state and announcement when speech delivery fails", async () => {
    const h = createHarness();
    h.tts.speech = async () => {
      throw new Error("tts unavailable");
    };
    await h.agent.tickProgramOperations(PLAN_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "plan");
    await h.agent.tickProgramOperations(ANNOUNCE_AT);
    await h.agent.approveProgramOperation(PROGRAM_ID, "announcement");
    await h.agent.tickProgramOperations(START_AT);

    const snapshot = h.agent.getProgramOperationsSnapshot(START_AT);
    expect(snapshot.programs[0]?.phase).toBe("running");
    expect(snapshot.announcement?.phase).toBe("running");
    expect(h.published.at(-1)?.headline).toContain("流行語大賞");
    expect(h.backing.state.programs[0]?.phase).toBe("running");
  });

  it("allows a human to cancel regardless of the approval gate", async () => {
    const h = createHarness();
    await h.agent.tickProgramOperations(PLAN_AT);
    expect(
      await h.agent.cancelProgramOperation(PROGRAM_ID, "企画を見送る"),
    ).toBe(true);
    const snapshot = h.agent.getProgramOperationsSnapshot(PLAN_AT);
    expect(snapshot.programs[0]?.phase).toBe("cancelled");
    expect(snapshot.pendingApprovals).toEqual([]);
    expect(h.backing.state.programs[0]?.phase).toBe("cancelled");
  });
});
