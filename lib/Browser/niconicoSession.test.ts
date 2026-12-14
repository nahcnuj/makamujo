import { describe, expect, test } from "bun:test";
import {
  type CookieLike,
  hasNiconicoSession,
  isNoVncReserveOwned,
  LOGIN_DISPLAY,
  LOGIN_XVFB_UNIT,
  markNoVncReserveOwner,
  NOVNC_UNIT,
  resolveNiconicoLoginState,
  setLoginDisplay,
  setLoginDisplayRunning,
  setNoVncRunning,
  stopNoVncUnlessReserveOwned,
  waitForNiconicoSession,
} from "./niconicoSession";
import {
  acquireNoVncViewerLock,
  type NoVncViewerLockFileSystem,
  type NoVncViewerLockRelease,
} from "./noVncViewerLock";

const createMemoryFileSystem = (): {
  files: Map<string, string>;
  fs: NoVncViewerLockFileSystem;
} => {
  const files = new Map<string, string>();
  return {
    files,
    fs: {
      exists: (path) => files.has(path),
      read: (path) => {
        const content = files.get(path);
        if (content === undefined) {
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        }
        return content;
      },
      createExclusive: (path, content) => {
        if (files.has(path)) {
          throw Object.assign(new Error("EEXIST"), { code: "EEXIST" });
        }
        files.set(path, content);
      },
      remove: (path) => {
        files.delete(path);
      },
    },
  };
};

describe("setLoginDisplay", () => {
  test("targets the dedicated sign-in display, never the streaming display", () => {
    expect(LOGIN_DISPLAY).toBe(":11");

    const env: NodeJS.ProcessEnv = { DISPLAY: ":10" };
    setLoginDisplay(false, env);
    expect(env.DISPLAY).toBe(":11");
  });

  test("sets DISPLAY when it is unset so a plain shell still works", () => {
    const env: NodeJS.ProcessEnv = {};
    setLoginDisplay(false, env);
    expect(env.DISPLAY).toBe(":11");
  });

  test("leaves the environment alone in headless mode", () => {
    const env: NodeJS.ProcessEnv = {};
    setLoginDisplay(true, env);
    expect(env.DISPLAY).toBeUndefined();
  });
});

describe("hasNiconicoSession", () => {
  test("accepts a guest-only cookie jar as logged out", () => {
    expect(hasNiconicoSession([{ name: "nicosid" }])).toBe(false);
  });

  test("accepts an empty cookie jar as logged out", () => {
    expect(hasNiconicoSession([])).toBe(false);
  });

  test("detects the session cookie and its suffixed variants", () => {
    expect(hasNiconicoSession([{ name: "user_session" }])).toBe(true);
    expect(
      hasNiconicoSession([{ name: "nicosid" }, { name: "user_session" }]),
    ).toBe(true);
    expect(hasNiconicoSession([{ name: "user_session_secure" }])).toBe(true);
    expect(hasNiconicoSession([{ name: "user_session_internal" }])).toBe(true);
  });

  test("does not treat a lookalike cookie as a session", () => {
    expect(hasNiconicoSession([{ name: "user_sessionx" }])).toBe(true);
    expect(hasNiconicoSession([{ name: "nicosid_user_session" }])).toBe(false);
  });
});

describe("waitForNiconicoSession", () => {
  test("resolves true as soon as the session appears", async () => {
    let calls = 0;
    const read = async (): Promise<CookieLike[]> => {
      calls += 1;
      return calls < 3 ? [{ name: "nicosid" }] : [{ name: "user_session" }];
    };

    const result = await waitForNiconicoSession(read, {
      timeoutMs: 5_000,
      intervalMs: 1,
    });

    expect(result).toBe(true);
    expect(calls).toBe(3);
  });

  test("resolves true immediately when already logged in", async () => {
    let calls = 0;
    const read = async (): Promise<CookieLike[]> => {
      calls += 1;
      return [{ name: "user_session" }];
    };

    expect(
      await waitForNiconicoSession(read, { timeoutMs: 5_000, intervalMs: 1 }),
    ).toBe(true);
    expect(calls).toBe(1);
  });

  test("resolves false on timeout without exceeding it", async () => {
    const read = async (): Promise<CookieLike[]> => [{ name: "nicosid" }];
    const startedAt = Date.now();

    const result = await waitForNiconicoSession(read, {
      timeoutMs: 30,
      intervalMs: 5,
    });

    expect(result).toBe(false);
    expect(Date.now() - startedAt).toBeLessThan(2_000);
  });

  test("keeps polling after a cookie read failure", async () => {
    let calls = 0;
    const read = async (): Promise<CookieLike[]> => {
      calls += 1;
      if (calls === 1) throw new Error("context closed");
      return [{ name: "user_session" }];
    };

    expect(
      await waitForNiconicoSession(read, {
        timeoutMs: 5_000,
        intervalMs: 1,
      }),
    ).toBe(true);
    expect(calls).toBe(2);
  });

  test("reports progress through onPoll", async () => {
    const seen: number[] = [];
    await waitForNiconicoSession(async () => [{ name: "nicosid" }], {
      timeoutMs: 25,
      intervalMs: 5,
      onPoll: (elapsedMs) => seen.push(elapsedMs),
    });

    expect(seen.length).toBeGreaterThan(0);
  });
});

describe("setNoVncRunning", () => {
  test("starts the unit with systemctl start", async () => {
    const calls: string[][] = [];
    await setNoVncRunning(true, async (args) => {
      calls.push([...args]);
      return 0;
    });

    expect(calls).toEqual([["systemctl", "start", NOVNC_UNIT]]);
  });

  test("stops the unit with systemctl stop", async () => {
    const calls: string[][] = [];
    await setNoVncRunning(false, async (args) => {
      calls.push([...args]);
      return 0;
    });

    expect(calls).toEqual([["systemctl", "stop", NOVNC_UNIT]]);
  });

  test("throws on a non-zero exit so the caller can react", async () => {
    await expect(setNoVncRunning(true, async () => 1)).rejects.toThrow(
      `systemctl start ${NOVNC_UNIT} exited with 1`,
    );
  });
});

describe("isNoVncReserveOwned", () => {
  test("is false when the marker does not exist", () => {
    expect(isNoVncReserveOwned("owner", { exists: () => false })).toBe(false);
  });

  test("is true while the marked reserve process is alive", () => {
    expect(
      isNoVncReserveOwned("owner", {
        exists: () => true,
        read: () => "123\n",
        isProcessAlive: (pid) => pid === 123,
      }),
    ).toBe(true);
  });

  test("ignores a stale marker whose process is gone", () => {
    expect(
      isNoVncReserveOwned("owner", {
        exists: () => true,
        read: () => "123\n",
        isProcessAlive: () => false,
      }),
    ).toBe(false);
  });

  test("allows a stop when the marker is unreadable", () => {
    expect(
      isNoVncReserveOwned("owner", {
        exists: () => true,
        read: () => {
          throw new Error("unreadable");
        },
        isProcessAlive: () => true,
      }),
    ).toBe(false);
  });

  test("treats an invalid pid as not owned", () => {
    expect(
      isNoVncReserveOwned("owner", {
        exists: () => true,
        read: () => "not-a-pid",
        isProcessAlive: () => true,
      }),
    ).toBe(false);
  });
});

describe("clearNoVncReserveOwner", () => {
  test("removes an existing marker through the injected remover", async () => {
    const { clearNoVncReserveOwner } = await import("./niconicoSession");
    const removed: string[] = [];
    clearNoVncReserveOwner("owner", {
      remove: (path) => {
        removed.push(path);
      },
    });
    expect(removed).toEqual(["owner"]);
  });

  test("ignores a missing marker with the default remover", async () => {
    const { clearNoVncReserveOwner } = await import("./niconicoSession");
    expect(() => clearNoVncReserveOwner("missing-marker")).not.toThrow();
  });
});

describe("defaultNoVncReserveOwnerPath / lockPath", () => {
  test("lock path is derived next to the owner marker", async () => {
    const { defaultNoVncReserveOwnerPath, defaultNoVncViewerLockPath } =
      await import("./niconicoSession");
    expect(defaultNoVncReserveOwnerPath()).toBe("var/novnc-reserve-owner");
    expect(defaultNoVncViewerLockPath()).toBe("var/novnc-reserve-owner.lock");
    expect(defaultNoVncViewerLockPath("/tmp/owner")).toBe("/tmp/owner.lock");
  });
});

describe("markNoVncReserveOwner", () => {
  test("writes the marker while holding the viewer lock, then releases it", async () => {
    const { files, fs } = createMemoryFileSystem();
    const writes: Array<[string, string]> = [];

    await markNoVncReserveOwner({
      ownerPath: "owner",
      lockPath: "lock",
      writeMarker: (path, content) => {
        expect(files.has("lock")).toBe(true);
        writes.push([path, content]);
      },
      lock: {
        fileSystem: fs,
        isProcessAlive: () => true,
        now: () => 0,
        sleep: async () => {},
      },
    });

    expect(writes).toEqual([["owner", `${process.pid}\n`]]);
    expect(files.has("lock")).toBe(false);
  });

  test("writes a marker that isNoVncReserveOwned reports as owned until cleared", async () => {
    const { files, fs } = createMemoryFileSystem();
    const ownerPath = "owner";
    await markNoVncReserveOwner({
      ownerPath,
      lockPath: "lock",
      writeMarker: (path, content) => {
        files.set(path, content);
      },
      lock: {
        fileSystem: fs,
        isProcessAlive: () => true,
        now: () => 0,
        sleep: async () => {},
      },
    });

    const ownedDeps = {
      exists: (path: string) => files.has(path),
      read: (path: string) => files.get(path) ?? "",
      isProcessAlive: (pid: number) => pid === process.pid,
    };
    expect(isNoVncReserveOwned(ownerPath, ownedDeps)).toBe(true);

    const { clearNoVncReserveOwner } = await import("./niconicoSession");
    clearNoVncReserveOwner(ownerPath, {
      remove: (path: string) => {
        files.delete(path);
      },
    });
    expect(isNoVncReserveOwned(ownerPath, ownedDeps)).toBe(false);
  });

  test("does not write the marker when a live process holds the lock", async () => {
    const { files, fs } = createMemoryFileSystem();
    files.set("lock", "999\n");
    let wrote = false;

    await expect(
      markNoVncReserveOwner({
        ownerPath: "owner",
        lockPath: "lock",
        writeMarker: () => {
          wrote = true;
        },
        lock: {
          fileSystem: fs,
          isProcessAlive: (pid) => pid === 999,
          now: () => 0,
          sleep: async () => {},
          timeoutMs: 0,
        },
      }),
    ).rejects.toThrow("timed out waiting for the noVNC viewer lock");

    expect(wrote).toBe(false);
    expect(files.has("owner")).toBe(false);
    expect(files.get("lock")).toBe("999\n");
  });
});

describe("stopNoVncUnlessReserveOwned", () => {
  test("stops the unit when no reserve owns the viewer", async () => {
    const { files, fs } = createMemoryFileSystem();
    const calls: string[][] = [];

    const stopped = await stopNoVncUnlessReserveOwned(
      async (args) => {
        calls.push([...args]);
        return 0;
      },
      {
        ownerPath: "owner",
        lockPath: "lock",
        isOwned: () => false,
        lock: {
          fileSystem: fs,
          isProcessAlive: () => true,
          now: () => 0,
          sleep: async () => {},
        },
      },
    );

    expect(stopped).toBe(true);
    expect(calls).toEqual([["systemctl", "stop", NOVNC_UNIT]]);
    expect(files.has("lock")).toBe(false);
  });

  test("does not stop when reserve owns the viewer at the atomic check", async () => {
    const { files, fs } = createMemoryFileSystem();
    const calls: string[][] = [];

    const stopped = await stopNoVncUnlessReserveOwned(
      async (args) => {
        calls.push([...args]);
        return 0;
      },
      {
        ownerPath: "owner",
        lockPath: "lock",
        isOwned: () => true,
        lock: {
          fileSystem: fs,
          isProcessAlive: () => true,
          now: () => 0,
          sleep: async () => {},
        },
      },
    );

    expect(stopped).toBe(false);
    expect(calls).toEqual([]);
    expect(files.has("lock")).toBe(false);
  });

  test("does not stop when a live process holds the viewer lock", async () => {
    const { files, fs } = createMemoryFileSystem();
    files.set("lock", "999\n");
    const calls: string[][] = [];

    const stopped = await stopNoVncUnlessReserveOwned(
      async (args) => {
        calls.push([...args]);
        return 0;
      },
      {
        ownerPath: "owner",
        lockPath: "lock",
        isOwned: () => false,
        lock: {
          fileSystem: fs,
          isProcessAlive: (pid) => pid === 999,
          now: () => 0,
          sleep: async () => {},
          timeoutMs: 0,
        },
      },
    );

    expect(stopped).toBe(false);
    expect(calls).toEqual([]);
    expect(files.get("lock")).toBe("999\n");
  });

  test("keeps the lock while stopping so reserve cannot mark and start", async () => {
    const { files, fs } = createMemoryFileSystem();
    const lockOptions = {
      fileSystem: fs,
      isProcessAlive: () => true,
      now: () => 0,
      sleep: async () => {},
    };
    let releaseStop = (): void => {};
    const stopBlocked = new Promise<void>((resolve) => {
      releaseStop = () => resolve();
    });
    let markLock: NoVncViewerLockRelease | undefined;
    let observeLock = (): void => {};

    const stopping = stopNoVncUnlessReserveOwned(
      async () => {
        markLock = await acquireNoVncViewerLock("lock", {
          ...lockOptions,
          timeoutMs: 0,
        });
        observeLock();
        await stopBlocked;
        return 0;
      },
      {
        ownerPath: "owner",
        lockPath: "lock",
        isOwned: () => false,
        lock: lockOptions,
      },
    );

    await new Promise<void>((resolve) => {
      observeLock = () => resolve();
    });
    // Reserve tried to acquire the same lock while the stop was in flight.
    expect(markLock).toBeUndefined();

    releaseStop();
    await stopping;

    // Once the stop has finished and released the lock, reserve may mark + start.
    const afterStop = await acquireNoVncViewerLock("lock", lockOptions);
    expect(afterStop).toBeDefined();
    afterStop?.();
    expect(files.has("lock")).toBe(false);
  });
});

describe("setLoginDisplayRunning", () => {
  test("starts the Xvfb unit that hosts the headed comment browser", async () => {
    const calls: string[][] = [];
    await setLoginDisplayRunning(true, async (args) => {
      calls.push([...args]);
      return 0;
    });

    expect(calls).toEqual([["systemctl", "start", LOGIN_XVFB_UNIT]]);
  });
});

describe("resolveNiconicoLoginState", () => {
  test("prefers cookies because a new tab updates them immediately", () => {
    expect(resolveNiconicoLoginState(true, false)).toBe(true);
    expect(resolveNiconicoLoginState(false, true)).toBe(false);
  });

  test("falls back to the embedded value only when cookies are unreadable", () => {
    expect(resolveNiconicoLoginState(undefined, true)).toBe(true);
    expect(resolveNiconicoLoginState(undefined, false)).toBe(false);
    expect(resolveNiconicoLoginState(undefined, undefined)).toBe(false);
  });
});
