import { describe, expect, it } from "bun:test";
import type { AgentComment } from "automated-gameplay-transmitter";
import type { WatchPageProgram } from "../lib/domain/broadcasting/watchPageProgram";
import type { CommentCursor } from "../lib/domain/comments/watchPageComments";
import type {
  CommentPageBrowser,
  WatchPageCommentReading,
} from "./commentPageBrowser";
import {
  type NiconamaCommentSourceOptions,
  startNiconamaCommentSource,
} from "./niconamaCommentSource";
import { createSignInViewer } from "./signInViewer";

const program = (
  overrides: Partial<WatchPageProgram> = {},
): WatchPageProgram => ({
  programId: "lv123",
  title: "タイトル",
  url: "https://live.nicovideo.jp/watch/lv123",
  startTime: 1_700_000_000,
  isLive: true,
  status: "ON_AIR",
  providerId: "14171889",
  ...overrides,
});

const reading = (
  overrides: Partial<WatchPageCommentReading> = {},
): WatchPageCommentReading => ({
  readable: true,
  program: program(),
  comments: [],
  isLoggedIn: true,
  pageUrl: "https://live.nicovideo.jp/watch/lv123",
  pageTitle: "タイトル",
  ...overrides,
});

const textComment = (id: string, no: number | undefined, text = id) => ({
  id,
  text,
  no,
  name: "",
  userId: "",
  type: "normal",
});

const createStubBrowser = (
  readings: WatchPageCommentReading[],
  {
    failOnReadAt,
    failOnOpenAt,
    isAlive = () => true,
  }: {
    failOnReadAt?: number;
    failOnOpenAt?: number;
    isAlive?: () => boolean;
  } = {},
) => {
  const calls = { created: 0, opened: 0, reads: 0, discarded: 0 };
  const browser: CommentPageBrowser = {
    open: async (watchPageUrl) => {
      calls.opened += 1;
      void watchPageUrl;
      if (failOnOpenAt === calls.opened) {
        throw new Error("navigation failed");
      }
    },
    read: async () => {
      calls.reads += 1;
      if (failOnReadAt === calls.reads) {
        throw new Error("page closed");
      }
      return (
        readings[Math.min(calls.reads - 1, readings.length - 1)] ?? reading()
      );
    },
    isAlive,
    discard: async () => {
      calls.discarded += 1;
    },
  };
  return {
    calls,
    create: async (): Promise<CommentPageBrowser> => {
      calls.created += 1;
      return browser;
    },
  };
};

const silentLog = { log: () => {}, warn: () => {}, error: () => {} };

const startSource = (
  stub: ReturnType<typeof createStubBrowser>,
  overrides: Partial<NiconamaCommentSourceOptions> = {},
) =>
  startNiconamaCommentSource({
    env: {},
    enabled: true,
    log: silentLog,
    createBrowser: stub.create,
    onComments: () => {},
    // Long enough that the background timer never fires inside a test.
    readIntervalMs: 3_600_000,
    ...overrides,
  });

describe("startNiconamaCommentSource", () => {
  it("reads nothing when the comment source is disabled", async () => {
    const stub = createStubBrowser([reading()]);
    const comments: unknown[] = [];

    const source = startSource(stub, {
      enabled: false,
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.stop();

    expect(stub.calls.created).toBe(0);
    expect(comments).toEqual([]);
  });

  it("is disabled unless the watch page source is explicitly enabled", async () => {
    const stub = createStubBrowser([reading()]);

    const source = startSource(stub, { enabled: undefined, env: {} });
    await source.ready;
    await source.stop();

    expect(stub.calls.created).toBe(0);
  });

  it("enables the source when NICONAMA_COMMENT_SOURCE_ENABLED=1", async () => {
    const stub = createStubBrowser([reading()]);

    const source = startSource(stub, {
      enabled: undefined,
      env: { NICONAMA_COMMENT_SOURCE_ENABLED: "1" },
    });
    await source.ready;
    await source.stop();

    expect(stub.calls.created).toBe(1);
  });

  it("follows the statistics switch that disables the watch page", async () => {
    const stub = createStubBrowser([reading()]);

    const source = startSource(stub, {
      env: { NICONAMA_WATCH_PAGE_DISABLED: "1" },
    });
    await source.ready;
    await source.stop();

    expect(stub.calls.created).toBe(0);
  });

  it("ignores the backlog left on the page at startup and records the cursor", async () => {
    const stub = createStubBrowser([
      reading({ comments: [textComment("c1", 1), textComment("c2", 2)] }),
    ]);
    const comments: unknown[] = [];
    const programs: Array<WatchPageProgram | undefined> = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      onComments: (read) => comments.push(read),
      onProgram: (next) => programs.push(next),
      saveCursor: (cursor) => saved.push(cursor),
    });
    await source.ready;
    await source.stop();

    expect(comments).toEqual([]);
    expect(programs).toEqual([program()]);
    expect(saved).toEqual([
      {
        programId: "lv123",
        latestCommentNo: 2,
        recentCommentIds: ["c1", "c2"],
      },
    ]);
    expect(stub.calls.reads).toBe(1);
  });

  it("does not prime the cursor before the comment table is observed", async () => {
    const stub = createStubBrowser([
      reading({ comments: [], hasCommentTable: false }),
      reading({
        comments: [textComment("c1", 1), textComment("c2", 2)],
        hasCommentTable: true,
      }),
    ]);
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      onComments: (read) => comments.push(read),
      saveCursor: (cursor) => saved.push(cursor),
    });
    await source.ready;
    await source.readOnce();
    await source.stop();

    expect(comments).toEqual([]);
    expect(saved).toEqual([
      {
        programId: "lv123",
        latestCommentNo: 2,
        recentCommentIds: ["c1", "c2"],
      },
    ]);
  });

  it("picks only the comments that appeared after the previous read", async () => {
    const stub = createStubBrowser([
      reading({ comments: [textComment("c1", 1), textComment("c2", 2)] }),
      reading({
        comments: [
          textComment("c1", 1),
          textComment("c2", 2),
          textComment("c3", 3, "新しい"),
        ],
      }),
    ]);
    const comments: AgentComment[][] = [];

    const source = startSource(stub, {
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.readOnce();
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual(["新しい"]);
  });

  it("resumes after a restart from the persisted cursor without replaying", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [
          textComment("c1", 1),
          textComment("c2", 2),
          textComment("c3", 3, "再起動後"),
        ],
      }),
    ]);
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 2,
        recentCommentIds: ["c1", "c2"],
      }),
      saveCursor: (cursor) => saved.push(cursor),
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual([
      "再起動後",
    ]);
    expect(saved[0]?.latestCommentNo).toBe(3);
  });

  it("keeps the first comments of a new program instead of ignoring them", async () => {
    const stub = createStubBrowser([
      reading({
        program: program({
          programId: "lv999",
          url: "https://live.nicovideo.jp/watch/lv999",
        }),
        comments: [textComment("c1", 1), textComment("c2", 2)],
      }),
    ]);
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 50,
        recentCommentIds: [],
      }),
      saveCursor: (cursor) => saved.push(cursor),
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual([
      "c1",
      "c2",
    ]);
    expect(saved[0]).toEqual({
      programId: "lv999",
      latestCommentNo: 2,
      recentCommentIds: ["c1", "c2"],
    });
  });

  it("does not treat the comments left after a program as new", async () => {
    const stub = createStubBrowser([
      reading({
        program: program({ isLive: false, status: "ENDED" }),
        comments: [textComment("c1", 1)],
      }),
    ]);
    const comments: unknown[] = [];
    const programs: Array<WatchPageProgram | undefined> = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      onComments: (read) => comments.push(read),
      onProgram: (next) => programs.push(next),
      saveCursor: (cursor) => saved.push(cursor),
    });
    await source.ready;
    await source.stop();

    expect(comments).toEqual([]);
    expect(programs).toEqual([program({ isLive: false, status: "ENDED" })]);
    expect(saved).toEqual([]);
  });

  it("keeps the cursor and the page across a read failure", async () => {
    const stub = createStubBrowser(
      [
        reading({
          comments: [
            textComment("c1", 1),
            textComment("c2", 2),
            textComment("c3", 3, "回復後"),
          ],
        }),
      ],
      { failOnReadAt: 1 },
    );
    const warnings: unknown[][] = [];
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 2,
        recentCommentIds: ["c1", "c2"],
      }),
      saveCursor: (cursor) => saved.push(cursor),
      onComments: (read) => comments.push(read),
    });
    await source.ready;

    expect(comments).toEqual([]);
    expect(saved).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[0])).toContain("failed to read comments");
    expect(stub.calls.created).toBe(1);

    await source.readOnce();
    await source.stop();

    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual(["回復後"]);
    expect(stub.calls.created).toBe(1);
    expect(stub.calls.opened).toBe(1);
  });

  it("does not overwrite the program state with an unreadable page", async () => {
    const stub = createStubBrowser([
      reading({
        readable: false,
        comments: [],
        pageUrl: "https://live.nicovideo.jp/login",
        pageTitle: "ログイン",
      }),
    ]);
    const programs: unknown[] = [];
    const saved: CommentCursor[] = [];
    const warnings: unknown[][] = [];

    const source = startSource(stub, {
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
      onProgram: (next) => programs.push(next),
      saveCursor: (cursor) => saved.push(cursor),
    });
    await source.ready;
    await source.stop();

    expect(programs).toEqual([]);
    expect(saved).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[1])).toContain("not readable");
  });

  it("does not clear the program state when the page has no program info", async () => {
    const stub = createStubBrowser([reading({ program: undefined })]);
    const programs: unknown[] = [];
    const warnings: unknown[][] = [];

    const source = startSource(stub, {
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
      onProgram: (next) => programs.push(next),
    });
    await source.ready;
    await source.stop();

    expect(programs).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[1])).toContain("no program info");
  });

  it("passes the comments through the existing comment conversion", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [
          {
            id: "g1",
            text: "花子さんがギフト「ハート（100pt）」を贈りました",
            no: undefined,
            name: "",
            userId: "",
            type: "gift",
          },
        ],
      }),
    ]);
    const comments: AgentComment[][] = [];

    const source = startSource(stub, {
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 0,
        recentCommentIds: [],
      }),
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.stop();

    expect(comments[0]?.[0]?.data.userId).toBe("onecomme.system");
    expect(comments[0]?.[0]?.data.hasGift).toBe(true);
  });

  it("rebuilds the browser only after it reports that it died", async () => {
    let alive = true;
    const stub = createStubBrowser([reading()], { isAlive: () => alive });
    const source = startSource(stub);

    await source.ready;
    expect(stub.calls.opened).toBe(1);

    alive = false;
    await source.readOnce();
    await source.stop();

    expect(stub.calls.created).toBe(2);
    expect(stub.calls.opened).toBe(2);
    expect(stub.calls.discarded).toBe(2);
  });

  it("recreates the browser when opening the page did not finish", async () => {
    const stub = createStubBrowser([reading()], { failOnOpenAt: 1 });
    const warnings: unknown[][] = [];

    const source = startSource(stub, {
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
    });
    await source.ready;

    expect(stub.calls.created).toBe(1);
    expect(stub.calls.opened).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[1])).toContain("navigation failed");

    await source.readOnce();
    await source.stop();

    expect(stub.calls.created).toBe(2);
    expect(stub.calls.opened).toBe(2);
  });

  it("reports a browser that cannot be created without throwing", async () => {
    const warnings: unknown[][] = [];

    const source = startNiconamaCommentSource({
      env: {},
      enabled: true,
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
      createBrowser: () => Promise.reject(new Error("no browser")),
      onComments: () => {},
    });
    await source.ready;
    await source.stop();

    expect(warnings).toHaveLength(1);
    expect(String(warnings[0]?.[1])).toContain("no browser");
  });

  it("logs a sign-out once and logs the sign-in again", async () => {
    const stub = createStubBrowser([
      reading({ isLoggedIn: false }),
      reading({ isLoggedIn: true }),
      reading({ isLoggedIn: false }),
    ]);
    const logs: unknown[][] = [];
    const warnings: unknown[][] = [];

    const source = startSource(stub, {
      log: {
        log: (...args: unknown[]) => logs.push(args),
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
    });
    await source.ready;
    await source.readOnce();
    await source.readOnce();
    await source.stop();

    expect(warnings).toHaveLength(2);
    expect(String(warnings[0]?.[0])).toContain("signed out");
    expect(String(warnings[1]?.[0])).toContain("signed out");
    expect(logs.some((args) => String(args[0]).includes("signed in"))).toBe(
      true,
    );
  });

  it("backs off watch-page reloads exponentially when no live program is read", async () => {
    let current = 0;
    const stub = createStubBrowser([
      reading({ program: program({ isLive: false, status: "ENDED" }) }),
    ]);
    const source = startSource(stub, { now: () => current });

    await source.ready;
    expect(stub.calls.opened).toBe(1);

    current = 60_000;
    await source.readOnce();
    expect(stub.calls.opened).toBe(1);

    // 120s base, then 240s, 480s, 960s, 1920s, capped at 60 min.
    for (const [at, expectedOpens] of [
      [120_000, 2],
      [240_000, 2],
      [360_000, 3],
      [840_000, 4],
      [1_800_000, 5],
      [3_720_000, 6],
      [7_320_000, 7],
    ] as const) {
      current = at;
      await source.readOnce();
      expect(stub.calls.opened).toBe(expectedOpens);
    }

    await source.stop();
  });

  it("backs off reloads of an unreadable page under load too", async () => {
    let current = 0;
    const stub = createStubBrowser([
      reading({ readable: false, pageUrl: "about:blank", pageTitle: "" }),
    ]);
    const source = startSource(stub, { now: () => current });

    await source.ready;
    expect(stub.calls.opened).toBe(1);

    current = 120_000;
    await source.readOnce();
    expect(stub.calls.opened).toBe(2);

    current = 240_000;
    await source.readOnce();
    expect(stub.calls.opened).toBe(2);

    current = 360_000;
    await source.readOnce();
    await source.stop();
    expect(stub.calls.opened).toBe(3);
  });

  it("resets the reload backoff once a live program is read", async () => {
    let current = 0;
    let live = false;
    let opened = 0;
    const browser: CommentPageBrowser = {
      open: async () => {
        opened += 1;
      },
      read: async () =>
        reading({
          readable: true,
          program: program({ isLive: live }),
        }),
      isAlive: () => true,
      discard: async () => {},
    };
    const source = startSource(
      {
        calls: { created: 1, opened: 0, reads: 0, discarded: 0 },
        create: async () => browser,
      },
      { now: () => current },
    );

    await source.ready;
    expect(opened).toBe(1);

    current = 120_000;
    await source.readOnce();
    expect(opened).toBe(2);
    current = 360_000;
    await source.readOnce();
    expect(opened).toBe(3);

    // Live program arrives: backoff resets to the base 120s.
    live = true;
    current = 400_000;
    await source.readOnce();
    expect(opened).toBe(3);

    live = false;
    current = 460_000;
    await source.readOnce();
    expect(opened).toBe(3);
    current = 480_000;
    await source.readOnce();
    expect(opened).toBe(4);
    await source.stop();
  });

  it("does not bind the cursor while the table exists but resources are empty", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [],
        hasCommentTable: true,
        hasCommentData: false,
      }),
      reading({
        comments: [
          { ...textComment("c1", 1), isNew: true },
          { ...textComment("c2", 2), isNew: true },
        ],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      onComments: (read) => comments.push(read),
      saveCursor: (cursor) => saved.push(cursor),
    });
    await source.ready;

    expect(saved).toEqual([]);
    expect(comments).toEqual([]);

    await source.readOnce();
    await source.stop();

    // Cursor was not bound during the empty-resource cycle, so the first
    // enumerable batch is still treated as a fresh startup (backlog rules apply).
    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual([
      "c1",
      "c2",
    ]);
    expect(saved[0]).toEqual({
      programId: "lv123",
      latestCommentNo: 2,
      recentCommentIds: ["c1", "c2"],
    });
  });

  it("does not deliver comments when the cursor cannot be persisted", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [textComment("c1", 1)],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const comments: unknown[] = [];
    let failSave = true;
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 0,
        recentCommentIds: [],
      }),
      saveCursor: (cursor) => {
        if (failSave) {
          throw new Error("disk full");
        }
        saved.push(cursor);
      },
      onComments: (read) => comments.push(read),
    });
    await source.ready;

    expect(comments).toEqual([]);
    expect(saved).toEqual([]);

    failSave = false;
    await source.readOnce();
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]?.latestCommentNo).toBe(1);
  });

  it("rolls the cursor back when delivery fails so the batch is retried", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [textComment("c1", 1, "一度目")],
        hasCommentTable: true,
        hasCommentData: true,
      }),
      reading({
        comments: [textComment("c1", 1, "一度目")],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const comments: AgentComment[][] = [];
    let failDelivery = true;
    const saved: CommentCursor[] = [];

    const source = startSource(stub, {
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 0,
        recentCommentIds: [],
      }),
      saveCursor: (cursor) => saved.push(cursor),
      onComments: (read) => {
        if (failDelivery) {
          throw new Error("pipeline failed");
        }
        comments.push(read);
      },
    });
    await source.ready;

    expect(comments).toEqual([]);
    // 一度進めたカーソルを、配信失敗時に元へ戻している。
    expect(saved.at(-1)).toEqual({
      programId: "lv123",
      latestCommentNo: 0,
      recentCommentIds: [],
    });

    failDelivery = false;
    await source.readOnce();
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual(["一度目"]);
  });

  it("keeps the first comments of a new program after an empty-resource cycle", async () => {
    const stub = createStubBrowser([
      // Program is visible but comment resources are still empty.
      reading({ comments: [], hasCommentTable: true, hasCommentData: false }),
      // Resources become readable: this is the first real batch of the new program.
      reading({
        comments: [textComment("a", 1, "最初")],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const comments: AgentComment[][] = [];
    const saved: CommentCursor[] = [];
    const source = startNiconamaCommentSource({
      env: {},
      enabled: true,
      log: silentLog,
      createBrowser: stub.create,
      loadCursor: () => ({
        programId: "lv-old",
        latestCommentNo: 99,
        recentCommentIds: ["old"],
      }),
      saveCursor: (cursor) => saved.push(cursor),
      onComments: (batch) => comments.push(batch),
      readIntervalMs: 3_600_000,
    });
    await source.ready;
    expect(comments).toHaveLength(0);
    await source.readOnce();
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual(["最初"]);
    expect(saved.at(-1)?.programId).toBe("lv123");
    expect(saved.at(-1)?.latestCommentNo).toBe(1);
  });

  it("does not replay backlog on first startup after an empty-resource cycle", async () => {
    const stub = createStubBrowser([
      reading({ comments: [], hasCommentTable: true, hasCommentData: false }),
      reading({
        comments: [
          { ...textComment("old", 1, "過去"), isNew: false },
          { ...textComment("new", 2, "新着"), isNew: true },
        ],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const comments: AgentComment[][] = [];
    const source = startNiconamaCommentSource({
      env: {},
      enabled: true,
      log: silentLog,
      createBrowser: stub.create,
      loadCursor: () => ({
        programId: undefined,
        latestCommentNo: 0,
        recentCommentIds: [],
      }),
      onComments: (batch) => comments.push(batch),
      readIntervalMs: 3_600_000,
    });
    await source.ready;
    await source.readOnce();
    await source.stop();

    expect(comments).toHaveLength(1);
    expect(comments[0]?.map((entry) => entry.data.comment)).toEqual(["新着"]);
  });

  it("asks the caller to prepare the sign-in display while signed out", async () => {
    const stub = createStubBrowser([
      reading({ isLoggedIn: false }),
      reading({ isLoggedIn: false }),
    ]);
    let signedOutCalls = 0;
    const source = startSource(stub, {
      onSignedOut: () => {
        signedOutCalls += 1;
      },
    });
    await source.ready;
    expect(signedOutCalls).toBe(1);
    await source.readOnce();
    expect(signedOutCalls).toBe(2);

    // Re-login happens in a new tab of the same browser, so the comment page
    // must stay open instead of being torn down and recreated.
    expect(stub.calls.discarded).toBe(0);
    expect(stub.calls.created).toBe(1);
    await source.stop();
    expect(stub.calls.discarded).toBe(1);
  });

  it("notifies signed-in on every signed-in read so stop can be retried", async () => {
    const stub = createStubBrowser([
      reading({ isLoggedIn: true }),
      reading({ isLoggedIn: false }),
      reading({ isLoggedIn: true }),
      reading({ isLoggedIn: true }),
    ]);
    let signedInCalls = 0;
    const source = startSource(stub, {
      onSignedIn: () => {
        signedInCalls += 1;
      },
    });
    await source.ready;
    // Signed in on startup: notify so a stale/failed-stop viewer can be retried.
    expect(signedInCalls).toBe(1);

    await source.readOnce(); // signed out
    expect(signedInCalls).toBe(1);

    await source.readOnce(); // signed in again
    expect(signedInCalls).toBe(2);

    await source.readOnce(); // still signed in (retry/throttling is viewer's job)
    expect(signedInCalls).toBe(3);
    await source.stop();
  });

  it("starts the sign-in viewer on sign-out and stops it after re-login", async () => {
    const stub = createStubBrowser([
      reading({ isLoggedIn: false }),
      reading({ isLoggedIn: true }),
    ]);
    const viewerCalls: string[] = [];
    const viewer = createSignInViewer({
      start: async () => {
        viewerCalls.push("start");
      },
      stop: async () => {
        viewerCalls.push("stop");
      },
      log: silentLog,
    });
    const source = startSource(stub, {
      onSignedOut: () => viewer.onSignedOut(),
      onSignedIn: () => viewer.onSignedIn(),
    });

    await source.ready;
    expect(viewerCalls).toEqual(["start"]);

    await source.readOnce();
    expect(viewerCalls).toEqual(["start", "stop"]);
    await source.stop();
  });

  it("logs an unknown comment type instead of silently treating it as system", async () => {
    const stub = createStubBrowser([
      reading({
        comments: [
          {
            id: "x1",
            text: "新しい種類の通知",
            no: 1,
            name: "",
            userId: "",
            type: "brandNewNotification",
          },
        ],
        hasCommentTable: true,
        hasCommentData: true,
      }),
    ]);
    const warnings: unknown[][] = [];

    const source = startSource(stub, {
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args),
        error: () => {},
      },
      loadCursor: () => ({
        programId: "lv123",
        latestCommentNo: 0,
        recentCommentIds: [],
      }),
    });
    await source.ready;
    await source.stop();

    expect(
      warnings.some((args) => String(args[0]).includes("brandNewNotification")),
    ).toBe(true);
  });

  it("stops reading after stop()", async () => {
    const stub = createStubBrowser([reading()]);
    const source = startSource(stub, { readIntervalMs: 5 });

    await source.ready;
    await Bun.sleep(30);
    await source.stop();
    const readsAtStop = stub.calls.reads;
    await Bun.sleep(30);

    expect(stub.calls.reads).toBe(readsAtStop);
    expect(stub.calls.discarded).toBe(1);
  });

  it("discards the browser and settles when stop() races a read", async () => {
    let readStarted = false;
    let releaseRead: (() => void) | undefined;
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    let discarded = 0;
    const browser: CommentPageBrowser = {
      open: async () => {},
      read: async () => {
        readStarted = true;
        await readGate;
        return reading();
      },
      isAlive: () => true,
      discard: async () => {
        discarded += 1;
      },
    };
    const source = startNiconamaCommentSource({
      env: {},
      enabled: true,
      log: silentLog,
      createBrowser: async () => browser,
      onComments: () => {},
      readIntervalMs: 3_600_000,
    });

    while (!readStarted) {
      await Bun.sleep(1);
    }
    const stopping = source.stop();
    await Bun.sleep(0);
    // stop() releases the profile before waiting for the wedged read.
    expect(discarded).toBe(1);

    releaseRead?.();
    await stopping;
    await source.ready;
  });
});
