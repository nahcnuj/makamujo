import { describe, expect, test } from "bun:test";
import {
  acquireNoVncViewerLock,
  type NoVncViewerLockFileSystem,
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

describe("acquireNoVncViewerLock", () => {
  test("creates the lock and removes it on release", async () => {
    const { files, fs } = createMemoryFileSystem();

    const release = await acquireNoVncViewerLock("lock", { fileSystem: fs });

    expect(release).toBeDefined();
    expect(files.get("lock")).toBe(`${process.pid}\n`);
    release?.();
    expect(files.has("lock")).toBe(false);
  });

  test("waits for a live holder and gives up instead of stealing it", async () => {
    const { files, fs } = createMemoryFileSystem();
    files.set("lock", "999\n");
    let current = 0;

    const release = await acquireNoVncViewerLock("lock", {
      fileSystem: fs,
      isProcessAlive: (pid) => pid === 999,
      now: () => current,
      sleep: async (ms) => {
        current += ms;
      },
      timeoutMs: 25,
      retryIntervalMs: 10,
    });

    expect(release).toBeUndefined();
    expect(files.get("lock")).toBe("999\n");
  });

  test("removes a stale lock left by a dead process and acquires it", async () => {
    const { files, fs } = createMemoryFileSystem();
    files.set("lock", "999\n");
    let current = 0;

    const release = await acquireNoVncViewerLock("lock", {
      fileSystem: fs,
      isProcessAlive: () => false,
      now: () => current,
      sleep: async (ms) => {
        current += ms;
      },
      timeoutMs: 100,
      retryIntervalMs: 10,
    });

    expect(release).toBeDefined();
    expect(files.get("lock")).toBe(`${process.pid}\n`);
  });

  test("does not remove a lock another process recreated before release", async () => {
    const { files, fs } = createMemoryFileSystem();
    const release = await acquireNoVncViewerLock("lock", { fileSystem: fs });

    files.set("lock", "999\n");
    release?.();

    expect(files.get("lock")).toBe("999\n");
  });
});
