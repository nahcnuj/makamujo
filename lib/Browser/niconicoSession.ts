import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";
import {
  acquireNoVncViewerLock,
  type NoVncViewerLockOptions,
} from "./noVncViewerLock";

/**
 * Niconico session support for the persistent Chromium profile used by
 * `bin/x/reserve.ts`.
 *
 * The profile is long-lived, so its Niconico session cookie eventually expires
 * and every authenticated page redirects to the login form. Recovering needs a
 * human (password + Turnstile), so `reserve.ts` puts the sign-in page on a
 * dedicated X display and exposes only that display over noVNC while it runs.
 *
 * The sign-in display is deliberately *not* the streaming display `:10`:
 * reserving a stream has nothing to do with OBS or the game, and sharing `:10`
 * would also hand out the OBS window (stream key) and the game session.
 */

export const NICONICO_SESSION_COOKIE_PREFIX = "user_session";

/** X display owned by `makamujo-login-xvfb.service`, used only for sign-in. */
export const LOGIN_DISPLAY = ":11";

/**
 * The long-lived comment browser is headed on the sign-in display, so that a
 * human can open a new tab there (through noVNC) and re-login without touching
 * the comment tab. The Xvfb unit itself is on-demand, so the browser starts it
 * before launching Chromium.
 */
export const LOGIN_XVFB_UNIT = "makamujo-login-xvfb.service";

export const NOVNC_UNIT = "makamujo-novnc.service";

export const NOVNC_URL =
  "http://127.0.0.1:6080/vnc.html?path=websockify&autoconnect=true&resize=scale";

export const defaultNoVncReserveOwnerPath = (): string =>
  "var/novnc-reserve-owner";

export const defaultNoVncViewerLockPath = (
  ownerPath = defaultNoVncReserveOwnerPath(),
): string => `${ownerPath}.lock`;

export type NoVncReserveOwnerDeps = {
  exists?: (path: string) => boolean;
  read?: (path: string) => string;
  isProcessAlive?: (pid: number) => boolean;
};

export type MarkNoVncReserveOwnerOptions = {
  ownerPath?: string;
  lockPath?: string;
  lock?: NoVncViewerLockOptions;
  writeMarker?: (path: string, content: string) => void;
};

/**
 * reserve.ts marks the noVNC viewer as its own while it is using it. The
 * resident sign-in viewer must not stop the viewer during that window; it will
 * retry after reserve clears the marker (or crashes and leaves a stale one).
 *
 * The marker is written under the shared viewer lock, before reserve starts the
 * unit. `stopNoVncUnlessReserveOwned` holds the same lock while checking the
 * marker and stopping, so it cannot slip a stop between the mark and the start.
 */
export const markNoVncReserveOwner = async (
  options: MarkNoVncReserveOwnerOptions = {},
): Promise<void> => {
  const ownerPath = options.ownerPath ?? defaultNoVncReserveOwnerPath();
  const lockPath = options.lockPath ?? defaultNoVncViewerLockPath(ownerPath);
  const release = await acquireNoVncViewerLock(lockPath, options.lock);
  if (!release) {
    throw new Error("timed out waiting for the noVNC viewer lock");
  }
  try {
    const writeMarker =
      options.writeMarker ??
      ((path: string, content: string) => {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, content, "utf-8");
      });
    writeMarker(ownerPath, `${process.pid}\n`);
  } finally {
    release();
  }
};

export type ClearNoVncReserveOwnerDeps = {
  remove?: (path: string) => void;
};

const removeNoVncReserveOwnerMarker = (path: string): void => {
  try {
    unlinkSync(path);
  } catch {
    // already gone
  }
};

export const clearNoVncReserveOwner = (
  path = defaultNoVncReserveOwnerPath(),
  deps: ClearNoVncReserveOwnerDeps = {},
): void => {
  (deps.remove ?? removeNoVncReserveOwnerMarker)(path);
};

const isProcessAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * True only while a live reserve.ts process owns the noVNC viewer. A stale
 * marker left behind by a crashed/killed reserve is ignored so the resident
 * viewer can recover it.
 */
export const isNoVncReserveOwned = (
  path = defaultNoVncReserveOwnerPath(),
  deps: NoVncReserveOwnerDeps = {},
): boolean => {
  const exists = deps.exists ?? existsSync;
  const read = deps.read ?? ((target: string) => readFileSync(target, "utf-8"));
  const alive = deps.isProcessAlive ?? isProcessAlive;
  if (!exists(path)) return false;
  try {
    const pid = Number.parseInt(read(path).trim(), 10);
    if (Number.isFinite(pid) && pid > 0) {
      return alive(pid);
    }
  } catch {
    // unreadable marker: treat as owned only while the file exists? safer to
    // allow stop so a broken marker does not pin the viewer open forever.
    return false;
  }
  return false;
};

/** Minimal cookie shape, so callers may pass Playwright cookies directly. */
export interface CookieLike {
  name: string;
}

/**
 * A guest visit only sets `nicosid`; an authenticated session additionally
 * carries `user_session` (plus its `_secure` / `_internal` variants).
 */
export function hasNiconicoSession(cookies: readonly CookieLike[]): boolean {
  return cookies.some((cookie) =>
    cookie.name.startsWith(NICONICO_SESSION_COOKIE_PREFIX),
  );
}

export interface WaitForSessionOptions {
  timeoutMs: number;
  intervalMs?: number;
  onPoll?: (elapsedMs: number) => void;
}

/**
 * Poll `readCookies` until an authenticated Niconico session appears.
 * Resolves true on success and false on timeout; never rejects, so a caller can
 * report the failure itself and keep its own cleanup running.
 */
export async function waitForNiconicoSession(
  readCookies: () => Promise<readonly CookieLike[]>,
  options: WaitForSessionOptions,
): Promise<boolean> {
  const intervalMs = options.intervalMs ?? 3_000;
  const startedAt = Date.now();

  for (;;) {
    const elapsedMs = Date.now() - startedAt;
    try {
      if (hasNiconicoSession(await readCookies())) {
        return true;
      }
    } catch (err) {
      console.warn(
        "[WARN] failed to read cookies while waiting for login:",
        err instanceof Error ? err.message : String(err),
      );
    }
    if (elapsedMs >= options.timeoutMs) {
      return false;
    }
    options.onPoll?.(elapsedMs);
    await setTimeout(Math.min(intervalMs, options.timeoutMs - elapsedMs));
  }
}

export type SystemctlRunner = (args: readonly string[]) => Promise<number>;

const setUnitRunning = async (
  unit: string,
  running: boolean,
  run: SystemctlRunner,
): Promise<void> => {
  const action = running ? "start" : "stop";
  const code = await run(["systemctl", action, unit]);
  if (code !== 0) {
    throw new Error(`systemctl ${action} ${unit} exited with ${code}`);
  }
};

/**
 * Start or stop the on-demand noVNC unit. Throws on a non-zero exit so the
 * caller can decide whether the missing viewer is fatal.
 */
export async function setNoVncRunning(
  running: boolean,
  run: SystemctlRunner,
): Promise<void> {
  await setUnitRunning(NOVNC_UNIT, running, run);
}

export type StopNoVncUnlessReserveOwnedOptions = {
  ownerPath?: string;
  lockPath?: string;
  lock?: NoVncViewerLockOptions;
  isOwned?: (ownerPath: string) => boolean;
};

/**
 * Stop the noVNC unit unless a live reserve.ts owns it.
 *
 * The ownership check and the stop run while holding the same cross-process
 * lock that `markNoVncReserveOwner` takes. A reserve that marks ownership while
 * this call is waiting therefore either wins the lock first (this call then
 * sees the marker and does not stop) or waits until after the stop (it starts
 * the viewer only then). This closes the gap between a separate pre-check and
 * the stop, where reserve could previously mark + start a viewer we then killed.
 *
 * Resolves true only when the stop was issued. A reserve-owned viewer, or one
 * whose lock could not be acquired, resolves false so the caller keeps retrying.
 */
export const stopNoVncUnlessReserveOwned = async (
  run: SystemctlRunner,
  options: StopNoVncUnlessReserveOwnedOptions = {},
): Promise<boolean> => {
  const ownerPath = options.ownerPath ?? defaultNoVncReserveOwnerPath();
  const lockPath = options.lockPath ?? defaultNoVncViewerLockPath(ownerPath);
  const release = await acquireNoVncViewerLock(lockPath, options.lock);
  if (!release) {
    // Someone else is changing ownership (or a live process holds the lock);
    // never stop without the lock, otherwise the race window reopens.
    return false;
  }
  try {
    const isOwned =
      options.isOwned ?? ((path: string) => isNoVncReserveOwned(path));
    if (isOwned(ownerPath)) {
      return false;
    }
    await setNoVncRunning(false, run);
    return true;
  } finally {
    release();
  }
};

/**
 * Start the sign-in X display that hosts the headed comment browser (the noVNC
 * unit requires it, but the browser itself needs it before noVNC is started).
 */
export async function setLoginDisplayRunning(
  running: boolean,
  run: SystemctlRunner,
): Promise<void> {
  await setUnitRunning(LOGIN_XVFB_UNIT, running, run);
}

/**
 * Resolve the login state when both the cookie jar and the page's embedded
 * `user.isLoggedIn` are available.
 *
 * Cookies are authoritative: signing in on a new tab updates them immediately,
 * while the already-open comment tab keeps its stale embedded value until it
 * reloads. Only fall back to the embedded flag when the cookie read failed.
 */
export const resolveNiconicoLoginState = (
  cookieLoggedIn: boolean | undefined,
  embeddedLoggedIn: boolean | undefined,
): boolean => cookieLoggedIn ?? embeddedLoggedIn ?? false;

/** `systemctl` runner backed by Bun.spawn; exported for reuse and testing. */
export const runSystemctl: SystemctlRunner = async (args) => {
  const proc = Bun.spawn({
    cmd: [...args],
    stdout: "ignore",
    stderr: "ignore",
  });
  return await proc.exited;
};

/**
 * Point the process at the sign-in display. Chromium needs `DISPLAY` set before
 * launch and `reserve.ts` normally runs from a shell where it is unset. No-op in
 * headless mode, where no X server is contacted at all.
 */
export function setLoginDisplay(
  headless: boolean,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (headless) return;
  env.DISPLAY = LOGIN_DISPLAY;
}
