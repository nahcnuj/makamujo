/**
 * コメント・番組情報の供給源。`index.ts` からブラウザの配線とログ制御を追い出す。
 *
 * ページは一度だけ開き、以降は開いたままコメント一覧と埋め込み番組情報を
 * 読み直す（ページ自身が WebSocket で更新するため）。読み取りに失敗しても
 * 開いたページは捨てず、取得済みのカーソルも動かさない（統計取得と同じ契約）。
 * 作り直すのは `isAlive()` が false（実体が落ちた）か、`open` に失敗したときだけ。
 *
 * 番組が終了 / オフライン表示の間は、一定間隔でページを開き直して次枠を待つ。
 * 再起動直後の最初の読み取りでは画面に残っている過去コメントを処理しない
 * （学習・発話の二重実行を防ぐ）。カーソルは呼び出し側が `var/` へ永続化する。
 */

import type { AgentComment } from "automated-gameplay-transmitter";
import type { WatchPageProgram } from "../lib/domain/broadcasting/watchPageProgram";
import { watchPageProgramKey } from "../lib/domain/broadcasting/watchPageProgram";
import {
  advanceCommentCursor,
  type CommentCursor,
  EMPTY_COMMENT_CURSOR,
  toWatchPageAgentComments,
} from "../lib/domain/comments/watchPageComments";
import {
  type CommentPageBrowser,
  DEFAULT_NICONAMA_COMMENT_READ_INTERVAL_MS,
  NICONAMA_OFFLINE_RELOAD_INTERVAL_MS,
} from "./commentPageBrowser";
import { DEFAULT_NICONAMA_WATCH_PAGE_URL } from "./watchPageBrowser";

export type NiconamaCommentSourceOptions = {
  /** 差し替え口。省略時は Chromium で実ページを読む。 */
  createBrowser?: () => Promise<CommentPageBrowser>;
  watchPageUrl?: string;
  readIntervalMs?: number;
  offlineReloadIntervalMs?: number;
  /** true なら何もせず何もしない。 */
  disabled?: boolean;
  env?: Record<string, string | undefined>;
  log?: Pick<Console, "log" | "warn" | "error">;
  /** 永続化済みカーソル。省略時は空（起動直後扱い）。 */
  loadCursor?: () => CommentCursor;
  /** カーソルが進んだときに呼ぶ。 */
  saveCursor?: (cursor: CommentCursor) => void;
  /** 新着コメント。既存の `CommentApplicationService.listen` へ渡す形。 */
  onComments: (comments: AgentComment[], program: WatchPageProgram) => void;
  /** 番組情報の変化。オフラインは `isLive=false` の番組。読めないときは呼ばない。 */
  onProgram?: (program: WatchPageProgram | undefined) => void;
  /** テスト用。 */
  now?: () => number;
};

export type NiconamaCommentSource = {
  /** 1 回目の採取まで解決する。開始に失敗しても reject しない。 */
  ready: Promise<void>;
  /** 1 回だけ採取する。 */
  readOnce: () => Promise<void>;
  stop: () => Promise<void>;
};

const parseInterval = (raw: string | undefined, fallback: number): number => {
  if (raw === undefined) {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

/** 同じ失敗のログを連打しないための簡易スロットル。 */
const createFailureLogger = (
  warn: (...args: unknown[]) => void,
  message: string,
) => {
  let count = 0;
  return (error: unknown) => {
    count += 1;
    if (count !== 1 && count % 10 !== 0) {
      return;
    }
    warn(
      `${message} (${count} times):`,
      error instanceof Error ? error.message : String(error),
    );
  };
};

const programSignature = (program: WatchPageProgram): string =>
  [
    watchPageProgramKey(program),
    program.isLive ? "live" : "offline",
    program.title,
    program.url,
    program.startTime ?? "",
  ].join("|");

export const startNiconamaCommentSource = (
  options: NiconamaCommentSourceOptions,
): NiconamaCommentSource => {
  const env = options.env ?? process.env;
  const log = options.log ?? console;
  const now = options.now ?? (() => Date.now());
  const disabled =
    options.disabled ??
    (env.NICONAMA_COMMENT_SOURCE_DISABLED === "1" ||
      env.NICONAMA_WATCH_PAGE_DISABLED === "1");

  if (disabled) {
    log.log(
      "[INFO] niconama comment source is disabled; comments stay on the PUT route",
    );
    return {
      ready: Promise.resolve(),
      readOnce: async () => {},
      stop: async () => {},
    };
  }

  const watchPageUrl =
    options.watchPageUrl ??
    env.NICONAMA_WATCH_PAGE_URL?.trim() ??
    DEFAULT_NICONAMA_WATCH_PAGE_URL;
  const readIntervalMs = parseInterval(
    env.NICONAMA_COMMENT_READ_INTERVAL_MS,
    options.readIntervalMs ?? DEFAULT_NICONAMA_COMMENT_READ_INTERVAL_MS,
  );
  const offlineReloadIntervalMs = parseInterval(
    env.NICONAMA_COMMENT_OFFLINE_RELOAD_INTERVAL_MS,
    options.offlineReloadIntervalMs ?? NICONAMA_OFFLINE_RELOAD_INTERVAL_MS,
  );
  const reportFailure = createFailureLogger(
    (...args) => log.warn(...args),
    "[WARN] failed to read comments from the niconama watch page",
  );

  let stopped = false;
  let reading = false;
  let browser: CommentPageBrowser | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let cursor = options.loadCursor?.() ?? { ...EMPTY_COMMENT_CURSOR };
  let lastProgramSignature: string | undefined;
  let lastOpenAt = 0;
  let signedIn: boolean | undefined;

  const createChromiumBrowser = async (): Promise<CommentPageBrowser> =>
    options.createBrowser
      ? await options.createBrowser()
      : await (
          await import("./chromiumCommentPageBrowser")
        ).createChromiumCommentPageBrowser();

  const ensureAliveBrowser = async (): Promise<CommentPageBrowser> => {
    if (browser?.isAlive()) {
      return browser;
    }
    await browser?.discard();
    const created = await createChromiumBrowser();
    browser = created;
    try {
      await created.open(watchPageUrl);
      lastOpenAt = now();
    } catch (error) {
      await created.discard();
      browser = undefined;
      throw error;
    }
    return created;
  };

  const reportProgram = (program: WatchPageProgram | undefined): void => {
    const signature =
      program === undefined ? "offline" : programSignature(program);
    if (signature === lastProgramSignature) {
      return;
    }
    lastProgramSignature = signature;
    options.onProgram?.(program);
  };

  const reloadWhenStale = async (
    current: CommentPageBrowser,
  ): Promise<void> => {
    if (now() - lastOpenAt < offlineReloadIntervalMs) {
      return;
    }
    lastOpenAt = now();
    log.log(
      `[INFO] the watch page has no live program; reopening it to wait for the next one: ${watchPageUrl}`,
    );
    try {
      await current.open(watchPageUrl);
    } catch (error) {
      // 開き直しに失敗してもブラウザは生かしておく。次の周期でまた試す。
      reportFailure(error);
    }
  };

  const readOnce = async (): Promise<void> => {
    if (reading || stopped) {
      return;
    }
    reading = true;
    try {
      const current = await ensureAliveBrowser();
      const result = await current.read();

      if (result.isLoggedIn !== signedIn) {
        signedIn = result.isLoggedIn;
        if (signedIn) {
          log.log("[INFO] niconama comment source is signed in");
        } else {
          log.warn(
            "[WARN] niconama comment source is signed out; reading comments as a guest until a human signs in on noVNC (display :11)",
          );
        }
      }

      if (!result.readable) {
        // ログインページ / エラーページ / JS 実行前。番組情報をオフラインへ
        // 落とさない（読めなかっただけかもしれない）。開き直しは間隔を置く。
        reportFailure(
          new Error(
            `the niconama watch page is not readable (url=${result.pageUrl}, title=${JSON.stringify(result.pageTitle)})`,
          ),
        );
        await reloadWhenStale(current);
        return;
      }

      const program = result.program;
      if (program === undefined) {
        // 埋め込み番組情報が一時的に読めないだけかもしれない。取得済みの
        // 番組状態を空にしない（統計取得の契約と同じ）。開き直しは間隔を置く。
        reportFailure(
          new Error(
            `the niconama watch page has no program info (url=${result.pageUrl})`,
          ),
        );
        await reloadWhenStale(current);
        return;
      }

      reportProgram(program);
      if (!program.isLive) {
        // 終了直後のページに残っているコメントは新着ではない。次枠を待つ。
        await reloadWhenStale(current);
        return;
      }

      const programId = watchPageProgramKey(program);
      // 起動直後に番組だけ見えてコメント一覧がまだ描画されていない場合、
      // 空カーソルを確定すると次回読み取りで過去コメントを新着扱いしてしまう。
      // 一覧が見えるまでカーソル確定を遅らせる（一覧が空のまま観測できた場合は除く）。
      if (
        cursor.programId !== programId &&
        !result.hasCommentTable &&
        result.comments.length === 0
      ) {
        return;
      }

      const advanced = advanceCommentCursor({
        programId,
        comments: result.comments,
        cursor,
        ignoreBacklog: false,
      });
      cursor = advanced.cursor;

      if (advanced.selected.length > 0) {
        options.onComments(
          toWatchPageAgentComments(advanced.selected, program),
          program,
        );
      }
      if (advanced.cursorChanged || advanced.selected.length > 0) {
        options.saveCursor?.(cursor);
      }
    } catch (error) {
      // 読み取りに失敗しても開いたページとカーソルはそのまま。次の周期で
      // 同じページを読み直す。
      reportFailure(error);
    } finally {
      reading = false;
    }
  };

  const run = async () => {
    try {
      log.log(`[INFO] niconama comment source started: ${watchPageUrl}`);
      await readOnce();
      if (!stopped) {
        timer = setInterval(() => {
          void readOnce();
        }, readIntervalMs);
      }
    } catch (error) {
      log.error(
        "[ERROR] failed to start the niconama comment source:",
        error instanceof Error ? (error.stack ?? error.message) : String(error),
      );
    }
  };

  return {
    ready: run(),
    readOnce,
    stop: async () => {
      stopped = true;
      if (timer !== undefined) {
        clearInterval(timer);
        timer = undefined;
      }
      const current = browser;
      browser = undefined;
      await current?.discard();
    },
  };
};
