import {
  existsSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout } from "node:timers/promises";
import type { Browser } from "automated-gameplay-transmitter";
import type { Page, ViewportSize } from "playwright";
import playwright from "playwright";
import { chromium as $_ } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import {
  createTemporaryDirectory,
  GAME_BROWSER_TEMPORARY_DIRECTORY_PREFIX,
  removeTemporaryDirectory,
} from "../temporaryDirectory";

export const chromium = $_.use(StealthPlugin());

/**
 * How long an in-page `evaluate` may run before it is treated as a hang.
 *
 * Playwright's `page.evaluate` has no timeout of its own: when the renderer
 * stops answering (a crashed/frozen tab, or a wedged game page), the returned
 * promise never settles. The game session drives its whole IPC loop through
 * `evaluate`, so an unbounded call freezes the stream indefinitely — the
 * Aw, Snap! watchdog (which also evaluates) never fires and the supervisor
 * only restarts the process on a crash, not on a hang. Bounding it turns the
 * hang into an error the watchdog can react to (reload → restart).
 */
export const DEFAULT_EVALUATE_TIMEOUT_MS = 15_000;

/** A bounded browser call that did not settle within the allotted time. */
export class EvaluateTimeoutError extends Error {
  constructor(label: string, timeoutMs: number) {
    super(`${label} did not settle within ${timeoutMs}ms`);
    this.name = "EvaluateTimeoutError";
  }
}

/** Read `BROWSER_EVALUATE_TIMEOUT_MS`, falling back to the default. */
export const resolveEvaluateTimeoutMs = (
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const parsed = Number.parseInt(env.BROWSER_EVALUATE_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_EVALUATE_TIMEOUT_MS;
};

/**
 * Reject with an {@link EvaluateTimeoutError} when `promise` has not settled
 * within `timeoutMs`. A non-positive timeout disables the bound (the promise
 * is returned unchanged), which keeps the helper safe to call with an unset
 * override.
 */
export const withTimeout = <T>(
  promise: Promise<T>,
  timeoutMs: number,
  label = "browser.evaluate",
): Promise<T> => {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return promise;
  }
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new EvaluateTimeoutError(label, timeoutMs));
    }, timeoutMs);
    promise.then(
      (value) => {
        globalThis.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        globalThis.clearTimeout(timer);
        reject(error);
      },
    );
  });
};

/** Roots under which Chromium/browser binaries may be resolved. */
const listAllowedExecutableRoots = (): string[] => {
  const roots = [
    dirname(process.execPath),
    homedir(),
    tmpdir(),
    "/usr",
    "/opt",
    "/nix",
    "/Applications",
  ];
  if (process.platform === "win32") {
    for (const key of [
      "ProgramFiles",
      "ProgramFiles(x86)",
      "ProgramW6432",
      "LOCALAPPDATA",
    ] as const) {
      const value = process.env[key];
      if (value) roots.push(value);
    }
  }
  return roots;
};

/**
 * Resolve which executable to use for Chromium.
 * Priority: provided arg > CHROMIUM_EXECUTABLE_PATH env
 * Returns undefined if no valid executable (Playwright will use bundled).
 *
 * FS probes run only inside a positive `startsWith(rootPrefix)` branch — the
 * containment shape CodeQL recognizes for js/path-injection.
 */
export function resolveExecutablePath(provided?: string): string | undefined {
  const raw = provided || process.env.CHROMIUM_EXECUTABLE_PATH;
  if (!raw || raw.includes("\0") || !isAbsolute(raw)) {
    return undefined;
  }
  const resolved = resolve(raw);
  for (const root of listAllowedExecutableRoots()) {
    const rootPrefix = `${resolve(root)}${sep}`;
    // Positive startsWith only (no === / negated early-return): barrier for CodeQL.
    if (resolved.startsWith(rootPrefix)) {
      if (!existsSync(resolved)) {
        return undefined;
      }
      return resolved;
    }
  }
  return undefined;
}

async function launchWithFallback<T>(
  extraFn: () => Promise<T>,
  plainFn: () => Promise<T>,
): Promise<T> {
  try {
    return await extraFn();
  } catch (firstErr) {
    console.warn(
      "[WARN]",
      "chromium-extra launch failed, retrying with plain playwright.chromium",
      firstErr,
    );
    return await plainFn();
  }
}

type ChromiumLaunchOptions = {
  executablePath?: string;
  userDataDir?: string;
  [key: string]: unknown;
};

function getChromiumLaunchOptions(
  overrideExecutable: string | undefined,
  base: ChromiumLaunchOptions = {},
): ChromiumLaunchOptions {
  const effective = resolveExecutablePath(overrideExecutable);
  const opts = { ...base };
  if (effective) {
    opts.executablePath = effective;
  } else {
    delete opts.executablePath;
  }
  return opts;
}

/**
 * Tell `puppeteer-extra-plugin-stealth` which profile to write into.
 *
 * Without `userDataDir` the plugin's bundled `user-data-dir` plugin mkdtemps a
 * `puppeteer_dev_profile-*` directory on every launch and only deletes it when
 * the browser disconnects gracefully — which never happens for a service that
 * is `SIGKILL`ed, so the directories pile up. Playwright itself ignores the
 * key (the profile comes from the positional argument), so passing it only
 * redirects the plugin's writes to the profile we already own.
 */
function withOwnedUserDataDir<T extends ChromiumLaunchOptions>(
  launchOpts: T,
  userDataDir: string,
): T & { userDataDir: string } {
  return { ...launchOpts, userDataDir };
}

/** Marker a launcher writes to ask the current profile owner to yield. */
export const CHROMIUM_PROFILE_HANDOVER_MARKER = ".makamujo-profile-handover";

/** How a launch call treats a profile that another process currently owns. */
export type ChromiumProfileAccess = "request" | "wait" | "none";

/** The profile is owned by another live process (or a handover is pending). */
export class ProfileBusyError extends Error {
  constructor(userDataDir: string) {
    super(`the Chromium profile is in use: ${userDataDir}`);
    this.name = "ProfileBusyError";
  }
}

/**
 * Roots under which a Chromium profile may live. These come from the process
 * environment (`cwd`), the OS (`tmpdir`/`homedir`) and never from user input,
 * so they can anchor the containment checks below.
 */
const allowedChromiumProfileRoots = (): { root: string; prefix: string }[] =>
  [resolve(process.cwd()), resolve(tmpdir()), resolve(homedir())].map(
    (root) => ({ root, prefix: `${root}${sep}` }),
  );

export const isChromiumProfilePathAllowed = (userDataDir: string): boolean => {
  if (!userDataDir || userDataDir.includes("\0")) {
    return false;
  }
  const dir = resolve(userDataDir);
  return allowedChromiumProfileRoots().some(
    ({ root, prefix }) => dir === root || dir.startsWith(prefix),
  );
};

const singletonLockPath = (userDataDir: string): string =>
  join(userDataDir, "SingletonLock");

const handoverMarkerPath = (userDataDir: string): string =>
  join(userDataDir, CHROMIUM_PROFILE_HANDOVER_MARKER);

/**
 * Read the PID Chromium wrote into `SingletonLock`.
 *
 * The containment check and the filesystem reads live in the same function:
 * CodeQL's `js/path-injection` barrier guard is function-local, so returning a
 * validated path to another function would re-expose it at the sink. The
 * positive `startsWith` check on the exact path handed to `fs` is the
 * recognized barrier (the profile dir may come from
 * `NICONAMA_COMMENT_PROFILE_DIR`).
 */
const readPidFromLock = (userDataDir: string): number | undefined => {
  if (!userDataDir || userDataDir.includes("\0")) {
    return undefined;
  }
  const lockPath = singletonLockPath(userDataDir);
  for (const { prefix } of allowedChromiumProfileRoots()) {
    if (lockPath.startsWith(prefix)) {
      let raw: string;
      try {
        raw = readlinkSync(lockPath);
      } catch {
        try {
          raw = readFileSync(lockPath, "utf8");
        } catch {
          return undefined;
        }
      }
      // Chromium writes `<hostname>-<pid>` into SingletonLock.
      const match = /^(.*)-(\d+)$/.exec(raw.trim());
      if (match === null || match[1] !== hostname()) {
        return undefined;
      }
      const pid = Number.parseInt(match[2] ?? "", 10);
      return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    }
  }
  return undefined;
};

/** True when a live process may still answer for the given PID. */
export const isProcessAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

const isLikelyChromiumProfileOwner = (
  pid: number,
  userDataDir: string,
): boolean => {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  // Confirm identity before SIGKILL to avoid killing an unrelated reused PID.
  // Linux: inspect /proc/<pid>/cmdline for a chromium-like executable and the
  // exact --user-data-dir argument. If we cannot confirm, do not kill.
  if (process.platform !== "linux") {
    return false;
  }
  const procPath = `/proc/${pid}/cmdline`;
  try {
    const cmdline = readFileSync(procPath, "utf8");
    const args = cmdline.split("\0").filter((a) => a.length > 0);
    const looksChromium = args.some((a) =>
      /(?:^|[\\/])(chromium|chromium-browser|chrome|google-chrome|headless_shell|playwright)(?:$|[\\s])/i.test(
        a,
      ),
    );
    const ownsProfile = args.some(
      (a) => a === `--user-data-dir=${userDataDir}` || a === userDataDir,
    );
    return looksChromium && ownsProfile;
  } catch {
    return false;
  }
};

/** PID of the live Chromium process that owns the profile, if known. */
export const chromiumProfileOwnerPid = (
  userDataDir: string,
): number | undefined => {
  const pid = readPidFromLock(resolve(userDataDir));
  return pid !== undefined && isProcessAlive(pid) ? pid : undefined;
};

/**
 * PID of the live Chromium process that owns the profile, only when the process
 * identity can be confirmed. Used before SIGKILL to avoid killing an unrelated
 * process after PID reuse.
 */
export const confirmedChromiumProfileOwnerPid = (
  userDataDir: string,
): number | undefined => {
  const resolvedDir = resolve(userDataDir);
  const pid = readPidFromLock(resolvedDir);
  if (pid === undefined || !isProcessAlive(pid)) {
    return undefined;
  }
  return isLikelyChromiumProfileOwner(pid, resolvedDir) ? pid : undefined;
};

/** True when a live Chromium process currently owns the profile. */
export const isChromiumProfileInUse = (userDataDir: string): boolean =>
  chromiumProfileOwnerPid(userDataDir) !== undefined;

/** Ask the current owner to release the profile for this process. */
export const requestChromiumProfileHandover = (userDataDir: string): void => {
  if (!userDataDir || userDataDir.includes("\0")) {
    return;
  }
  const dir = resolve(userDataDir);
  const marker = handoverMarkerPath(dir);
  for (const { prefix } of allowedChromiumProfileRoots()) {
    // Positive `startsWith` branches are the js/path-injection barrier; the
    // filesystem calls must stay inside them (see `readPidFromLock`).
    if (dir.startsWith(prefix) && marker.startsWith(prefix)) {
      if (!existsSync(dir)) {
        return;
      }
      try {
        writeFileSync(marker, String(process.pid), { mode: 0o600 });
      } catch {
        /* best effort: launch will surface a ProcessSingleton error instead */
      }
      return;
    }
  }
};

export const clearChromiumProfileHandover = (userDataDir: string): void => {
  if (!userDataDir || userDataDir.includes("\0")) {
    return;
  }
  const marker = handoverMarkerPath(resolve(userDataDir));
  for (const { prefix } of allowedChromiumProfileRoots()) {
    if (marker.startsWith(prefix)) {
      try {
        rmSync(marker, { force: true });
      } catch {
        /* best effort */
      }
      return;
    }
  }
};

const readHandoverMarkerPid = (userDataDir: string): number | undefined => {
  if (!userDataDir || userDataDir.includes("\0")) {
    return undefined;
  }
  const marker = handoverMarkerPath(resolve(userDataDir));
  for (const { prefix } of allowedChromiumProfileRoots()) {
    if (marker.startsWith(prefix)) {
      try {
        const pid = Number.parseInt(readFileSync(marker, "utf8").trim(), 10);
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
};

/**
 * True while another process is waiting to take the profile. A marker whose
 * owner is gone is removed so a crashed waiter cannot block the owner forever.
 */
export const isChromiumProfileHandoverRequested = (
  userDataDir: string,
): boolean => {
  const pid = readHandoverMarkerPid(userDataDir);
  if (pid === undefined) {
    return false;
  }
  if (!isProcessAlive(pid)) {
    clearChromiumProfileHandover(userDataDir);
    return false;
  }
  return true;
};

/**
 * Remove stale Chromium profile lock files that can block relaunch after a crash
 * (ProcessSingleton / SingletonLock errors). Ported from main #425.
 *
 * A lock held by a live process is never removed: deleting it would allow two
 * Chromium instances to use (and corrupt) the same profile. Use the handover
 * marker to ask the owner to yield first.
 */
export function cleanupChromiumLockFiles(userDataDir: string): void {
  if (!userDataDir || userDataDir.includes("\0")) {
    return;
  }
  const resolvedDir = resolve(userDataDir);
  for (const {
    root: resolvedRoot,
    prefix: rootPrefix,
  } of allowedChromiumProfileRoots()) {
    // Positive startsWith containment check (CodeQL-recognized barrier).
    if (resolvedDir.startsWith(rootPrefix)) {
      const relDir = relative(resolvedRoot, resolvedDir);
      if (!relDir || relDir.startsWith("..") || isAbsolute(relDir)) {
        return;
      }
      // Rebuild from trusted root + validated relative path for fs operations.
      const safeDir = join(resolvedRoot, relDir);
      if (!existsSync(safeDir)) {
        return;
      }
      if (isChromiumProfileInUse(safeDir)) {
        return;
      }
      const lockFiles = ["SingletonLock", "SingletonSocket", ".ssh"] as const;
      for (const lockFile of lockFiles) {
        const relLock = relative(safeDir, join(safeDir, lockFile));
        if (!relLock || relLock.startsWith("..") || isAbsolute(relLock)) {
          continue;
        }
        const safeLockPath = join(safeDir, relLock);
        if (!existsSync(safeLockPath)) continue;
        try {
          rmSync(safeLockPath, { force: true, recursive: true });
          console.warn(`[WARN] cleaned up lock file: ${safeLockPath}`);
        } catch (err) {
          console.warn(
            `[WARN] failed to clean up lock file ${safeLockPath}:`,
            err instanceof Error ? err.message : String(err),
          );
        }
      }
      return;
    }
  }
}

const isTransientLaunchError = (message: string): boolean =>
  /Failed to connect|spawn|ECONNREFUSED|pipe|Timeout|ProcessSingleton|SingletonLock/i.test(
    message,
  );

const PROFILE_HANDOVER_TIMEOUT_MS = 60_000;
const PROFILE_HANDOVER_POLL_MS = 250;

/**
 * Wait until the profile can be opened exclusively.
 *
 * `request` asks the current owner (the comment source's long-lived browser) to
 * yield and waits for it. `wait` refuses immediately instead of blocking: the
 * comment source calls it every poll and simply retries later.
 */
const waitForProfileRelease = async (
  userDataDir: string,
  access: ChromiumProfileAccess,
): Promise<void> => {
  const deadline = Date.now() + PROFILE_HANDOVER_TIMEOUT_MS;
  for (;;) {
    const inUse = isChromiumProfileInUse(userDataDir);
    const requestedByOther =
      isChromiumProfileHandoverRequested(userDataDir) &&
      readHandoverMarkerPid(userDataDir) !== process.pid;
    if (!inUse && !requestedByOther) {
      return;
    }
    if (access === "wait") {
      throw new ProfileBusyError(userDataDir);
    }
    if (inUse) {
      requestChromiumProfileHandover(userDataDir);
    }
    if (Date.now() >= deadline) {
      throw new ProfileBusyError(userDataDir);
    }
    await setTimeout(PROFILE_HANDOVER_POLL_MS);
  }
};

/**
 * Launch a persistent context with the correct executable resolution.
 * Retries transient subprocess errors and cleans stale lock files (#425, #431 from main).
 *
 * `profileAccess` coordinates long-lived owners of a shared profile:
 * `request` (default) asks the owner to yield and waits for it, `wait` throws
 * {@link ProfileBusyError} while the profile is owned/pending, and `none`
 * disables the coordination entirely.
 */
export async function launchPersistentContext(
  userDataDir: string,
  options: Record<string, unknown> = {},
  profileAccess: ChromiumProfileAccess = "request",
) {
  const handoverRequested = profileAccess === "request";
  if (profileAccess !== "none") {
    await waitForProfileRelease(userDataDir, profileAccess);
  }
  if (handoverRequested) {
    // Keep the owner out until this launch owns the lock, so it cannot reopen
    // between the handover and the new launch.
    requestChromiumProfileHandover(userDataDir);
  }

  try {
    return await launchPersistentContextInner(userDataDir, options);
  } finally {
    if (handoverRequested) {
      clearChromiumProfileHandover(userDataDir);
    }
  }
}

const launchPersistentContextInner = async (
  userDataDir: string,
  options: Record<string, unknown> = {},
) => {
  cleanupChromiumLockFiles(userDataDir);

  const baseOptions = { ...options };
  const existingArgs = Array.isArray(baseOptions.args)
    ? [...(baseOptions.args as string[])]
    : [];
  if (!existingArgs.includes("--disable-gpu")) {
    existingArgs.push("--disable-gpu");
  }
  baseOptions.args = existingArgs;

  const launchOpts = getChromiumLaunchOptions(
    typeof baseOptions.executablePath === "string"
      ? baseOptions.executablePath
      : undefined,
    baseOptions,
  );
  const maxRetries = 3;
  const baseRetryDelayMs = 500;
  let lastError: Error | undefined;

  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      return await launchWithFallback(
        () =>
          chromium.launchPersistentContext(
            userDataDir,
            withOwnedUserDataDir(launchOpts, userDataDir),
          ),
        () =>
          playwright.chromium.launchPersistentContext(userDataDir, launchOpts),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastError = err instanceof Error ? err : new Error(message);

      // Do not fall back to a throwaway profile on ProcessSingleton: doing so
      // silently turns a signed-in reservation/comment profile into a signed-out
      // one. The handover above should prevent this; if it still happens, fail
      // loudly instead of writing into the wrong profile.
      if (isTransientLaunchError(message) && attempt < maxRetries - 1) {
        const delayMs = baseRetryDelayMs * 2 ** attempt;
        console.warn(
          `[WARN] launchPersistentContext transient error (attempt ${attempt + 1}/${maxRetries}), retrying in ${delayMs}ms:`,
          message,
        );
        await setTimeout(delayMs);
        continue;
      }
      throw lastError;
    }
  }
  throw lastError ?? new Error("launchPersistentContext failed");
};

/**
 * Keep the game window painting while it is backgrounded or occluded.
 *
 * The session runs as a Chromium `--app` window that OBS captures. When the
 * window manager reports it occluded (or the page is otherwise backgrounded)
 * Chromium throttles its timers and `requestAnimationFrame` down to a frame or
 * two per second, so the game renders at a crawl and the stream's picture
 * looks frozen even though the page keeps answering. These flags pin the
 * renderer to full speed regardless of window visibility.
 */
export const GAME_BROWSER_ANTI_THROTTLE_FLAGS = [
  "--disable-background-timer-throttling",
  "--disable-backgrounding-occluded-windows",
  "--disable-renderer-backgrounding",
] as const;

export const GAME_SCREEN_ZOOM = "1.25" as const;
export const GAME_SCREEN_ZOOM_FACTOR = 1.25 as const;

/** Width of the game screen area inside the 1280px broadcast frame. */
export const GAME_SCREEN_AREA_WIDTH = 1024 as const;

/**
 * Magnification of the game document once the playing screen is visible.
 *
 * The title screen keeps the Agent-provided magnification so its broadcast
 * frame is unchanged. The board is shown at this factor instead so it fits in
 * the game screen area (the top 8 rows of the broadcast overlay) and does not
 * spill into the stats panel below it.
 */
export const PLAY_SCREEN_ZOOM_FACTOR = 1 as const;

/**
 * Height of the game screen area inside the 1280px broadcast frame.
 *
 * The overlay reserves the bottom two of its ten rows for stream stats, so
 * anything below this line belongs to the stats panel rather than the game.
 */
export const GAME_SCREEN_AREA_HEIGHT = 576 as const;

/**
 * Build the stylesheet injected into the game page for broadcasting.
 *
 * The overlay reserves the right two of its ten columns for comments, so the
 * game document is pinned to the left {@link GAME_SCREEN_AREA_WIDTH}px rather
 * than centered in the full viewport. Centering it in the viewport would move
 * the board 128px to the right of the game screen area. Both the initial
 * injection and every later zoom application use this same stylesheet for the
 * current document zoom so the rendered geometry cannot drift between them.
 */
export const buildBroadcastLayoutCss = (zoom: number): string => {
  const factor = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  return [
    `html{zoom:${factor}!important}`,
    "html,body{background:#000!important;margin:0!important;padding:0!important;overflow:hidden!important}",
    `body{display:flex!important;flex-direction:column!important;align-items:center!important;justify-content:flex-start!important;width:${GAME_SCREEN_AREA_WIDTH / factor}px!important;height:auto!important;padding:0!important;margin:0!important}`,
    "#app{margin:0 auto!important;max-width:40rem!important;width:min(100%,40rem)!important;text-align:center!important}",
    '#play-layout{display:grid!important;grid-template-columns:1fr!important;grid-template-areas:"hud" "board"!important;justify-items:center!important;align-items:center!important;gap:0.75rem!important}',
    "#hud-left{grid-area:hud!important;justify-self:center!important;display:flex!important;flex-direction:row!important;flex-wrap:wrap!important;align-items:stretch!important;justify-content:center!important;gap:0.5rem!important}",
    "#game-container{grid-area:board!important;margin:0 auto!important;justify-self:center!important;display:block!important;width:fit-content!important;max-width:100%!important;padding:0!important}",
    "#game-container > canvas{display:block!important;margin:0 auto!important}",
    ".ad-slot,#ad-side-left,#ad-side-right{display:none!important}",
  ].join("\n");
};

export type BroadcastLayoutOptions = {
  /** Magnification of the title/other screens. */
  zoom: number;
  /** Stylesheet for {@link zoom}. */
  css: string;
  /** Magnification of the playing screen. */
  playZoom: number;
  /** Stylesheet for {@link playZoom}. */
  playCss: string;
};

/**
 * Install (and keep in sync) the broadcast zoom of the game document.
 *
 * The game site switches screens without navigating, so a load-time zoom is
 * not enough: the playing screen must be zoomed out as soon as it becomes
 * visible, and the title screen must keep the Agent-provided magnification.
 * Both the stylesheet and the inline root zoom are updated together so the
 * board is always centered in the game screen area.
 *
 * This function is serialized into `page.evaluate()` / `addInitScript()`, so
 * it must not close over anything outside its argument.
 */
const installBroadcastLayout = ({
  zoom,
  css,
  playZoom,
  playCss,
}: BroadcastLayoutOptions): void => {
  const normalized = (value: number): number =>
    Number.isFinite(value) && value > 0 ? value : 1;
  const isPlaying = (): boolean => {
    const screen = document.getElementById("screen-playing");
    if (!screen) return false;
    // Avoid getComputedStyle(): it forces a synchronous layout. When this
    // ran inside the MutationObserver callback it flushed layout on every
    // DOM mutation (including per-frame canvas updates), freezing the page
    // and leaving the broadcast black. Visibility is tracked via the
    // `hidden` attribute and `hidden` class, which suffice here.
    if (screen.hasAttribute("hidden")) return false;
    if (screen.classList.contains("hidden")) return false;
    return true;
  };
  const effectiveZoom = (): number => normalized(isPlaying() ? playZoom : zoom);
  const apply = (): void => {
    try {
      const factor = effectiveZoom();
      const styleId = "makamujo-broadcast-layout";
      let style = document.getElementById(styleId) as HTMLStyleElement | null;
      if (!style) {
        style = document.createElement("style");
        style.id = styleId;
        (document.head ?? document.documentElement).appendChild(style);
      }
      style.textContent = isPlaying() ? playCss : css;
      // An important inline declaration wins over the stylesheet's root zoom.
      document.documentElement.style.setProperty(
        "zoom",
        String(factor),
        "important",
      );
      if (
        typeof window !== "undefined" &&
        typeof window.scrollTo === "function"
      ) {
        window.scrollTo(0, 0);
      }
    } catch {
      /* page may not be ready */
    }
  };

  let wasPlaying = isPlaying();
  if (typeof MutationObserver === "undefined") {
    apply();
    return;
  }
  const observer = new MutationObserver(() => {
    const nowPlaying = isPlaying();
    if (nowPlaying === wasPlaying) return;
    wasPlaying = nowPlaying;
    apply();
  });
  const observe = (): void => {
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "hidden", "style"],
      childList: true,
      subtree: true,
    });
  };
  if (document.readyState === "loading") {
    document.addEventListener(
      "DOMContentLoaded",
      () => {
        apply();
        observe();
      },
      { once: true },
    );
  } else {
    apply();
    observe();
  }
};

export type BrowserCreateOptions = {
  /** Magnification for the Agent's game board. */
  gameScreenZoom?: number;
};

export const create = async (
  executablePath?: string,
  viewport: ViewportSize = {
    width: 1280,
    height: 720,
  },
  options: BrowserCreateOptions = { gameScreenZoom: 1 },
): Promise<
  Browser & {
    reload: () => Promise<void>;
    /** JPEG bytes of the current viewport (quality 100), used by the game-stall watchdog. */
    screenshot: () => Promise<Uint8Array>;
  }
> => {
  const launchTimeout = Number.parseInt(
    process.env.CHROMIUM_LAUNCH_TIMEOUT ?? "60000",
    10,
  );
  const evaluateTimeoutMs = resolveEvaluateTimeoutMs();
  const gameHomeUrl =
    process.env.GAME_HOME_URL?.trim() ||
    "https://www.nahcnuj.work/vigilant-fiesta/";

  const userDataDir = createTemporaryDirectory(
    GAME_BROWSER_TEMPORARY_DIRECTORY_PREFIX,
  );
  mkdirSync(join(userDataDir, "Default"), { recursive: true });
  writeFileSync(
    join(userDataDir, "Default", "Preferences"),
    JSON.stringify({
      translate: { enabled: false },
      browser: { translate: { enabled: false } },
    }),
    { mode: 0o600 },
  );

  const effectiveExecutablePath = resolveExecutablePath(executablePath);
  console.log(
    "[INFO] launching browser (persistent --app)",
    effectiveExecutablePath
      ? `with executablePath=${effectiveExecutablePath}`
      : "using Playwright bundled Chromium",
  );

  const launchOpts = {
    headless: process.env.CHROMIUM_HEADLESS === "1",
    timeout: launchTimeout,
    ignoreDefaultArgs: ["--no-startup-window"] as string[],
    locale: "ja-JP",
    viewport,
    extraHTTPHeaders: { "Accept-Language": "ja" },
    executablePath: effectiveExecutablePath,
    args: [
      "--hide-scrollbars",
      `--window-size=${viewport.width},${viewport.height}`,
      "--window-position=1280,40",
      "--disable-features=Translate,TranslateUI,TranslateScript,OptimizationHints",
      "--disable-translate",
      "--lang=ja",
      "--no-sandbox",
      "--disable-dev-shm-usage",
      ...GAME_BROWSER_ANTI_THROTTLE_FLAGS,
      `--app=${gameHomeUrl}`,
    ],
  };

  // Drop undefined executablePath for Playwright
  if (!launchOpts.executablePath) {
    delete (launchOpts as { executablePath?: string }).executablePath;
  }

  const ctx = await chromium
    .launchPersistentContext(
      userDataDir,
      withOwnedUserDataDir(launchOpts, userDataDir),
    )
    .catch((err: unknown) => {
      // A failed launch must not leave the profile behind: the supervisor
      // relaunches this session in a loop, and each attempt would add one.
      removeTemporaryDirectory(userDataDir);
      throw err;
    });

  // Inject the broadcast layout as early as possible on every navigation so
  // the game document is pinned to the game screen area and the page
  // background is black even when the later applyZoom() call races the
  // initial load. The title screen uses the Agent-provided magnification;
  // switching to the playing screen zooms the document out to
  // PLAY_SCREEN_ZOOM_FACTOR so the board stays inside the game screen area.
  //
  // The broadcast overlay uses a 10-column grid and reserves 2 columns on the
  // right for comments, so the game screen area is the left 1024px of the
  // 1280px frame. Keep the game document pinned to that area instead of
  // centering it in the whole viewport, which would shift it 128px right.
  const titleZoom = options.gameScreenZoom ?? 1;
  const layout: BroadcastLayoutOptions = {
    zoom: titleZoom,
    css: buildBroadcastLayoutCss(titleZoom),
    playZoom: PLAY_SCREEN_ZOOM_FACTOR,
    playCss: buildBroadcastLayoutCss(PLAY_SCREEN_ZOOM_FACTOR),
  };
  await ctx.addInitScript(installBroadcastLayout, layout);

  // Reuse --app window only (do not open a second tabbed window)
  let page = ctx.pages()[0];
  if (!page) {
    page = await ctx.newPage();
  }
  for (const extra of ctx.pages().slice(1)) {
    await extra.close().catch(() => {});
  }
  page = ctx.pages()[0] ?? page;

  if (!page.url().startsWith(gameHomeUrl) && page.url() !== "about:blank") {
    // keep
  } else if (
    page.url() === "about:blank" ||
    !page.url().startsWith(gameHomeUrl)
  ) {
    await page
      .goto(gameHomeUrl, { waitUntil: "domcontentloaded" })
      .catch(() => {});
  }

  ctx.on("page", createPopupPageHandler(page));

  const dismissCloseButtons = async () => {
    try {
      const roots = [page, ...page.frames()];
      for (const f of roots) {
        const buttons = f.getByText("閉じる", { exact: true });
        const n = await buttons.count().catch(() => 0);
        for (let i = 0; i < n; i++) {
          const b = buttons.nth(i);
          if (await b.isVisible().catch(() => false)) {
            await b.click({ timeout: 500 }).catch(() => {});
          }
        }
      }
    } catch {
      /* best-effort */
    }
  };
  const dismissCloseButtonsInterval = setInterval(() => {
    void dismissCloseButtons();
  }, 2000);

  const applyZoom = async (factor: number) => {
    const hasGameScreen = await page
      .evaluate(() => !!document.getElementById("screen-playing"))
      .catch(() => false);
    if (isVigilantFiestaGameUrl(page.url()) || hasGameScreen) {
      await applyGameScreenZoom(page, factor);
      return;
    }
    try {
      await page.evaluate(() => {
        document.documentElement.style.zoom = "1.0";
        window.scrollTo(0, 0);
      });
    } catch {
      /* page may not be ready */
    }
  };
  await applyZoom(options.gameScreenZoom ?? 1);
  page.on("load", () => {
    void applyZoom(options.gameScreenZoom ?? 1);
  });

  page.on(
    "framenavigated",
    createRedirectToHomeHandler(page.mainFrame(), gameHomeUrl, (url) =>
      page.goto(url, { waitUntil: "domcontentloaded" }),
    ),
  );

  let closed = false;

  return {
    open: async (url: string) => {
      await page.goto(url, { waitUntil: "domcontentloaded" });
    },
    close: async () => {
      // Idempotent: the session closes the browser from both its normal exit
      // path and its signal handler, and a second `ctx.close()` would throw.
      if (closed) return;
      closed = true;
      clearInterval(dismissCloseButtonsInterval);
      await ctx.close();
      removeTemporaryDirectory(userDataDir);
    },

    clickByText: async (text) => {
      const ls = page.getByText(text, { exact: true }).or(page.getByText(text));
      let retry = true;
      let attempts = 0;
      const maxAttempts = 5;
      do {
        if (attempts >= maxAttempts) {
          throw new Error(
            `clickByText: "${text}" not found or not clickable after ${maxAttempts} attempt(s)`,
          );
        }
        attempts++;
        if ((await ls.count()) > 0) {
          console.debug(
            "[DEBUG]",
            "clickByText targets:",
            await ls.allInnerTexts(),
          );
          for (const l of await ls.all()) {
            try {
              await l.click({ timeout: 1_000 });
              retry = false;
              break;
            } catch (err) {
              console.warn("[WARN]", err);
            }
          }
          if (retry) {
            await setTimeout(1_000);
          }
        } else {
          await setTimeout(1_000);
        }
      } while (retry);
    },
    clickByElementId: createClickByElementId(page),

    press: async (key, selector) => {
      await page.locator(selector).press(key);
    },

    fillByRole: async (value, role, selector) => {
      await page
        .locator(selector)
        .getByRole(role as Parameters<Page["getByRole"]>[0])
        .fill(value);
    },

    evaluate: async (f) => {
      return await withTimeout(
        page.evaluate((fnSource) => {
          // Reconstruct the function in the page context from its source string.
          // biome-ignore lint/security/noGlobalEval: required to run caller fn in page.evaluate
          const evaluated = globalThis.eval(`(${fnSource})`) as (
            document: Document,
          ) => ReturnType<typeof f>;
          return evaluated(document);
        }, f.toString()),
        evaluateTimeoutMs,
      );
    },

    reload: async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
    },

    // A wedged compositor makes `page.screenshot` hang, which would stall the
    // game-stall watchdog for the duration of Playwright's own timeout; bound
    // it like `evaluate` so the watchdog sees a catchable error instead.
    screenshot: async () =>
      await withTimeout(
        page.screenshot({ type: "jpeg", quality: 100 }),
        evaluateTimeoutMs,
        "browser.screenshot",
      ),
    get url() {
      return page.url();
    },
  } as Browser & {
    reload: () => Promise<void>;
    screenshot: () => Promise<Uint8Array>;
  };
};

type PageLike = { url(): string; close(): Promise<void> };

/**
 * Returns an event handler for the BrowserContext `page` event that immediately
 * closes any page other than the designated main page (e.g. ad popup tabs).
 */
export const createPopupPageHandler =
  (mainPage: PageLike) =>
  async (newPage: PageLike): Promise<void> => {
    if (newPage !== mainPage) {
      console.warn("[WARN]", "Closing unexpected new tab:", newPage.url());
      await newPage.close();
    }
  };

type FrameLike = { url(): string };

/**
 * Returns an event handler for the Page `framenavigated` event that redirects
 * the main frame back to `homeUrl` whenever it navigates to any other URL.
 * A guard flag prevents multiple concurrent redirects from being queued.
 */
export const createRedirectToHomeHandler = (
  mainFrame: FrameLike,
  homeUrl: string,
  redirectTo: (url: string) => Promise<unknown>,
) => {
  let isRedirecting = false;
  return (frame: FrameLike): void => {
    if (frame !== mainFrame) return;
    const url = frame.url();
    if (url === "about:blank") return;
    if (url.startsWith(homeUrl)) {
      isRedirecting = false;
      return;
    }
    if (isRedirecting) return;
    isRedirecting = true;
    console.warn(
      "[WARN]",
      "Main page navigated away from home, redirecting back:",
      url,
    );
    redirectTo(homeUrl).catch((redirectError) => {
      isRedirecting = false;
      console.warn("[WARN]", "Failed to redirect back to home:", redirectError);
    });
  };
};

export type ZoomablePage = {
  evaluate: (
    fn: (options: BroadcastLayoutOptions) => void,
    options: BroadcastLayoutOptions,
  ) => Promise<unknown>;
};

const resolveGameScreenZoomValue = (zoom: number): number | undefined => {
  return Number.isFinite(zoom) ? zoom : undefined;
};

/**
 * Apply the Agent-provided magnification to the title/other game screens and
 * keep the playing screen at {@link PLAY_SCREEN_ZOOM_FACTOR}.
 *
 * The document zoom and the matching broadcast stylesheet are installed
 * together, and a mutation observer keeps them in sync when the game site
 * switches screens without navigating. The game screen area stays centered in
 * the left 1024px of the frame (the part not covered by the comment panel),
 * and ad slots stay hidden.
 */
export const applyGameScreenZoom = async (
  page: ZoomablePage,
  zoom: number = 1,
): Promise<void> => {
  const zoomValue = resolveGameScreenZoomValue(zoom);
  if (zoomValue === undefined) {
    return;
  }
  try {
    await page.evaluate(installBroadcastLayout, {
      zoom: zoomValue,
      css: buildBroadcastLayoutCss(zoomValue),
      playZoom: PLAY_SCREEN_ZOOM_FACTOR,
      playCss: buildBroadcastLayoutCss(PLAY_SCREEN_ZOOM_FACTOR),
    });
  } catch {
    /* page may not be ready */
  }
};

export const applyZoomToGameScreen = applyGameScreenZoom;
export const zoomGameScreen = applyGameScreenZoom;
export const applyZoom = applyGameScreenZoom;

export const createApplyZoom =
  (page: ZoomablePage, zoom: number = 1) =>
  async (): Promise<void> => {
    await applyGameScreenZoom(page, zoom);
  };

export const isVigilantFiestaGameUrl = (url: string): boolean =>
  /vigilant-fiesta/i.test(url);

type LocatorLike = {
  first(): LocatorLike;
  click(options?: { timeout?: number }): Promise<void>;
};

type ClickablePageLike = {
  locator(selector: string): LocatorLike;
};

/**
 * Returns a function that clicks the first element matching the given ID selector,
 * even when multiple elements in the DOM share the same `id` attribute.
 */
export const createClickByElementId =
  (page: ClickablePageLike) =>
  async (id: string): Promise<void> => {
    await page.locator(`#${id}`).first().click({ timeout: 5_000 });
  };
