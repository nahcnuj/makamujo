import { describe, expect, it } from "bun:test";
import type { StreamBaseline } from "../application/streamBaselineStore";
import type { WatchPageProgram } from "../domain/broadcasting/watchPageProgram";
import { AgentSession } from "./AgentSession";
import { SpeechQueue } from "./SpeechQueue";
import { StreamApplicationService } from "./StreamApplicationService";

const program = (
  overrides: Partial<WatchPageProgram> = {},
): WatchPageProgram => ({
  programId: "lv1",
  title: "タイトル",
  url: "https://live.nicovideo.jp/watch/lv1",
  startTime: 1_700_000_000,
  isLive: true,
  status: "ON_AIR",
  providerId: "14171889",
  ...overrides,
});

const createService = () => {
  const session = AgentSession.empty();
  const speech = { speech: async () => {} };
  const speechQueue = new SpeechQueue({ speech: async () => {} });
  const baselines: StreamBaseline[] = [];
  const service = new StreamApplicationService(session, speech, speechQueue, {
    silenceThresholdMs: 60_000,
    onBaselineChange: (baseline) => baselines.push(baseline),
  });
  return { session, service, baselines };
};

const stream = (overrides: Record<string, unknown> = {}) => ({
  type: "niconama",
  data: {
    isLive: true,
    title: "わんコメのタイトル",
    startTime: 1,
    url: "https://live.nicovideo.jp/watch/lv1",
    total: 10,
    points: { gift: 5, ad: 7 },
    ...overrides,
  },
});

describe("StreamApplicationService.applyProgramInfo", () => {
  it("opens the current program from the page info", () => {
    const { session, service, baselines } = createService();

    service.applyProgramInfo(program());

    expect(session.currentProgramUrl).toBe(
      "https://live.nicovideo.jp/watch/lv1",
    );
    expect(session.streamState?.type).toBe("live");
    expect(session.streamState?.meta?.title).toBe("タイトル");
    expect(session.streamState?.meta?.url).toBe(
      "https://live.nicovideo.jp/watch/lv1",
    );
    expect(session.streamState?.meta?.start).toBe(1_700_000_000);
    expect(baselines).toHaveLength(1);
  });

  it("keeps the numeric statistics reported by POST /api/meta", () => {
    const { session, service } = createService();
    service.onAir(stream());

    service.applyProgramInfo(program({ title: "新しいタイトル" }));

    expect(session.streamState?.meta?.title).toBe("新しいタイトル");
    expect(session.streamState?.meta?.total).toEqual({
      listeners: 10,
      gift: 5,
      ad: 7,
      comments: 0,
    });
  });

  it("carries the latest comment number into the total without losing the other metrics", () => {
    const { session, service } = createService();
    service.onAir(stream());
    session.currentProgramLatestCommentNo = 9;

    service.applyProgramInfo(program());

    expect(session.streamState?.meta?.total).toEqual({
      listeners: 10,
      gift: 5,
      ad: 7,
      comments: 9,
    });
  });

  it("treats the same program URL with a different query as the same program", () => {
    const { session, service, baselines } = createService();
    service.onAir(stream());
    session.currentProgramLatestCommentNo = 4;
    const baselineCalls = baselines.length;

    service.applyProgramInfo(
      program({ url: "https://live.nicovideo.jp/watch/lv1?ref=push" }),
    );

    expect(baselines).toHaveLength(baselineCalls);
    expect(session.currentProgramLatestCommentNo).toBe(4);
    expect(session.previousStreamCommentCount).toBe(0);
  });

  it("starts a new program scope when the URL changes", () => {
    const { session, service, baselines } = createService();
    service.onAir(stream());
    session.currentProgramLatestCommentNo = 15;
    const baselineCalls = baselines.length;

    service.applyProgramInfo(
      program({
        programId: "lv2",
        url: "https://live.nicovideo.jp/watch/lv2",
      }),
    );

    expect(session.previousStreamCommentCount).toBe(15);
    expect(session.currentProgramLatestCommentNo).toBe(0);
    expect(session.currentProgramUrl).toBe(
      "https://live.nicovideo.jp/watch/lv2",
    );
    expect(baselines.length).toBe(baselineCalls + 1);
    expect(session.streamState?.meta?.url).toBe(
      "https://live.nicovideo.jp/watch/lv2",
    );
  });

  it("drops the previous program's support announcements when the URL changes", () => {
    const { session, service } = createService();
    service.onAir(stream());
    session.recordSupportAnnouncement({
      kind: "gift",
      name: "花子",
      anonymous: false,
    });

    service.applyProgramInfo(
      program({
        programId: "lv2",
        url: "https://live.nicovideo.jp/watch/lv2",
      }),
    );

    expect(session.supportAnnouncements).toEqual([]);
  });

  it("closes the current program on an offline program", () => {
    const { session, service, baselines } = createService();
    service.onAir(stream());
    session.currentProgramLatestCommentNo = 42;
    const baselineCalls = baselines.length;

    service.applyProgramInfo(program({ isLive: false, status: "ENDED" }));

    expect(session.previousStreamCommentCount).toBe(42);
    expect(session.currentProgramLatestCommentNo).toBe(0);
    expect(session.currentProgramUrl).toBeUndefined();
    expect(session.streamState).toBeUndefined();
    expect(session.lastListenerCount).toBeUndefined();
    expect(baselines.length).toBe(baselineCalls + 1);
  });

  it("keeps the current program when the page status is unreadable", () => {
    const { session, service, baselines } = createService();
    service.onAir(stream());
    session.currentProgramLatestCommentNo = 7;
    const baselineCalls = baselines.length;

    service.applyProgramInfo(
      program({ isLive: undefined, status: "", title: "読めないタイトル" }),
    );

    expect(session.currentProgramUrl).toBe(
      "https://live.nicovideo.jp/watch/lv1",
    );
    expect(session.currentProgramLatestCommentNo).toBe(7);
    expect(session.streamState?.type).toBe("live");
    expect(baselines.length).toBe(baselineCalls);
  });

  it("closes the current program when the page is unknown", () => {
    const { session, service } = createService();
    service.onAir(stream());

    service.applyProgramInfo(undefined);

    expect(session.currentProgramUrl).toBeUndefined();
    expect(session.streamState).toBeUndefined();
  });

  it("does nothing when there is no program to close", () => {
    const { session, service, baselines } = createService();

    service.applyProgramInfo(undefined);

    expect(session.streamState).toBeUndefined();
    expect(baselines).toEqual([]);
  });

  it("keeps the fields the page did not provide", () => {
    const { session, service } = createService();
    service.onAir(stream());

    service.applyProgramInfo(program({ title: "", startTime: undefined }));

    expect(session.streamState?.meta?.title).toBe("わんコメのタイトル");
    expect(session.streamState?.meta?.start).toBe(1);
  });
});
