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
      env: { NICONAMA_COMMENT_SOURCE_DISABLED: "1" },
      onComments: (read) => comments.push(read),
    });
    await source.ready;
    await source.stop();

    expect(stub.calls.created).toBe(0);
    expect(comments).toEqual([]);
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

  it("ignores the backlog when the program changes", async () => {
    const stub = createStubBrowser([
      reading({
        program: program({
          programId: "lv999",
          url: "https://live.nicovideo.jp/watch/lv999",
        }),
        comments: [textComment("c1", 1), textComment("c2", 2)],
      }),
    ]);
    const comments: unknown[] = [];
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

    expect(comments).toEqual([]);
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

  it("waits for the offline reload interval before opening the page again", async () => {
    let current = 0;
    const stub = createStubBrowser([
      reading({ program: program({ isLive: false, status: "ENDED" }) }),
    ]);
    const source = startSource(stub, { now: () => current });

    await source.ready;
    expect(stub.calls.opened).toBe(1);

    current = 30_000;
    await source.readOnce();
    expect(stub.calls.opened).toBe(1);

    current = 60_000;
    await source.readOnce();
    await source.stop();

    expect(stub.calls.opened).toBe(2);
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
});
