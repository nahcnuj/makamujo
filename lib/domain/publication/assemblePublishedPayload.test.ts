import { describe, expect, it } from "bun:test";
import {
  assemblePublishedPayload,
  attachReplyTargetToPublished,
  extractMetaPostBody,
  mergePublishedProgramInfo,
  mergeWatchPageProgramInfo,
  watchPageProgramToPublished,
} from "./assemblePublishedPayload";

const streamer = {
  canSpeak: true,
  currentGame: { name: "VigilantFiesta" },
  currentNGramSize: 2,
  currentNGramSizeRaw: 2.1,
  commentCount: 99,
};

describe("assemblePublishedPayload", () => {
  it("uses agent stream when lastPublished is null", () => {
    const payload = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: {
        type: "live",
        meta: {
          title: "t",
          url: "u",
          start: 1,
          total: { listeners: 3, gift: 0, ad: 0, comments: 5 },
        },
      },
      streamer,
      speechState: { speech: "hi", silent: false },
      history: [{ id: "1", speech: "a" }],
    });

    expect(payload.niconama).toEqual({
      type: "live",
      meta: {
        title: "t",
        url: "u",
        start: 1,
        total: { listeners: 3, gift: 0, ad: 0, comments: 5 },
      },
    });
    expect(payload.canSpeak).toBe(true);
    expect(payload.nGram).toBe(2);
    expect(payload.speech).toEqual({ speech: "hi", silent: false });
    expect(payload.commentCount).toBe(99);
  });

  it("uses live streamer nGram over stale nGram carried in lastPublished", () => {
    // Reproduces: 198 comments should yield 2-gram (floor(2*log10(198)-2)=2),
    // but a previously published payload can pin nGram to 1.
    const payload = assemblePublishedPayload({
      lastPublished: {
        type: "niconama",
        data: {
          isLive: true,
          title: "t",
          startTime: 1,
          total: 198,
          points: { gift: 0, ad: 0 },
          url: "https://example.test",
        },
        nGram: 1,
        nGramRaw: -0.0,
      },
      agentStreamState: null,
      streamer: {
        ...streamer,
        currentNGramSize: 2,
        currentNGramSizeRaw: 2.593330380523062,
        commentCount: 198,
      },
      speechState: {},
      history: [],
    });

    expect(payload.nGram).toBe(2);
    expect(payload.nGramRaw).toBeCloseTo(2.593330380523062);
    // commentCount is unaffected by the n-gram source change.
    expect(payload.commentCount).toBe(198);
  });

  it("does not merge agent niconama when lastPublished is set; replyTarget falls back to agent", () => {
    const lastPublished = {
      type: "niconama",
      data: {
        title: "published-title",
        isLive: true,
        startTime: 10,
        total: 1,
        points: { gift: 0, ad: 0 },
        url: "https://published.example",
      },
    };
    const agentStreamState = {
      type: "live",
      meta: { title: "agent-only", url: "https://agent.example", start: 99 },
      replyTargetComment: { text: "返信", pickedTopic: "返" },
    };

    const payload = assemblePublishedPayload({
      lastPublished,
      agentStreamState,
      streamer,
      speechState: { speech: "", silent: false },
      history: [],
    });

    expect(
      (payload.niconama as { meta?: { title?: string } }).meta?.title,
    ).toBe("published-title");
    expect(
      (payload.niconama as { meta?: { title?: string } }).meta?.title,
    ).not.toBe("agent-only");
    expect(payload.replyTargetComment).toEqual({
      text: "返信",
      pickedTopic: "返",
    });
  });

  it("prefers base replyTarget over agent when both exist", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        niconama: { type: "live" },
        replyTargetComment: { text: "from-base", pickedTopic: "b" },
      },
      agentStreamState: {
        niconama: { type: "live" },
        replyTargetComment: { text: "from-agent", pickedTopic: "a" },
      },
      streamer,
      speechState: {},
      history: [],
    });
    expect(payload.replyTargetComment).toEqual({
      text: "from-base",
      pickedTopic: "b",
    });
  });

  it("publishes recent support announcements from the streamer", () => {
    const supportAnnouncements = [
      {
        id: "support-2",
        kind: "gift" as const,
        kindLabel: "ギフト",
        supporterLabel: "匿名",
        anonymous: true,
        speech: "ギフトありがとうございます！",
        at: 2,
      },
    ];
    const payload = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: null,
      streamer: { ...streamer, supportAnnouncements },
      speechState: {},
      history: [],
    });

    expect(payload.supportAnnouncements).toEqual(supportAnnouncements);
    expect(payload.supportAnnouncements).not.toBe(supportAnnouncements);
  });

  it("publishes an active program announcement only when the host provides one", () => {
    const programOperation = {
      id: "program-1-running-1000",
      programId: "program-1",
      title: "年末流行語大賞",
      phase: "running" as const,
      headline: "「年末流行語大賞」開催中！",
      speech: "ただいまから「年末流行語大賞」を始めます。",
      at: 1_000,
    };
    const payload = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: null,
      streamer: { ...streamer, programOperation },
      speechState: {},
      history: [],
    });
    expect(payload.programOperation).toEqual(programOperation);

    const withoutAnnouncement = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: null,
      streamer,
      speechState: {},
      history: [],
    });
    expect(withoutAnnouncement.programOperation).toBeUndefined();
  });

  it("defaults support announcements to an empty list", () => {
    const payload = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: null,
      streamer,
      speechState: {},
      history: [],
    });

    expect(payload.supportAnnouncements).toEqual([]);
  });

  it("slices speechHistory to SSE size", () => {
    const history = Array.from({ length: 30 }, (_, i) => ({ id: String(i) }));
    const payload = assemblePublishedPayload({
      lastPublished: null,
      agentStreamState: null,
      streamer,
      speechState: {},
      history,
      historySseSize: 20,
    });
    expect(payload.speechHistory).toHaveLength(20);
  });

  it("lets watch-page statistics win over POST /api/meta niconama", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        type: "niconama",
        data: {
          isLive: true,
          title: "from-wancomme",
          startTime: 1,
          total: 1,
          points: { gift: 0, ad: 0 },
          url: "https://onecomme.example",
        },
      },
      agentStreamState: null,
      displayedStatistics: {
        viewers: 42,
        comments: 99,
        nicoadPoints: 2,
        giftPoints: 3,
      },
      streamer,
      speechState: {},
      history: [],
    });

    // ページから取らない項目（タイトル / URL / 開始時刻 / 放送状態）は
    // 従来どおり POST /api/meta の値が残る。
    expect(payload.niconama).toEqual({
      type: "live",
      meta: {
        title: "from-wancomme",
        url: "https://onecomme.example",
        start: 1,
        total: { listeners: 42, gift: 3, ad: 2 },
      },
    });
    expect(payload.commentCount).toBe(99);
  });

  it("keeps PUT metrics when the watch page has no value", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        type: "niconama",
        data: {
          isLive: true,
          title: "from-wancomme",
          startTime: 1,
          total: 1,
          points: { gift: 7, ad: 8 },
          url: "https://onecomme.example",
        },
        commentCount: 15,
      },
      agentStreamState: null,
      displayedStatistics: {
        viewers: 42,
        comments: undefined,
        nicoadPoints: undefined,
        giftPoints: undefined,
      },
      streamer,
      speechState: {},
      history: [],
    });

    expect(payload.niconama).toEqual({
      type: "live",
      meta: {
        title: "from-wancomme",
        url: "https://onecomme.example",
        start: 1,
        total: { listeners: 42, gift: 7, ad: 8 },
      },
    });
    expect(payload.commentCount).toBe(15);
  });

  it("omits a metric nobody has ever supplied", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        type: "niconama",
        data: {
          isLive: true,
          title: "from-wancomme",
          startTime: 1,
          total: 1,
          url: "https://onecomme.example",
        },
      },
      agentStreamState: null,
      displayedStatistics: {
        viewers: undefined,
        comments: undefined,
        nicoadPoints: undefined,
        giftPoints: undefined,
      },
      streamer: { ...streamer, commentCount: undefined },
      speechState: {},
      history: [],
    });

    expect(payload.niconama).toEqual({
      type: "live",
      meta: {
        title: "from-wancomme",
        url: "https://onecomme.example",
        start: 1,
        total: { listeners: 1 },
      },
    });
    expect(payload.commentCount).toBeUndefined();
  });

  it("keeps self-collected metrics when the PUT omits them and the page is blank", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        replyTargetComment: { text: "only-reply", pickedTopic: "t" },
      },
      agentStreamState: null,
      displayedStatistics: {
        viewers: undefined,
        comments: undefined,
        nicoadPoints: undefined,
        giftPoints: undefined,
      },
      retainedStatistics: {
        viewers: 42,
        comments: 9,
        nicoadPoints: 2,
        giftPoints: 3,
      },
      streamer,
      speechState: {},
      history: [],
    });

    expect(payload.niconama).toEqual({
      meta: {
        total: { listeners: 42, gift: 3, ad: 2 },
      },
    });
    expect(payload.commentCount).toBe(9);
  });

  it("falls back to POST /api/meta when no watch-page statistics arrived", () => {
    const payload = assemblePublishedPayload({
      lastPublished: {
        type: "niconama",
        data: {
          isLive: true,
          title: "from-wancomme",
          startTime: 1,
          total: 1,
          points: { gift: 0, ad: 0 },
          url: "https://onecomme.example",
        },
      },
      agentStreamState: null,
      displayedStatistics: undefined,
      streamer,
      speechState: {},
      history: [],
    });

    expect(payload.niconama).toEqual({
      type: "live",
      meta: {
        title: "from-wancomme",
        url: "https://onecomme.example",
        start: 1,
        total: { listeners: 1, gift: 0, ad: 0 },
      },
    });
    expect(payload.commentCount).toBe(99);
  });
});

describe("extractMetaPostBody", () => {
  it("unwraps data when type is absent", () => {
    const { published, replyTargetComment } = extractMetaPostBody({
      data: {
        niconama: { type: "live" },
        replyTargetComment: { text: "x", pickedTopic: "y" },
      },
    });
    expect(published).toEqual({
      niconama: { type: "live" },
      replyTargetComment: { text: "x", pickedTopic: "y" },
    });
    expect(replyTargetComment).toEqual({ text: "x", pickedTopic: "y" });
  });

  it("reads replyTarget from top-level body", () => {
    const { replyTargetComment } = extractMetaPostBody({
      type: "niconama",
      data: {},
      replyTargetComment: { text: "top", pickedTopic: "t" },
    });
    expect(replyTargetComment).toEqual({ text: "top", pickedTopic: "t" });
  });
});

describe("attachReplyTargetToPublished", () => {
  it("attaches onto object published", () => {
    expect(
      attachReplyTargetToPublished(
        { niconama: {} },
        { text: "a", pickedTopic: "b" },
      ),
    ).toEqual({
      niconama: {},
      replyTargetComment: { text: "a", pickedTopic: "b" },
    });
  });
});

describe("mergePublishedProgramInfo", () => {
  const previous = {
    niconama: {
      type: "live",
      meta: {
        title: "kept",
        url: "https://example/lv1",
        start: 1,
        total: { listeners: 3, gift: 9, ad: 8 },
      },
    },
  };

  it("keeps program info when the update does not include niconama", () => {
    expect(
      mergePublishedProgramInfo(previous, {
        replyTargetComment: { text: "reply", pickedTopic: "t" },
      }),
    ).toEqual({
      replyTargetComment: { text: "reply", pickedTopic: "t" },
      niconama: previous.niconama,
    });
  });

  it("updates only the metrics the update actually includes", () => {
    expect(
      mergePublishedProgramInfo(previous, {
        niconama: {
          type: "live",
          meta: {
            title: "updated",
            total: { listeners: 12 },
          },
        },
      }),
    ).toEqual({
      niconama: {
        type: "live",
        meta: {
          title: "updated",
          url: "https://example/lv1",
          start: 1,
          total: { listeners: 12, gift: 9, ad: 8 },
        },
      },
    });
  });
});

describe("watchPageProgramToPublished", () => {
  const program = {
    programId: "lv123",
    title: "タイトル",
    url: "https://live.nicovideo.jp/watch/lv123",
    startTime: 1_700_000_000,
    isLive: true,
    status: "ON_AIR",
    providerId: "14171889",
  };

  it("turns the program info into a niconama live update", () => {
    expect(watchPageProgramToPublished(program)).toEqual({
      niconama: {
        type: "live",
        meta: {
          title: "タイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1_700_000_000,
        },
      },
    });
  });

  it("leaves out fields the page did not provide", () => {
    expect(
      watchPageProgramToPublished({
        programId: "lv123",
        title: "",
        url: "",
        isLive: true,
        status: "ON_AIR",
      }),
    ).toEqual({ niconama: { type: "live" } });
  });

  it("marks an offline program without carrying stale metadata", () => {
    expect(
      watchPageProgramToPublished({
        ...program,
        isLive: false,
        status: "ENDED",
      }),
    ).toEqual({ niconama: { type: "offline" } });
  });

  it("keeps the numeric statistics when merged into a published payload", () => {
    const previous = {
      niconama: {
        type: "live",
        meta: {
          title: "古いタイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1,
          total: { listeners: 3, gift: 9, ad: 8 },
        },
      },
    };

    expect(
      mergePublishedProgramInfo(previous, watchPageProgramToPublished(program)),
    ).toEqual({
      niconama: {
        type: "live",
        meta: {
          title: "タイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1_700_000_000,
          total: { listeners: 3, gift: 9, ad: 8 },
        },
      },
    });
  });

  it("does not publish a liveness when the status is unknown", () => {
    expect(
      watchPageProgramToPublished({
        ...program,
        isLive: undefined,
        status: "",
      }),
    ).toEqual({
      niconama: {
        meta: {
          title: "タイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1_700_000_000,
        },
      },
    });
  });
});

describe("mergeWatchPageProgramInfo", () => {
  const previous = {
    niconama: {
      type: "live",
      meta: {
        title: "わんコメのタイトル",
        url: "https://live.nicovideo.jp/watch/lv123",
        start: 1,
        total: { listeners: 3, gift: 9, ad: 8 },
      },
    },
  };
  const program = {
    programId: "lv123",
    title: "ページのタイトル",
    url: "https://live.nicovideo.jp/watch/lv123",
    startTime: 1_700_000_000,
    isLive: true,
    status: "ON_AIR",
    providerId: "14171889",
  };

  it("fills only the fields the existing payload is missing", () => {
    expect(mergeWatchPageProgramInfo(previous, program)).toEqual(previous);
  });

  it("fills a missing title, url and start from the page", () => {
    const missing = {
      niconama: { type: "live", meta: { total: { listeners: 3 } } },
    };
    expect(mergeWatchPageProgramInfo(missing, program)).toEqual({
      niconama: {
        type: "live",
        meta: {
          title: "ページのタイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1_700_000_000,
          total: { listeners: 3 },
        },
      },
    });
  });

  it("does not mark the program offline when the status is unknown", () => {
    expect(
      mergeWatchPageProgramInfo(previous, {
        ...program,
        isLive: undefined,
        status: "",
      }),
    ).toEqual(previous);
  });

  it("marks the program offline only on an explicit offline status", () => {
    const merged = mergeWatchPageProgramInfo(previous, {
      ...program,
      isLive: false,
      status: "ENDED",
    }) as { niconama: { type: string; meta: Record<string, unknown> } };
    expect(merged.niconama.type).toBe("offline");
    // 数値統計は落とさない。
    expect(merged.niconama.meta.total).toEqual({
      listeners: 3,
      gift: 9,
      ad: 8,
    });
    // 古い番組の同定情報は残さない。
    expect(merged.niconama.meta.title).toBeUndefined();
    expect(merged.niconama.meta.url).toBeUndefined();
    expect(merged.niconama.meta.start).toBeUndefined();
  });

  it("takes the page's program fields when the program URL changed", () => {
    const merged = mergeWatchPageProgramInfo(previous, {
      ...program,
      programId: "lv999",
      url: "https://live.nicovideo.jp/watch/lv999",
      title: "次枠",
    }) as { niconama: { meta: Record<string, unknown> } };
    expect(merged.niconama.meta.title).toBe("次枠");
    expect(merged.niconama.meta.url).toBe(
      "https://live.nicovideo.jp/watch/lv999",
    );
  });

  it("keeps the previous payload when there is no program info", () => {
    expect(mergeWatchPageProgramInfo(previous, undefined)).toEqual(previous);
  });

  it("does not invent a lastPublished when the status is unknown", () => {
    expect(
      mergeWatchPageProgramInfo(undefined, {
        ...program,
        isLive: undefined,
        status: "",
      }),
    ).toBeUndefined();
    expect(mergeWatchPageProgramInfo(undefined, program)).toEqual({
      niconama: {
        type: "live",
        meta: {
          title: "ページのタイトル",
          url: "https://live.nicovideo.jp/watch/lv123",
          start: 1_700_000_000,
        },
      },
    });
  });
});
