import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout as wait } from "node:timers/promises";

/**
 * Cross-process lock for noVNC viewer ownership changes.
 *
 * `bin/x/reserve.ts` marks the viewer as its own before starting it, while the
 * resident comment source checks the marker before stopping the viewer. Without
 * a shared lock, reserve could mark + start in the gap between that check and
 * the stop, and the resident side would stop a viewer reserve is using.
 *
 * Both sides take this lock around the marker read/write and the systemctl
 * call, so "reserve owns it" and "the resident may stop it" cannot interleave:
 * if reserve marks first, the stop sees the marker; if the stop wins the lock
 * first, reserve waits and starts only after the viewer is stopped.
 */
export type NoVncViewerLockFileSystem = {
  exists: (path: string) => boolean;
  read: (path: string) => string;
  /** Atomically create `path`; throw with `code: "EEXIST"` if it exists. */
  createExclusive: (path: string, content: string) => void;
  remove: (path: string) => void;
};

export type NoVncViewerLockOptions = {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  isProcessAlive?: (pid: number) => boolean;
  fileSystem?: NoVncViewerLockFileSystem;
  /** Give up instead of waiting forever for another process's lock. */
  timeoutMs?: number;
  retryIntervalMs?: number;
};

export type NoVncViewerLockRelease = () => void;

const fileSystem: NoVncViewerLockFileSystem = {
  exists: (path) => existsSync(path),
  read: (path) => readFileSync(path, "utf-8"),
  createExclusive: (path, content) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { encoding: "utf-8", flag: "wx" });
  },
  remove: (path) => {
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  },
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const isAlreadyExists = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === "EEXIST";

const readPid = (
  path: string,
  fs: NoVncViewerLockFileSystem,
): number | undefined => {
  try {
    const pid = Number.parseInt(fs.read(path).trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
};

const removeIfUnchanged = (
  path: string,
  expected: string,
  fs: NoVncViewerLockFileSystem,
): void => {
  try {
    // Re-read immediately before unlinking so we do not delete a lock another
    // process recreated after we decided the old one was stale.
    if (fs.read(path) !== expected) return;
    fs.remove(path);
  } catch {
    // already gone
  }
};

/**
 * Acquire the viewer lock. Resolves a release function, or `undefined` when a
 * live process kept the lock past `timeoutMs`. A stale lock (dead owner pid) is
 * removed so a crashed reserve/resident cannot wedge the viewer forever.
 */
export const acquireNoVncViewerLock = async (
  path: string,
  options: NoVncViewerLockOptions = {},
): Promise<NoVncViewerLockRelease | undefined> => {
  const now = options.now ?? (() => Date.now());
  const sleep = options.sleep ?? ((ms) => wait(ms));
  const alive = options.isProcessAlive ?? isProcessAlive;
  const fs = options.fileSystem ?? fileSystem;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const retryIntervalMs = options.retryIntervalMs ?? 25;
  const content = `${process.pid}\n`;
  const startedAt = now();

  for (;;) {
    try {
      fs.createExclusive(path, content);
      return () => removeIfUnchanged(path, content, fs);
    } catch (error) {
      if (!isAlreadyExists(error)) throw error;
    }

    if (!fs.exists(path)) {
      // The holder released between create and exists; retry immediately.
      continue;
    }

    const holderPid = readPid(path, fs);
    if (holderPid === undefined || !alive(holderPid)) {
      try {
        const staleContent = fs.read(path);
        removeIfUnchanged(path, staleContent, fs);
      } catch {
        // Gone already; retry.
      }
      if (now() - startedAt >= timeoutMs) return undefined;
      await sleep(retryIntervalMs);
      continue;
    }

    if (now() - startedAt >= timeoutMs) {
      return undefined;
    }
    await sleep(retryIntervalMs);
  }
};
