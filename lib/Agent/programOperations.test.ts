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
  type ProgramOperationStore,
} from "../domain/program/state";
import {
  MakaMujo,
  type ProgramOperationsPolicy,
  type TalkModel,
  type TTS,
} from ".";

const stubTalkModel: TalkModel = {
  generate: () => "",
  learn: () => {},
  unlearn: () => {},
  toJSON: () => "{}",
};

const stubTts: TTS = {
  speech: async () => {},
};

const DAY = 24 * 60 * 60 * 1000;
const startAt = Date.UTC(2026, 11, 31, 21, 0) - 9 * 60 * 60 * 1000;
const planAt = startAt - 7 * DAY;
const announceAt = startAt - 60 * 60 * 1000;
const endAt = startAt + 30 * 60 * 1000;

const rule: ProgramScheduleRule = {
  id: "annual-test",
  title: "テスト年末企画",
  description: "みんなで振り返る",
  month: 12,
  day: 31,
  hour: 21,
  minute: 0,
  durationMinutes: 30,
  planLeadMs: 7 * DAY,
  announcementLeadMs: 60 * 60 * 1000,
};

type Harness = {
  agent: MakaMujo;
  clock: { at: number };
  storeState: { current: ProgramOperationState };
  published: Array<ProgramAnnouncement | undefined>;
  reports: ProgramReport[];
  spoken: string[];
};

const createHarness = (
  options: {
    enabled?: () => boolean;
    store?: ProgramOperationStore;
    tts?: TTS;
  } = {},
): Harness => {
  const clock = { at: planAt };
  const storeState = { current: createEmptyProgramOperationState() };
  const store =
    options.store ??
    ({
      load: () => storeState.current,
      save: (next) => {
        storeState.current = next;
      },
    } satisfies ProgramOperationStore);
  const published: Array<ProgramAnnouncement | undefined> = [];
  const reports: ProgramReport[] = [];
  const spoken: string[] = [];
  const policy: ProgramOperationsPolicy = {
    enabled: options.enabled,
    rules: [rule],
    now: () => clock.at,
    store,
    publish: (announcement) => {
      published.push(announcement);
    },
    report: (report) => {
      reports.push(report);
    },
  };
  const agent = new MakaMujo(stubTalkModel, options.tts ?? stubTts, {
    programOperationsPolicy: policy,
  });
  agent.onSpeech(async (event) => {
    spoken.push(event.text);
  });
  return { agent, clock, storeState, published, reports, spoken };
};

const createDisabledHarness = (): Harness => {
  const harness = createHarness({ enabled: () => false });
  return harness;
};

describe("MakaMujo owns program operations", () => {
  it("decides enablement itself and does nothing when disabled", async () => {
    const harness = createDisabledHarness();
    expect(harness.agent.programOperationsEnabled).toBe(false);

    await harness.agent.tickProgramOperations(planAt);
    expect(harness.agent.getProgramOperationsSnapshot().programs).toEqual([]);
    expect(
      await harness.agent.approveProgramOperation(
        "plan:annual-test:ignored",
        "plan",
      ),
    ).toBe(false);
  });

  it("plans a due schedule and tells the human about the approval gate", async () => {
    const harness = createHarness();
    expect(harness.agent.programOperationsEnabled).toBe(true);

    await harness.agent.tickProgramOperations(planAt);

    const snapshot = harness.agent.getProgramOperationsSnapshot();
    expect(snapshot.programs).toHaveLength(1);
    expect(snapshot.programs[0]?.phase).toBe("planning");
    expect(snapshot.pendingApprovals[0]?.gate).toBe("plan");
    expect(harness.reports.map((entry) => entry.id)).toContain(
      `${snapshot.programs[0]?.id}-pending-plan`,
    );

    await harness.agent.tickProgramOperations(planAt + 1);
    expect(
      harness.reports.filter(
        (entry) => entry.id === `${snapshot.programs[0]?.id}-pending-plan`,
      ),
    ).toHaveLength(1);
  });

  it("never passes an approval gate on its own and reports a missed start", async () => {
    const harness = createHarness();
    await harness.agent.tickProgramOperations(planAt);
    const programId = harness.storeState.current.programs[0]?.id;
    expect(programId).toBeDefined();

    await harness.agent.tickProgramOperations(announceAt);
    await harness.agent.tickProgramOperations(startAt);

    const snapshot = harness.agent.getProgramOperationsSnapshot();
    expect(snapshot.programs[0]?.phase).toBe("planning");
    expect(harness.published.at(-1)).toBeUndefined();
    expect(
      harness.reports.some((entry) => entry.headline.includes("確認")),
    ).toBe(true);
  });

  it("runs the lifecycle only through human-approved gates", async () => {
    const harness = createHarness();
    await harness.agent.tickProgramOperations(planAt);
    const programId = harness.storeState.current.programs[0]?.id;
    if (programId === undefined) throw new Error("plan was not created");

    expect(await harness.agent.approveProgramOperation(programId, "plan")).toBe(
      true,
    );
    expect(harness.storeState.current.programs[0]?.phase).toBe("preparing");

    await harness.agent.tickProgramOperations(announceAt);
    expect(
      harness.agent.getProgramOperationsSnapshot().pendingApprovals[0]?.gate,
    ).toBe("announcement");
    expect(
      harness.agent.getProgramOperationsSnapshot().programs[0]
        ?.announcementDraft?.headline,
    ).toContain("テスト年末企画");
    expect(harness.published).toHaveLength(0);

    expect(
      await harness.agent.approveProgramOperation(programId, "announcement"),
    ).toBe(true);
    await harness.agent.tickProgramOperations(startAt);
    expect(harness.storeState.current.programs[0]?.phase).toBe("running");
    expect(harness.published.at(-1)?.phase).toBe("running");
    expect(harness.spoken.some((text) => text.includes("始めます"))).toBe(true);

    await harness.agent.tickProgramOperations(endAt);
    expect(harness.storeState.current.programs[0]?.phase).toBe("retrospective");
    expect(harness.published.at(-1)?.phase).toBe("retrospective");
    expect(harness.reports.some((entry) => entry.programId === programId)).toBe(
      true,
    );

    expect(
      await harness.agent.approveProgramOperation(programId, "report"),
    ).toBe(true);
    expect(harness.storeState.current.programs[0]?.phase).toBe("completed");
    expect(
      harness.agent.getProgramOperationsSnapshot().announcement,
    ).toBeUndefined();
  });

  it("keeps state and publication when speech fails", async () => {
    const harness = createHarness({
      tts: {
        speech: async () => {
          throw new Error("tts is unavailable");
        },
      },
    });
    await harness.agent.tickProgramOperations(planAt);
    const programId = harness.storeState.current.programs[0]?.id;
    if (programId === undefined) throw new Error("plan was not created");
    await harness.agent.approveProgramOperation(programId, "plan");
    await harness.agent.tickProgramOperations(announceAt);
    await harness.agent.approveProgramOperation(programId, "announcement");

    await harness.agent.tickProgramOperations(startAt);

    expect(harness.storeState.current.programs[0]?.phase).toBe("running");
    expect(
      harness.agent.getProgramOperationsSnapshot(startAt).announcement?.phase,
    ).toBe("running");
  });

  it("does not replay a schedule after a restart with the same store", async () => {
    const harness = createHarness();
    await harness.agent.tickProgramOperations(planAt);

    const restarted = new MakaMujo(stubTalkModel, stubTts, {
      programOperationsPolicy: {
        rules: [rule],
        now: () => planAt,
        store: {
          load: () => harness.storeState.current,
          save: (next) => {
            harness.storeState.current = next;
          },
        },
      },
    });

    await restarted.tickProgramOperations(planAt);
    expect(restarted.getProgramOperationsSnapshot().programs).toHaveLength(1);
  });

  it("hides an announcement after its TTL and allows a human to cancel", async () => {
    const harness = createHarness();
    await harness.agent.tickProgramOperations(planAt);
    const programId = harness.storeState.current.programs[0]?.id;
    if (programId === undefined) throw new Error("plan was not created");

    expect(
      await harness.agent.cancelProgramOperation(programId, "やめた"),
    ).toBe(true);
    expect(
      harness.agent.getProgramOperationsSnapshot().programs[0]?.phase,
    ).toBe("cancelled");
    expect(await harness.agent.approveProgramOperation(programId, "plan")).toBe(
      false,
    );

    const visibleHarness = createHarness();
    await visibleHarness.agent.tickProgramOperations(planAt);
    const visibleId = visibleHarness.storeState.current.programs[0]?.id;
    if (visibleId === undefined) throw new Error("plan was not created");
    await visibleHarness.agent.approveProgramOperation(visibleId, "plan");
    await visibleHarness.agent.tickProgramOperations(announceAt);
    await visibleHarness.agent.approveProgramOperation(
      visibleId,
      "announcement",
    );
    await visibleHarness.agent.tickProgramOperations(startAt);

    expect(
      visibleHarness.agent.getProgramOperationsSnapshot(startAt).announcement,
    ).toBeDefined();
    expect(
      visibleHarness.agent.getProgramOperationsSnapshot(
        startAt + PROGRAM_ANNOUNCEMENT_TTL_MS,
      ).announcement,
    ).toBeUndefined();
  });
});
