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
import { withTimeout } from "../lib/Browser/chromium";
import type { WatchPageProgram } from "../lib/domain/broadcasting/watchPageProgram";
import { watchPageProgramKey } from "../lib/domain/broadcasting/watchPageProgram";
import {
  advanceCommentCursor,
  type CommentCursor,
  EMPTY_COMMENT_CURSOR,
  isKnownWatchPageCommentType,
  toWatchPageAgentComments,
} from "../lib/domain/comments/watchPageComments";
import {
  type CommentPageBrowser,
  DEFAULT_NICONAMA_COMMENT_READ_INTERVAL_MS,
  NICONAMA_OFFLINE_RELOAD_INTERVAL_MS,
} from "./commentPageBrowser";
import { DEFAULT_NICONAMA_WATCH_PAGE_URL } from "./watchPageBrowser";

/**
 * コメント取得は `NICONAMA_COMMENT_SOURCE_ENABLED=1` のときだけ有効にする。
 * 本番 systemd unit で有効化する（デプロイ後に実放送で確認する）。ロールバック
 * は env を外して再デプロイ。統計と同じ `NICONAMA_WATCH_PAGE_DISABLED=1` でも無効。
 */
export const isNiconamaCommentSourceEnabled = (
  env: Record<string, string | undefined> = process.env,
): boolean =>
  env.NICONAMA_COMMENT_SOURCE_ENABLED === "1" &&
  env.NICONAMA_WATCH_PAGE_DISABLED !== "1";

export type NiconamaCommentSourceOptions = {
  /** 差し替え口。省略時は Chromium で実ページを読む。 */
  createBrowser?: () => Promise<CommentPageBrowser>;
  watchPageUrl?: string;
  readIntervalMs?: number;
  offlineReloadIntervalMs?: number;
  /** 明示的な有効化（テスト / 呼び出し側で env を介さず有効にする）。 */
  enabled?: boolean;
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
  /**
   * サインアウトを検知したとき（毎周期）。呼び出し側は noVNC（表示 :11）を
   * 用意して、常駐ブラウザの新しいタブで再ログインできるようにする。
   */
  onSignedOut?: () => void | Promise<void>;
  /**
   * サインイン中の各読み取りで呼ばれる（毎周期）。呼び出し側はサインイン用に
   * 起動した noVNC ビューアが残っていれば止める（失敗時は再試行）。表示 :11 と
   * 常駐ブラウザは止めない。
   */
  onSignedIn?: () => void | Promise<void>;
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
    program.isLive === undefined
      ? "unknown"
      : program.isLive
        ? "live"
        : "offline",
    program.title,
    program.url,
    program.startTime ?? "",
  ].join("|");

/** Bounded wait when stop() races an in-flight read. */
const STOP_IN_FLIGHT_TIMEOUT_MS = 10_000;

/**
 * 読み直しが続くときの指数バックオフ上限。
 *
 * 2027-01-01 正午以降、高負荷（load 18-25）でページが読めないたびに 60 秒
 * ごと重い配信ページを開き直し、再読込 111 回・コメント用 Chromium 再起動
 * 60 回になっていた。開き直し自体が負荷を上げて読めなさを長引かせるため、
 * 失敗を重ねるほど間隔を倍増させ、生放送を読めた時点でリセットする。
 */
export const MAX_STALE_RELOAD_INTERVAL_MS = 15 * 60_000;

export const startNiconamaCommentSource = (
  options: NiconamaCommentSourceOptions,
): NiconamaCommentSource => {
  const env = options.env ?? process.env;
  const log = options.log ?? console;
  const now = options.now ?? (() => Date.now());
  const enabled =
    options.enabled ?? env.NICONAMA_COMMENT_SOURCE_ENABLED === "1";
  const disabled =
    options.disabled ?? (!enabled || env.NICONAMA_WATCH_PAGE_DISABLED === "1");

  if (disabled) {
    log.log(
      "[INFO] niconama comment source is disabled (NICONAMA_COMMENT_SOURCE_ENABLED!=1 or NICONAMA_WATCH_PAGE_DISABLED=1); comments stay on the PUT route",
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
  let inFlight: Promise<void> | undefined;
  let browser: CommentPageBrowser | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let cursor = options.loadCursor?.() ?? { ...EMPTY_COMMENT_CURSOR };
  let lastProgramSignature: string | undefined;
  let lastOpenAt = 0;
  let staleReloads = 0;
  let signedIn: boolean | undefined;
  /** 行はあるが resource が空だった番組。次に列挙できたら最初の一群を拾う。 */
  let deferredPrimeProgramId: string | undefined;
  const warnedCommentTypes = new Set<string>();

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
    browser = undefined;
    const created = await createChromiumBrowser();
    // stop() may have run while the browser was being created. Never leave a
    // browser that stop() does not know about holding the profile.
    if (stopped) {
      await created.discard();
      throw new Error("the comment source was stopped");
    }
    browser = created;
    try {
      await created.open(watchPageUrl);
      lastOpenAt = now();
    } catch (error) {
      await created.discard();
      if (browser === created) {
        browser = undefined;
      }
      throw error;
    }
    if (stopped) {
      if (browser === created) {
        browser = undefined;
      }
      await created.discard();
      throw new Error("the comment source was stopped");
    }
    return created;
  };

  const takeBrowser = (): CommentPageBrowser | undefined => {
    const value = browser;
    browser = undefined;
    return value;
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
    const interval = Math.min(
      offlineReloadIntervalMs * 2 ** staleReloads,
      MAX_STALE_RELOAD_INTERVAL_MS,
    );
    if (now() - lastOpenAt < interval) {
      return;
    }
    staleReloads += 1;
    lastOpenAt = now();
    log.log(
      `[INFO] the watch page has no live program; reopening it to wait for the next one (attempt ${staleReloads}, next interval ${Math.min(interval * 2, MAX_STALE_RELOAD_INTERVAL_MS) / 1000}s): ${watchPageUrl}`,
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
    const run = (async () => {
      const current = await ensureAliveBrowser();
      const result = await current.read();
      if (stopped) {
        return;
      }

      // (state tracked in signedIn; we notify on every signed-in read)
      if (result.isLoggedIn !== signedIn) {
        signedIn = result.isLoggedIn;
        if (signedIn) {
          log.log("[INFO] niconama comment source is signed in");
        } else {
          log.warn(
            "[WARN] niconama comment source is signed out; open a new tab in the browser on noVNC (display :11) and sign in. The comment tab stays open and resumes on its own.",
          );
        }
      }
      if (result.isLoggedIn === true) {
        // Also called when already signed in (not only on the transition) so a
        // failed stop or a stale viewer left by another actor is retried, while
        // the viewer throttles and refuses to stop a reserve-owned viewer.
        try {
          await options.onSignedIn?.();
        } catch (error) {
          reportFailure(error);
        }
      }
      if (result.isLoggedIn === false) {
        try {
          await options.onSignedOut?.();
        } catch (error) {
          reportFailure(error);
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
      if (program.isLive === true) {
        staleReloads = 0;
      }
      if (program.isLive === false) {
        // 終了直後のページに残っているコメントは新着ではない。次枠を待つ。
        await reloadWhenStale(current);
        return;
      }

      for (const comment of result.comments) {
        if (
          !isKnownWatchPageCommentType(comment.type) &&
          !warnedCommentTypes.has(comment.type)
        ) {
          warnedCommentTypes.add(comment.type);
          log.warn(
            `[WARN] unknown niconama comment type ${JSON.stringify(comment.type)}; treating it as a normal comment`,
          );
        }
      }

      const programId = watchPageProgramKey(program);
      // 起動直後 / 次枠移行直後に番組だけ見えていて、コメント一覧の DOM は
      // あるのに resource がまだ空、という周期がある。そこで空カーソルを
      // 確定すると次に描画された最初のコメント群を過去扱いして落とす。
      // 一覧を列挙できるまでカーソル確定を遅らせる。
      if (
        cursor.programId !== programId &&
        result.comments.length === 0 &&
        (result.hasCommentTable === false || result.hasCommentData === false)
      ) {
        if (result.hasCommentTable === true) {
          // 行は描画済みなのに resource が空。次に列挙できた最初の一群は
          // ページを開いた後に届いたものとして扱う（起動直後の取りこぼし防止）。
          // 行がまだ無いだけの場合は初回起動の backlog と区別できないため、
          // カーソルを結び付けず次の読み取りに任せる。
          deferredPrimeProgramId = programId;
        }
        return;
      }

      // Only defer-priming a real program transition (we already had a cursor
      // for a different program). On a genuinely fresh startup there is no
      // previous program to transition from; keep the cursor empty so
      // advanceCommentCursor treats it as first-ever and picks only isNew rows.
      const deferredPrime =
        deferredPrimeProgramId === programId &&
        cursor.programId !== programId &&
        cursor.programId !== undefined;
      deferredPrimeProgramId = undefined;
      // 空 resource の周期を挟んだ番組遷移では、最初に列挙できた一覧を
      // 過去扱いしない（次枠開始直後の取りこぼし防止）。
      const startingCursor = deferredPrime
        ? {
            programId,
            latestCommentNo: 0,
            recentCommentIds: [] as string[],
          }
        : cursor;
      const advanced = advanceCommentCursor({
        programId,
        comments: result.comments,
        cursor: startingCursor,
        ignoreBacklog: false,
      });

      // カーソルを先に永続化する。保存に失敗したら配信しない（次周期で
      // 同じコメントを新着として再試行できる）。配信後に保存すると
      // 保存前クラッシュで再起動後に再処理されるため。
      const previousCursor = cursor;
      if (advanced.cursorChanged) {
        try {
          options.saveCursor?.(advanced.cursor);
        } catch (error) {
          reportFailure(error);
          return;
        }
        cursor = advanced.cursor;
      }

      if (advanced.selected.length > 0) {
        try {
          options.onComments(
            toWatchPageAgentComments(advanced.selected, program),
            program,
          );
        } catch (error) {
          // 配信に失敗したらカーソルを戻して、次周期で同じコメントを
          // 拾い直す（保存済みの進んだカーソルのまま落とさない）。
          cursor = previousCursor;
          try {
            options.saveCursor?.(previousCursor);
          } catch {
            /* best effort: in-memory cursor is still rolled back */
          }
          throw error;
        }
      }
    })();
    inFlight = run;
    try {
      await run;
    } catch (error) {
      // 読み取りに失敗しても開いたページとカーソルはそのまま。次の周期で
      // 同じページを読み直す。
      reportFailure(error);
    } finally {
      if (inFlight === run) {
        inFlight = undefined;
      }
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
      const pending = inFlight;
      const current = takeBrowser();
      // Discard first: a wedged `page.evaluate` keeps `context.close()` from
      // finishing, and the profile must be released before the process exits.
      await current?.discard();
      if (pending !== undefined) {
        await withTimeout(
          pending.catch(() => undefined),
          STOP_IN_FLIGHT_TIMEOUT_MS,
          "niconama comment source stop",
        ).catch(() => undefined);
      }
      // A read that was inside `createBrowser()` when stop() began may have
      // installed a browser after the snapshot above. It sees `stopped` and
      // discards itself, but clear any that slipped through.
      const late = takeBrowser();
      if (late !== undefined && late !== current) {
        await late.discard();
      }
    },
  };
};
