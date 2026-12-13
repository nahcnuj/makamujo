import { describe, expect, it } from "bun:test";
import type { WatchPageProgram } from "../broadcasting/watchPageProgram";
import {
  advanceCommentCursor,
  COMMENT_CURSOR_RECENT_ID_LIMIT,
  type CommentCursor,
  classifyWatchPageComment,
  EMPTY_COMMENT_CURSOR,
  extractGiftAdvertiserName,
  extractGiftItemName,
  isAnonymousCommentUserId,
  isKnownWatchPageCommentType,
  parseCommentCursor,
  type RawWatchPageComment,
  toWatchPageAgentComments,
  toWatchPageCommentData,
} from "./watchPageComments";

const program: WatchPageProgram = {
  programId: "lv123",
  title: "タイトル",
  url: "https://live.nicovideo.jp/watch/lv123",
  startTime: 1_700_000_000,
  isLive: true,
  status: "ON_AIR",
  providerId: "14171889",
};

const comment = (
  overrides: Partial<RawWatchPageComment> = {},
): RawWatchPageComment => ({
  id: "c1",
  text: "こんにちは",
  no: 1,
  name: "",
  userId: "",
  type: "normal",
  ...overrides,
});

describe("classifyWatchPageComment", () => {
  it("classifies system messages by exact text only when the row type is unknown", () => {
    expect(
      classifyWatchPageComment(
        comment({
          type: "unknownType",
          text: "「生放送クルーズさん」が引用を開始しました",
        }),
      ),
    ).toBe("cruise");
    expect(
      classifyWatchPageComment(
        comment({ type: "unknownType", text: "配信終了1分前です" }),
      ),
    ).toBe("streamEnd");
  });

  it("prefers the row type over body text when the type is decisive", () => {
    expect(
      classifyWatchPageComment(
        comment({ text: "配信終了1分前です", type: "nicoad" }),
      ),
    ).toBe("nicoad");
    expect(
      classifyWatchPageComment(
        comment({
          text: "「生放送クルーズさん」が引用を開始しました",
          type: "nicoad",
        }),
      ),
    ).toBe("nicoad");
  });

  it("does not misclassify a normal comment that merely mentions system text", () => {
    expect(classifyWatchPageComment(comment({ text: "終了1分前だね" }))).toBe(
      "chat",
    );
    expect(
      classifyWatchPageComment(
        comment({ text: "生放送クルーズの引用を開始しますって言ってた" }),
      ),
    ).toBe("chat");
    expect(
      classifyWatchPageComment(comment({ text: "配信終了1分前ですか？" })),
    ).toBe("chat");
  });

  it("classifies advertisements and gifts by type", () => {
    expect(classifyWatchPageComment(comment({ type: "nicoad" }))).toBe(
      "nicoad",
    );
    expect(classifyWatchPageComment(comment({ type: "gift" }))).toBe("gift");
  });

  it("classifies operator comments", () => {
    expect(classifyWatchPageComment(comment({ type: "operator" }))).toBe(
      "operator",
    );
    expect(classifyWatchPageComment(comment({ type: "operatorComment" }))).toBe(
      "operator",
    );
  });

  it("classifies normal chat rows", () => {
    for (const type of ["normal", "transparent", "chat", ""]) {
      expect(classifyWatchPageComment(comment({ type }))).toBe("chat");
    }
  });

  it("keeps unknown system rows instead of dropping them", () => {
    expect(
      classifyWatchPageComment(comment({ type: "simpleNotification" })),
    ).toBe("system");
    expect(classifyWatchPageComment(comment({ type: "emotion" }))).toBe(
      "system",
    );
  });

  it("treats an unknown row type as a normal comment and reports it", () => {
    expect(classifyWatchPageComment(comment({ type: "brandNew" }))).toBe(
      "chat",
    );
    expect(isKnownWatchPageCommentType("brandNew")).toBe(false);
    expect(isKnownWatchPageCommentType("gift")).toBe(true);
  });
});

describe("extractGiftAdvertiserName", () => {
  it("reads the giver from the gift message", () => {
    expect(
      extractGiftAdvertiserName(
        "花子さんがギフト「ハート（100pt）」を贈りました",
      ),
    ).toBe("花子");
  });

  it("reads the giver from a single-quoted gift message", () => {
    expect(
      extractGiftAdvertiserName(
        "【ギフト貢献1位】RUGGERさんがギフト『お祭り提灯ガチャ子（10pt）』を贈りました",
      ),
    ).toBe("RUGGER");
  });

  it("ignores the contribution rank prefix", () => {
    expect(
      extractGiftAdvertiserName(
        "【ギフト貢献1位】花子さんがギフト「ハート（100pt）」を贈りました",
      ),
    ).toBe("花子");
  });

  it("returns undefined for a message it cannot parse", () => {
    expect(extractGiftAdvertiserName("ギフトありがとう")).toBeUndefined();
  });
});

describe("extractGiftItemName", () => {
  it("reads the item from a double-quoted gift message", () => {
    expect(
      extractGiftItemName("花子さんがギフト「ハート（100pt）」を贈りました"),
    ).toBe("ハート（100pt）");
  });

  it("reads the item from a single-quoted gift message", () => {
    expect(
      extractGiftItemName(
        "【ギフト貢献1位】RUGGERさんがギフト『お祭り提灯ガチャ子（10pt）』を贈りました",
      ),
    ).toBe("お祭り提灯ガチャ子（10pt）");
  });

  it("returns undefined for a message without a quoted item", () => {
    expect(extractGiftItemName("花子さんがギフトを贈りました")).toBeUndefined();
  });
});

describe("isAnonymousCommentUserId", () => {
  it("treats an empty or hashed id as anonymous", () => {
    expect(isAnonymousCommentUserId(undefined)).toBe(true);
    expect(isAnonymousCommentUserId("")).toBe(true);
    expect(isAnonymousCommentUserId("a:deadbeef")).toBe(true);
  });

  it("keeps a real user id", () => {
    expect(isAnonymousCommentUserId("12345")).toBe(false);
  });
});

describe("toWatchPageCommentData", () => {
  it("keeps an anonymous chat without storing the hashed id", () => {
    expect(
      toWatchPageCommentData(
        comment({
          text: "  こんにちは  ",
          userId: "a:deadbeef",
          name: "名無し",
        }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "こんにちは",
        anonymity: true,
        hasGift: false,
        no: 1,
        name: "名無し",
      },
    });
  });

  it("keeps a logged-in commenter's name and id", () => {
    expect(
      toWatchPageCommentData(
        comment({ userId: "12345", name: "花子", no: 7 }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "こんにちは",
        anonymity: false,
        hasGift: false,
        no: 7,
        name: "花子",
        userId: "12345",
      },
    });
  });

  it("marks the broadcaster's own comment as the owner", () => {
    expect(
      toWatchPageCommentData(
        comment({ userId: "14171889", name: "馬可無序" }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "こんにちは",
        anonymity: false,
        hasGift: false,
        no: 1,
        name: "馬可無序",
        userId: "14171889",
        isOwner: true,
      },
    });
  });

  it("keeps operator rows as non-anonymous owner comments", () => {
    expect(
      toWatchPageCommentData(
        comment({ type: "operator", userId: "operator-id", name: "運営" }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "こんにちは",
        anonymity: false,
        hasGift: false,
        no: 1,
        name: "運営",
        userId: "operator-id",
        isOwner: true,
      },
    });
  });

  it("turns an advertisement into the existing system comment shape", () => {
    expect(
      toWatchPageCommentData(
        comment({
          type: "nicoad",
          text: "花子さんが広告しました",
          no: undefined,
          name: "花子",
          userId: "12345",
        }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "花子さんが広告しました",
        anonymity: false,
        hasGift: false,
        userId: "onecomme.system",
        no: undefined,
      },
    });
  });

  it("turns a gift into a system comment with the giver name", () => {
    expect(
      toWatchPageCommentData(
        comment({
          type: "gift",
          text: "【ギフト貢献3位】花子さんがギフト「ハート（100pt）」を贈りました",
          no: undefined,
        }),
        program,
      ),
    ).toEqual({
      data: {
        comment:
          "【ギフト貢献3位】花子さんがギフト「ハート（100pt）」を贈りました",
        anonymity: false,
        hasGift: true,
        userId: "onecomme.system",
        no: undefined,
        origin: {
          message: {
            gift: { advertiserName: "花子", giftName: "ハート（100pt）" },
          },
        },
      },
    });
  });

  it("marks a gift anonymous when the page flags it", () => {
    const result = toWatchPageCommentData(
      comment({
        type: "gift",
        text: "花子さんがギフト「ハート（100pt）」を贈りました",
        anonymity: true,
        no: undefined,
      }),
      program,
    );
    expect(result?.data.anonymity).toBe(true);
    expect(result?.data.origin).toBeUndefined();
  });

  it("marks a gift anonymous when only an a: hashed user id is exposed", () => {
    const result = toWatchPageCommentData(
      comment({
        type: "gift",
        text: "花子さんがギフト「ハート（100pt）」を贈りました",
        userId: "a:deadbeef",
        no: undefined,
      }),
      program,
    );
    expect(result?.data.anonymity).toBe(true);
    expect(result?.data.origin).toBeUndefined();
  });

  it("does not mark a gift anonymous when the page exposes a user id", () => {
    expect(
      toWatchPageCommentData(
        comment({
          type: "gift",
          text: "花子さんがギフト「ハート（100pt）」を贈りました",
          userId: "14171889",
          no: undefined,
        }),
        program,
      )?.data.anonymity,
    ).toBe(false);
  });

  it("names the cruise system comment when type is unknown", () => {
    expect(
      toWatchPageCommentData(
        comment({
          type: "someUnknownType",
          text: "「生放送クルーズさん」が引用を開始しました",
        }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "「生放送クルーズさん」が引用を開始しました",
        anonymity: false,
        hasGift: false,
        userId: "onecomme.system",
        no: 1,
        name: "生放送クルーズ",
      },
    });
  });

  it("keeps the stream-end message as a system comment when type is unknown", () => {
    expect(
      toWatchPageCommentData(
        comment({
          text: "配信終了1分前です",
          type: "someUnknownType",
          no: undefined,
        }),
        program,
      ),
    ).toEqual({
      data: {
        comment: "配信終了1分前です",
        anonymity: false,
        hasGift: false,
        userId: "onecomme.system",
        no: undefined,
      },
    });
  });

  it("does not turn a normal chat row into a system comment by body alone", () => {
    const result = toWatchPageCommentData(
      comment({ text: "配信終了1分前です", type: "normal" }),
      program,
    );
    expect(result?.data.userId).not.toBe("onecomme.system");
    expect(result?.data.anonymity).toBe(true);
  });

  it("drops a blank row and a non-positive comment number", () => {
    expect(
      toWatchPageCommentData(comment({ text: "   " }), program),
    ).toBeUndefined();
    expect(toWatchPageCommentData(comment({ no: 0 }), program)?.data.no).toBe(
      undefined,
    );
    expect(toWatchPageCommentData(comment({ no: -3 }), program)?.data.no).toBe(
      undefined,
    );
  });

  it("normalizes the comment text", () => {
    // A decomposed dakuten is combined into the precomposed character.
    expect(
      toWatchPageCommentData(comment({ text: "か\u3099" }), program)?.data
        .comment,
    ).toBe("が");
  });
});

describe("toWatchPageAgentComments", () => {
  it("keeps the page order and drops blank rows", () => {
    expect(
      toWatchPageAgentComments(
        [
          comment({ id: "a", text: "1つ目", no: 3 }),
          comment({ id: "b", text: "   ", no: 4 }),
          comment({ id: "c", text: "2つ目", no: 1 }),
        ],
        program,
      ).map((entry) => entry.data.comment),
    ).toEqual(["1つ目", "2つ目"]);
  });
});

const cursor = (overrides: Partial<CommentCursor> = {}): CommentCursor => ({
  programId: "lv123",
  latestCommentNo: 0,
  recentCommentIds: [],
  ...overrides,
});

describe("parseCommentCursor", () => {
  it("starts fresh for missing or non-object input", () => {
    expect(parseCommentCursor(undefined)).toEqual(EMPTY_COMMENT_CURSOR);
    expect(parseCommentCursor(null)).toEqual(EMPTY_COMMENT_CURSOR);
    expect(parseCommentCursor("broken")).toEqual(EMPTY_COMMENT_CURSOR);
  });

  it("clamps the latest number and drops an empty program id", () => {
    expect(
      parseCommentCursor({
        programId: "",
        latestCommentNo: -5,
        recentCommentIds: [],
      }),
    ).toEqual(EMPTY_COMMENT_CURSOR);
    expect(
      parseCommentCursor({
        programId: "lv1",
        latestCommentNo: 12.9,
        recentCommentIds: ["a"],
      }),
    ).toEqual({
      programId: "lv1",
      latestCommentNo: 12,
      recentCommentIds: ["a"],
    });
  });

  it("filters non-string ids and caps the recent set", () => {
    const ids = Array.from({ length: 10 }, (_, index) => `id-${index}`);
    const parsed = parseCommentCursor({
      programId: "lv1",
      latestCommentNo: 1,
      recentCommentIds: [...ids, 42, null],
    });
    expect(parsed.recentCommentIds).toEqual(ids);

    const many = Array.from(
      { length: COMMENT_CURSOR_RECENT_ID_LIMIT + 50 },
      (_, index) => `id-${index}`,
    );
    expect(
      parseCommentCursor({ recentCommentIds: many }).recentCommentIds,
    ).toHaveLength(COMMENT_CURSOR_RECENT_ID_LIMIT);
  });
});

describe("advanceCommentCursor", () => {
  it("ignores the backlog and records the current position without a persisted cursor", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [
        comment({ id: "c1", no: 1 }),
        comment({ id: "c2", no: 2 }),
        comment({ id: "ad", no: undefined, type: "nicoad" }),
      ],
      cursor: EMPTY_COMMENT_CURSOR,
      ignoreBacklog: false,
    });

    expect(result.selected).toEqual([]);
    expect(result.cursor).toEqual({
      programId: "lv123",
      latestCommentNo: 2,
      recentCommentIds: ["c1", "c2", "ad"],
    });
    expect(result.cursorChanged).toBe(true);
  });

  it("picks rows the page marked new on the first observation", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [
        comment({ id: "old", no: 1 }),
        comment({ id: "fresh", no: 2, isNew: true }),
      ],
      cursor: EMPTY_COMMENT_CURSOR,
      ignoreBacklog: false,
    });

    expect(result.selected.map((entry) => entry.id)).toEqual(["fresh"]);
  });

  it("keeps the first comments after the program changed", () => {
    const result = advanceCommentCursor({
      programId: "lv2",
      comments: [comment({ id: "c1", no: 1 }), comment({ id: "c2", no: 2 })],
      cursor: cursor({ programId: "lv1", latestCommentNo: 10 }),
      ignoreBacklog: false,
    });

    expect(result.selected.map((entry) => entry.id)).toEqual(["c1", "c2"]);
    expect(result.cursor.programId).toBe("lv2");
    expect(result.cursor.latestCommentNo).toBe(2);
    expect(result.cursor.recentCommentIds).toEqual(["c1", "c2"]);
  });

  it("does not carry the previous program's recent ids into the new one", () => {
    const result = advanceCommentCursor({
      programId: "lv2",
      comments: [comment({ id: "new", no: 1 })],
      cursor: cursor({
        programId: "lv1",
        latestCommentNo: 10,
        recentCommentIds: ["old-1", "old-2"],
      }),
      ignoreBacklog: false,
    });

    expect(result.cursor.recentCommentIds).toEqual(["new"]);
  });

  it("selects only comments after the cursor, keeping the page order", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [
        comment({ id: "c4", no: 4 }),
        comment({ id: "c3", no: 3 }),
        comment({ id: "c1", no: 1 }),
        comment({ id: "c5", no: 5 }),
      ],
      cursor: cursor({ latestCommentNo: 2 }),
      ignoreBacklog: false,
    });

    expect(result.selected.map((entry) => entry.id)).toEqual([
      "c4",
      "c3",
      "c5",
    ]);
    expect(result.cursor.latestCommentNo).toBe(5);
  });

  it("keeps a row the page marks new even when its number did not advance", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "c5", no: 5, isNew: true })],
      cursor: cursor({ latestCommentNo: 5 }),
      ignoreBacklog: false,
    });

    expect(result.selected.map((entry) => entry.id)).toEqual(["c5"]);
  });

  it("selects a system message without a number only once", () => {
    const first = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "sys", no: undefined, type: "gift" })],
      cursor: cursor(),
      ignoreBacklog: false,
    });
    expect(first.selected.map((entry) => entry.id)).toEqual(["sys"]);

    const second = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "sys", no: undefined, type: "gift" })],
      cursor: first.cursor,
      ignoreBacklog: false,
    });
    expect(second.selected).toEqual([]);
    expect(second.cursorChanged).toBe(false);
  });

  it("does not select a row without an id", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "", no: 9 })],
      cursor: cursor({ latestCommentNo: 1 }),
      ignoreBacklog: false,
    });

    expect(result.selected).toEqual([]);
    expect(result.cursor.latestCommentNo).toBe(9);
  });

  it("lets ignoreBacklog override a matching cursor", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "c1", no: 1 })],
      cursor: cursor({ latestCommentNo: 0 }),
      ignoreBacklog: true,
    });

    expect(result.selected).toEqual([]);
    expect(result.cursor.latestCommentNo).toBe(1);
  });

  it("keeps the cursor when nothing changed", () => {
    const previous = cursor({ latestCommentNo: 2, recentCommentIds: ["c1"] });
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "c1", no: 2 })],
      cursor: previous,
      ignoreBacklog: false,
    });

    expect(result.selected).toEqual([]);
    expect(result.cursor).toEqual(previous);
    expect(result.cursorChanged).toBe(false);
  });

  it("never moves the latest number backwards", () => {
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "c1", no: 3 })],
      cursor: cursor({ latestCommentNo: 10 }),
      ignoreBacklog: false,
    });

    expect(result.selected).toEqual([]);
    expect(result.cursor.latestCommentNo).toBe(10);
  });

  it("caps the recent id set while keeping the newest ids", () => {
    const oldIds = Array.from(
      { length: COMMENT_CURSOR_RECENT_ID_LIMIT },
      (_, index) => `old-${index}`,
    );
    const result = advanceCommentCursor({
      programId: "lv123",
      comments: [comment({ id: "new", no: undefined })],
      cursor: cursor({ recentCommentIds: oldIds }),
      ignoreBacklog: false,
    });

    expect(result.selected.map((entry) => entry.id)).toEqual(["new"]);
    expect(result.cursor.recentCommentIds).toHaveLength(
      COMMENT_CURSOR_RECENT_ID_LIMIT,
    );
    // 古い側から捨て、最新 ID は末尾に残る。
    expect(result.cursor.recentCommentIds.at(-1)).toBe("new");
    expect(result.cursor.recentCommentIds[0]).toBe("old-1");
  });
});
