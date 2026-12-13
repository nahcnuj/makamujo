import { describe, expect, it } from "bun:test";
import type { CommentBrowserCdpEndpoint } from "./commentBrowserEndpoint";
import {
  isBunVersionAtLeast,
  MINIMUM_CDP_ATTACH_BUN_VERSION,
  openReservationSession,
} from "./reservationSession";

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
      runtimeVersion: MINIMUM_CDP_ATTACH_BUN_VERSION,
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
        runtimeVersion: MINIMUM_CDP_ATTACH_BUN_VERSION,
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
        runtimeVersion: MINIMUM_CDP_ATTACH_BUN_VERSION,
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

  it("asks for a newer Bun instead of attempting a CDP attach on an old runtime", async () => {
    let connected = 0;
    let launched = 0;

    await expect(
      openReservationSession({
        endpoint: endpoint(),
        runtimeVersion: "1.3.14",
        log: silentLog,
        connectOverCDP: async () => {
          connected += 1;
          throw new Error("must not connect");
        },
        launchStandalone: async () => {
          launched += 1;
          throw new Error("must not launch");
        },
      }),
    ).rejects.toThrow(
      "Bun 1.3.14 cannot attach to the resident comment browser over CDP; upgrade to Bun 1.4.5 or newer",
    );
    expect(connected).toBe(0);
    expect(launched).toBe(0);
  });
});

describe("isBunVersionAtLeast", () => {
  it("compares numeric version components, not strings", () => {
    expect(isBunVersionAtLeast("1.4.5")).toBe(true);
    expect(isBunVersionAtLeast("1.10.0")).toBe(true);
    expect(isBunVersionAtLeast("2.0.0")).toBe(true);
    expect(isBunVersionAtLeast("1.4.4")).toBe(false);
    expect(isBunVersionAtLeast("1.3.14")).toBe(false);
  });

  it("accepts a custom minimum and rejects unparsable versions", () => {
    expect(isBunVersionAtLeast("1.5.0", "1.5.0")).toBe(true);
    expect(isBunVersionAtLeast("1.4.9", "1.5.0")).toBe(false);
    expect(isBunVersionAtLeast("", "1.4.5")).toBe(false);
    expect(isBunVersionAtLeast("not-a-version", "1.4.5")).toBe(false);
  });
});
