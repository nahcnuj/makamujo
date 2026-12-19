import { describe, expect, it } from "bun:test";
import type { StreamBaseline } from "../application/streamBaselineStore";
import type { WatchPageProgram } from "../domain/broadcasting/watchPageProgram";
import { MakaMujo, type TalkModel, type TTS } from ".";

const stubTalkModel: TalkModel = {
  generate: () => "",
  learn: () => {},
  unlearn: () => {},
  toJSON: () => "{}",
};

const stubTts: TTS = { speech: async () => {} };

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

const createAgent = () => {
  const baselines: StreamBaseline[] = [];
  const agent = new MakaMujo(stubTalkModel, stubTts, {
    onBaselineChange: (baseline) => baselines.push(baseline),
  });
  return { agent, baselines };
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

const asComment = (data: Record<string, unknown>) =>
  ({ data }) as unknown as Parameters<MakaMujo["listen"]>[0][number];

describe("MakaMujo.applyProgramInfo", () => {
  it("opens the current program from the page info", () => {
    const { agent, baselines } = createAgent();

    agent.applyProgramInfo(program());

    expect(agent.streamState?.type).toBe("live");
    expect(agent.streamState?.meta?.title).toBe("タイトル");
    expect(agent.streamState?.meta?.url).toBe(
      "https://live.nicovideo.jp/watch/lv1",
    );
    expect(agent.streamState?.meta?.start).toBe(1_700_000_000);
    expect(baselines).toHaveLength(1);
  });

  it("keeps the numeric statistics reported by POST /api/meta", () => {
    const { agent } = createAgent();
    agent.onAir(stream());

    agent.applyProgramInfo(program({ title: "新しいタイトル" }));

    expect(agent.streamState?.meta?.title).toBe("新しいタイトル");
    expect(agent.streamState?.meta?.total).toEqual({
      listeners: 10,
      gift: 5,
      ad: 7,
      comments: 0,
    });
  });

  it("carries the latest comment number into the total without losing the other metrics", () => {
    const { agent } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({ comment: "hi", no: 9, anonymity: false, hasGift: false }),
    ]);

    agent.applyProgramInfo(program());

    expect(agent.streamState?.meta?.total).toEqual({
      listeners: 10,
      gift: 5,
      ad: 7,
      comments: 9,
    });
  });

  it("treats the same program URL with a different query as the same program", () => {
    const { agent, baselines } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({ comment: "hi", no: 4, anonymity: false, hasGift: false }),
    ]);
    const baselineCalls = baselines.length;

    agent.applyProgramInfo(
      program({ url: "https://live.nicovideo.jp/watch/lv1?ref=push" }),
    );

    expect(baselines).toHaveLength(baselineCalls);
    expect(agent.previousStreamCommentCount).toBe(0);
    expect(agent.streamState?.meta?.total?.comments).toBe(4);
  });

  it("starts a new program scope when the URL changes", () => {
    const { agent, baselines } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({ comment: "hi", no: 15, anonymity: false, hasGift: false }),
    ]);
    const baselineCalls = baselines.length;

    agent.applyProgramInfo(
      program({
        programId: "lv2",
        url: "https://live.nicovideo.jp/watch/lv2",
      }),
    );

    expect(agent.previousStreamCommentCount).toBe(15);
    expect(baselines.length).toBe(baselineCalls + 1);
    expect(agent.streamState?.meta?.url).toBe(
      "https://live.nicovideo.jp/watch/lv2",
    );
  });

  it("drops the previous program's support announcements when the URL changes", () => {
    const { agent } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({
        comment: "gift",
        no: 10,
        anonymity: false,
        hasGift: true,
        origin: { message: { gift: { advertiserName: "花子" } } },
      }),
    ]);
    expect(agent.supportAnnouncements.length).toBe(1);

    agent.applyProgramInfo(
      program({
        programId: "lv2",
        url: "https://live.nicovideo.jp/watch/lv2",
      }),
    );

    expect(agent.supportAnnouncements).toEqual([]);
  });

  it("closes the current program on an offline program", () => {
    const { agent, baselines } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({ comment: "hi", no: 42, anonymity: false, hasGift: false }),
    ]);
    const baselineCalls = baselines.length;

    agent.applyProgramInfo(program({ isLive: false, status: "ENDED" }));

    expect(agent.previousStreamCommentCount).toBe(42);
    expect(agent.streamState).toBeUndefined();
    expect(baselines.length).toBe(baselineCalls + 1);
  });

  it("keeps the current program when the page status is unreadable", () => {
    const { agent, baselines } = createAgent();
    agent.onAir(stream());
    agent.listen([
      asComment({ comment: "hi", no: 7, anonymity: false, hasGift: false }),
    ]);
    const baselineCalls = baselines.length;

    agent.applyProgramInfo(
      program({ isLive: undefined, status: "", title: "読めないタイトル" }),
    );

    expect(agent.streamState?.type).toBe("live");
    expect(agent.streamState?.meta?.total?.comments).toBe(7);
    expect(baselines.length).toBe(baselineCalls);
  });

  it("closes the current program when the page is unknown", () => {
    const { agent } = createAgent();
    agent.onAir(stream());

    agent.applyProgramInfo(undefined);

    expect(agent.streamState).toBeUndefined();
  });

  it("does nothing when there is no program to close", () => {
    const { agent, baselines } = createAgent();

    agent.applyProgramInfo(undefined);

    expect(agent.streamState).toBeUndefined();
    expect(baselines).toEqual([]);
  });

  it("keeps the fields the page did not provide", () => {
    const { agent } = createAgent();
    agent.onAir(stream());

    agent.applyProgramInfo(program({ title: "", startTime: undefined }));

    expect(agent.streamState?.meta?.title).toBe("わんコメのタイトル");
    expect(agent.streamState?.meta?.start).toBe(1);
  });
});
