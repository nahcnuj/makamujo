import { describe, expect, it } from "bun:test";
import type { CommentBrowserCdpEndpoint } from "./commentBrowserEndpoint";
import { openReservationSession } from "./reservationSession";

const endpoint = (): CommentBrowserCdpEndpoint => ({
  version: 1,
  serverPid: process.pid,
  profileDir: "/profile",
  host: "127.0.0.1",
  port: 41_234,
  browserWSPath: "/devtools/browser/abc-123",
});

const makePage = () => {
  const state = { closes: 0 };
  const page = {
    close: async () => {
      state.closes += 1;
    },
  };
  return { page, state };
};

const makeContext = (page: ReturnType<typeof makePage>["page"]) => {
  const state = { closes: 0, newPages: 0 };
  const context = {
    newPage: async () => {
      state.newPages += 1;
      return page;
    },
    close: async () => {
      state.closes += 1;
    },
  };
  return { context, state };
};

const silentLog = { debug: () => {} };

describe("openReservationSession", () => {
  it("attaches to the live resident browser and releases only its own page", async () => {
    const { page, state: pageState } = makePage();
    const { context, state: contextState } = makeContext(page);
    const urls: string[] = [];

    const session = await openReservationSession({
      endpoint: endpoint(),
      log: silentLog,
      connectOverCDP: async (url) => {
        urls.push(url);
        return { contexts: () => [context] };
      },
      launchStandalone: async () => {
        throw new Error("must not launch a standalone browser");
      },
    });

    expect(urls).toEqual(["http://127.0.0.1:41234"]);
    expect(session.attached).toBe(true);
    expect(contextState.newPages).toBe(1);

    await session.release();
    expect(pageState.closes).toBe(1);
    expect(contextState.closes).toBe(0);
  });

  it("launches standalone only when no live resident browser owns the profile", async () => {
    const { page, state: pageState } = makePage();
    const { context, state: contextState } = makeContext(page);
    let launched = 0;

    const session = await openReservationSession({
      endpoint: undefined,
      log: silentLog,
      connectOverCDP: async () => {
        throw new Error("must not connect without a live endpoint");
      },
      launchStandalone: async () => {
        launched += 1;
        return { context, page };
      },
    });

    expect(launched).toBe(1);
    expect(session.attached).toBe(false);

    await session.release();
    expect(contextState.closes).toBe(1);
    expect(pageState.closes).toBe(0);
  });

  it("surfaces a CDP connection failure instead of falling back to standalone", async () => {
    let launched = 0;

    await expect(
      openReservationSession({
        endpoint: endpoint(),
        log: silentLog,
        connectOverCDP: async () => {
          throw new Error("connection refused");
        },
        launchStandalone: async () => {
          launched += 1;
          throw new Error("must not launch");
        },
      }),
    ).rejects.toThrow(
      "not launching a standalone browser because it owns the profile: connection refused",
    );
    expect(launched).toBe(0);
  });

  it("surfaces a resident browser with no context instead of falling back", async () => {
    let launched = 0;

    await expect(
      openReservationSession({
        endpoint: endpoint(),
        log: silentLog,
        connectOverCDP: async () => ({ contexts: () => [] }),
        launchStandalone: async () => {
          launched += 1;
          throw new Error("must not launch");
        },
      }),
    ).rejects.toThrow("has no browser context to attach to");
    expect(launched).toBe(0);
  });
});
