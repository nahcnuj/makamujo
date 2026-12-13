/**
 * noVNC（表示 :11）のビューアのライフサイクル。
 *
 * サインアウトしたときだけビューアを起動し、サインインに戻ったら
 * **このビューアが reserve に所有されていないときだけ** 止める。表示 :11
 * （Xvfb）と常駐ブラウザは常駐側が所有するので、ここで止めるのは noVNC
 * （x11vnc / websockify）だけ。ビューアを止めてもバックグラウンドの Xvfb は
 * 動き続け、headed の常駐ブラウザも生き続ける。
 *
 * 読み取り周期ごとにサインアウトを検知するため、起動/停止は一定間隔に
 * 間引く。起動は冪等なので、reserve が終了してビューアを止めた後でも
 * signed-out 中なら次の試行で戻す。signed-in 中に停止が失敗した場合も再試行する。
 */

import { NOVNC_URL } from "../lib/Browser/niconicoSession";

export type SignInViewerOptions = {
  /** Start the noVNC viewer. Must not stop the display or the resident browser. */
  start: () => Promise<void>;
  /** Stop only the noVNC viewer. */
  stop: () => Promise<void>;
  /**
   * Atomically stop the viewer unless another actor owns it, returning false
   * when it was left running because ownership appeared after the coarse check.
   * When supplied, this replaces the `stop` fallback for the signed-in path.
   */
  stopIfUnowned?: () => Promise<boolean>;
  /** True while another actor (reserve.ts) owns the viewer; do not stop it then. */
  isOwnedByOther?: () => boolean | Promise<boolean>;
  log?: Pick<Console, "log" | "warn">;
  now?: () => number;
  /** Minimum spacing between start/stop attempts. */
  retryIntervalMs?: number;
  url?: string;
};

export type SignInViewer = {
  /** Called while signed out. Starts the viewer (throttled, idempotent). */
  onSignedOut: () => Promise<void>;
  /** Called while signed in. Stops the viewer unless another owner uses it. */
  onSignedIn: () => Promise<void>;
};

export const createSignInViewer = (
  options: SignInViewerOptions,
): SignInViewer => {
  const log = options.log ?? console;
  const now = options.now ?? (() => Date.now());
  const retryIntervalMs = options.retryIntervalMs ?? 60_000;
  const url = options.url ?? NOVNC_URL;
  const isOwnedByOther = options.isOwnedByOther ?? (() => false);

  // desired state is represented by control flow (signed-out calls start, signed-in calls stop)
  let startAttemptedAt = Number.NEGATIVE_INFINITY;
  let stopAttemptedAt = Number.NEGATIVE_INFINITY;
  // True once we have started a viewer that may still be running. Used to avoid
  // stopping a viewer we never started; cleared only after a confirmed stop.
  let mayBeRunning = false;

  return {
    onSignedOut: async () => {
      // Allow a fresh stop attempt on the next sign-in transition.
      stopAttemptedAt = Number.NEGATIVE_INFINITY;
      if (await isOwnedByOther()) {
        // reserve.ts is showing the sign-in display itself; don't fight it.
        // Remember it exists so we can stop it after reserve releases ownership.
        mayBeRunning = true;
        return;
      }
      const at = now();
      if (at - startAttemptedAt < retryIntervalMs) {
        return;
      }
      startAttemptedAt = at;
      try {
        await options.start();
        mayBeRunning = true;
        log.warn(
          `[WARN] niconama comment source is signed out; open ${url} through an SSH tunnel and sign in in a new tab. The comment tab stays open.`,
        );
      } catch (error) {
        log.warn(
          "[WARN] failed to prepare the noVNC sign-in display:",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
    onSignedIn: async () => {
      // Next sign-out should be able to start immediately.
      startAttemptedAt = Number.NEGATIVE_INFINITY;
      if (!mayBeRunning) {
        return;
      }
      if (await isOwnedByOther()) {
        // reserve.ts is actively using the viewer (e.g. human signed in while
        // reserve was running). Never stop it out from under reserve.
        return;
      }
      const at = now();
      if (at - stopAttemptedAt < retryIntervalMs) {
        return;
      }
      stopAttemptedAt = at;
      try {
        if (options.stopIfUnowned) {
          // Re-check ownership atomically with the stop. Reserve may have marked
          // the viewer after our coarse check above; if so, leave it running and
          // retry after it releases ownership.
          if (!(await options.stopIfUnowned())) {
            return;
          }
        } else {
          await options.stop();
        }
        mayBeRunning = false;
        log.log("[INFO] niconama comment source signed in; noVNC stopped.");
      } catch (error) {
        // Keep mayBeRunning so a later signed-in poll retries the stop.
        log.warn(
          "[WARN] failed to stop the noVNC viewer; will retry:",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
};
