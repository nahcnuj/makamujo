/**
 * noVNC（表示 :11）のビューアのライフサイクル。
 *
 * サインアウトしたときだけビューアを起動し、サインインに戻ったら
 * **自分が起動した場合に限って** 止める。表示 :11（Xvfb）と常駐ブラウザは
 * 常駐側が所有するので、ここで止めるのは noVNC（x11vnc / websockify）だけ。
 * ビューアを止めてもバックグラウンドの Xvfb は動き続け、headed の常駐
 * ブラウザも生き続ける。
 *
 * 読み取り周期ごとにサインアウトを検知するため、起動試行は一定間隔に
 * 間引く（一度起動したら、サインインで止めるまで再試行しない）。
 */

import { NOVNC_URL } from "../lib/Browser/niconicoSession";

export type SignInViewerOptions = {
  /** Start the noVNC viewer. Must not stop the display or the resident browser. */
  start: () => Promise<void>;
  /** Stop only the noVNC viewer. */
  stop: () => Promise<void>;
  log?: Pick<Console, "log" | "warn">;
  now?: () => number;
  /** Minimum spacing between failed/attempted starts. */
  retryIntervalMs?: number;
  url?: string;
};

export type SignInViewer = {
  /** Called while signed out. Starts the viewer at most once per interval. */
  onSignedOut: () => Promise<void>;
  /** Called when a signed-out browser signs in again. Stops only our viewer. */
  onSignedIn: () => Promise<void>;
};

export const createSignInViewer = (
  options: SignInViewerOptions,
): SignInViewer => {
  const log = options.log ?? console;
  const now = options.now ?? (() => Date.now());
  const retryIntervalMs = options.retryIntervalMs ?? 60_000;
  const url = options.url ?? NOVNC_URL;

  let attemptedAt = Number.NEGATIVE_INFINITY;
  let running = false;

  return {
    onSignedOut: async () => {
      const at = now();
      if (running || at - attemptedAt < retryIntervalMs) {
        return;
      }
      attemptedAt = at;
      try {
        await options.start();
        running = true;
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
      // Let the next sign-out try again immediately.
      attemptedAt = Number.NEGATIVE_INFINITY;
      if (!running) {
        return;
      }
      running = false;
      try {
        await options.stop();
        log.log("[INFO] niconama comment source signed in; noVNC stopped.");
      } catch (error) {
        log.warn(
          "[WARN] failed to stop the noVNC viewer; stop it manually:",
          error instanceof Error ? error.message : String(error),
        );
      }
    },
  };
};
