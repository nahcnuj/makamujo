/**
 * `composition/commentPageBrowser.ts` の Playwright（Chromium）実装。
 *
 * 常駐ブラウザが `bin/x/reserve.ts` と同じ永続プロファイル（`--user-data-dir`）
 * の所有者になる。放送者としてログインした状態の配信ページを開いたままにし、
 * サインイン切れのときは noVNC（表示 :11）の同じブラウザで新しいタブを開いて
 * 人間が再ログインする（コメントのタブは開いたまま）。`reserve.ts` はここが
 * `var/` に公開する CDP エンドポイントへ接続するだけで、プロファイルは開かない。
 *
 * コメント一覧は React が描画しており、生 HTML には本文が無い。行の祖先
 * fiber が持つ `resource`（`text` / `no` / `name` / `userId` / `type` などの
 * accessor）から読む。壊れたときのために、DOM の `.comment-number` /
 * `.comment-text` から読むフォールバックも持つ（名前 / ユーザー ID は取れない）。
 */

import { resolve } from "node:path";
import {
  chromiumProfileOwnerPid,
  confirmedChromiumProfileOwnerPid,
  EvaluateTimeoutError,
  isChromiumProfilePathAllowed,
  launchPersistentContext,
  readDevToolsActivePort,
  withTimeout,
} from "../lib/Browser/chromium";
import {
  COMMENT_BROWSER_CDP_HOST,
  defaultCommentBrowserCdpEndpointPath,
  removeCommentBrowserCdpEndpoint,
  writeCommentBrowserCdpEndpoint,
} from "../lib/Browser/commentBrowserEndpoint";
import {
  hasNiconicoSession,
  LOGIN_DISPLAY,
  resolveNiconicoLoginState,
  runSystemctl,
  setLoginDisplayRunning,
} from "../lib/Browser/niconicoSession";
import {
  parseWatchPageProgram,
  type WatchPageProgram,
} from "../lib/domain/broadcasting/watchPageProgram";
import type { RawWatchPageComment } from "../lib/domain/comments/watchPageComments";
import type {
  CommentPageBrowser,
  WatchPageCommentReading,
} from "./commentPageBrowser";

const NAVIGATION_TIMEOUT_MS = 60_000;
const READ_TIMEOUT_MS = 30_000;
/**
 * 読み取りタイムアウトがこの回数連続したらrenderer が固まったと見なして
 * ブラウザを作り直す。高負荷時の単発の遅延で全 Chromium を落とさない。
 */
const MAX_CONSECUTIVE_READ_TIMEOUTS = 3;
/** 最初の読み取りで過去コメントを確実に取り込むための待ち。 */
const COMMENT_LIST_READY_TIMEOUT_MS = 10_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

/** 放送者セッションの永続プロファイル。常駐ブラウザが所有者になる。 */
export const DEFAULT_NICONAMA_COMMENT_PROFILE_DIR = "./playwright/.auth/";

export type ChromiumCommentPageBrowserOptions = {
  /** CDP エンドポイントの公開先。省略時は `var/niconama-comment-browser.json`。 */
  endpointPath?: string;
  /** 表示 :11 を用意する（テスト差し替え用）。 */
  ensureLoginDisplay?: () => Promise<void>;
};

const currentEnvironment = (): Record<string, string> =>
  Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );

const ensureLoginDisplay = async (): Promise<void> => {
  await setLoginDisplayRunning(true, runSystemctl);
};

type RawPageSnapshot = {
  embeddedDataProps: string | null;
  comments: RawWatchPageComment[];
  /** コメント一覧の行数（抽出できた数との乖離を検知する）。 */
  rowCount: number;
  hasCommentTable: boolean;
  /** コメント一覧を実際に列挙できたか（resource が見つかった / DOM で読めた）。 */
  hasCommentData: boolean;
  /** resource ではなく DOM の本文 / 番号で代用したか。 */
  usedDomFallback: boolean;
  pageUrl: string;
  pageTitle: string;
};

/**
 * ページ側で 1 回だけ実行する読み取り。自己完結にする（外部参照を持たない）。
 *
 * コメント行の fiber を祖先へ辿り、`props.resource` を持つコンポーネントを
 * 見つける。`rowsLength` の数だけ accessor を呼ぶ。resource が取れない場合だけ
 * DOM の本文 / 番号で代用する。
 */
const readPageSnapshot = (): RawPageSnapshot => {
  type Accessor = (index: number) => unknown;
  type ResourceAccessors = Partial<
    Record<
      | "id"
      | "text"
      | "name"
      | "no"
      | "time"
      | "type"
      | "userId"
      | "isNew"
      | "anonymity"
      | "isAnonymous",
      Accessor
    >
  >;
  type FiberLike = {
    memoizedProps?: {
      resource?: ResourceAccessors;
      rowsLength?: number;
    };
    return?: FiberLike;
  };

  const safe = <T>(read: () => T, fallback: T): T => {
    try {
      const value = read();
      return value === undefined || value === null ? fallback : value;
    } catch {
      return fallback;
    }
  };

  const rows = Array.from(
    document.querySelectorAll(".table-row[data-comment-type]"),
  );

  const findResource = (): {
    resource: ResourceAccessors;
    rowsLength: number;
  } | null => {
    for (const row of rows) {
      const fiberKey = Object.keys(row).find((key) =>
        key.startsWith("__reactFiber$"),
      );
      if (fiberKey === undefined) {
        continue;
      }
      const fiberRecord = row as unknown as Record<string, unknown>;
      let fiber = fiberRecord[fiberKey] as FiberLike | undefined;
      let depth = 0;
      while (fiber !== undefined && depth < 60) {
        const props = fiber.memoizedProps;
        const resource = props?.resource;
        if (resource !== undefined && typeof resource.text === "function") {
          return {
            resource,
            rowsLength:
              typeof props?.rowsLength === "number" ? props.rowsLength : 0,
          };
        }
        fiber = fiber.return;
        depth += 1;
      }
    }
    return null;
  };

  const comments: RawWatchPageComment[] = [];
  const found = findResource();
  if (found !== null) {
    const readString = (
      accessor: Accessor | undefined,
      index: number,
    ): string => safe(() => String(accessor?.(index) ?? ""), "");
    for (let index = 0; index < found.rowsLength; index += 1) {
      const text = readString(found.resource.text, index).trim();
      if (text.length === 0) {
        continue;
      }
      const type = readString(found.resource.type, index);
      const noRaw = safe(() => found.resource.no?.(index), undefined);
      const no =
        typeof noRaw === "number" && Number.isFinite(noRaw) ? noRaw : undefined;
      const timeRaw = safe(() => found.resource.time?.(index), undefined);
      const time =
        typeof timeRaw === "number" && Number.isFinite(timeRaw)
          ? timeRaw
          : undefined;
      const idRaw = readString(found.resource.id, index);
      const anonymityRaw =
        safe(() => found.resource.anonymity?.(index), undefined) ??
        safe(() => found.resource.isAnonymous?.(index), undefined);
      const anonymity =
        typeof anonymityRaw === "boolean" ? anonymityRaw : undefined;
      // Anonymous rows carry an `a:` hash. When the page exposes an anonymity
      // flag, do not even read the hashed id; otherwise read it only to drop it
      // during conversion (never stored).
      const userId =
        anonymity === true ? "" : readString(found.resource.userId, index);
      comments.push({
        id:
          idRaw.length > 0
            ? idRaw
            : `${type}:${no ?? ""}:${time ?? ""}:${text}`,
        text,
        no,
        name: readString(found.resource.name, index),
        userId,
        type,
        isNew: safe(() => found.resource.isNew?.(index) === true, false),
        time,
        anonymity,
      });
    }
  }

  const usedDomFallback = comments.length === 0 && rows.length > 0;
  if (usedDomFallback) {
    for (const row of rows) {
      const text = (
        row.querySelector(".comment-text")?.textContent ?? ""
      ).trim();
      if (text.length === 0) {
        continue;
      }
      const type = row.getAttribute("data-comment-type") ?? "";
      const numberText = (
        row.querySelector(".comment-number")?.textContent ?? ""
      ).trim();
      const no = /^\d+$/.test(numberText) ? Number(numberText) : undefined;
      comments.push({
        id: `${type}:${no ?? ""}:${text}`,
        text,
        no,
        name: "",
        userId: "",
        type,
        isNew: row.getAttribute("data-new-comment") === "true",
        // Without a resource we cannot tell identity; treat it as anonymous
        // rather than attributing the text to anyone.
        anonymity: true,
      });
    }
  }

  return {
    embeddedDataProps:
      document.querySelector("#embedded-data")?.getAttribute("data-props") ??
      null,
    comments,
    rowCount: rows.length,
    hasCommentTable: rows.length > 0,
    hasCommentData: found !== null || comments.length > 0,
    usedDomFallback: usedDomFallback && comments.length > 0,
    pageUrl: location.href,
    pageTitle: document.title,
  };
};

const parseEmbeddedData = (raw: string | null): unknown => {
  if (raw === null) {
    return undefined;
  }
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
};

const isEmbeddedLoggedIn = (embedded: unknown): boolean | undefined => {
  if (embedded === null || typeof embedded !== "object") {
    return undefined;
  }
  const user = (embedded as Record<string, unknown>).user;
  if (user === null || typeof user !== "object") {
    return undefined;
  }
  const value = (user as Record<string, unknown>).isLoggedIn;
  return typeof value === "boolean" ? value : undefined;
};

const isWatchPageUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "live.nicovideo.jp" &&
      /^\/(watch|gate)\//.test(parsed.pathname)
    );
  } catch {
    return url.includes("live.nicovideo.jp/watch");
  }
};

export const createChromiumCommentPageBrowser = async (
  options: ChromiumCommentPageBrowserOptions = {},
): Promise<CommentPageBrowser> => {
  const profileDir = resolve(
    process.cwd(),
    process.env.NICONAMA_COMMENT_PROFILE_DIR?.trim() ||
      DEFAULT_NICONAMA_COMMENT_PROFILE_DIR,
  );
  if (!isChromiumProfilePathAllowed(profileDir)) {
    throw new Error(
      `NICONAMA_COMMENT_PROFILE_DIR must resolve under cwd, tmpdir, or home: ${profileDir}`,
    );
  }
  const endpointPath =
    options.endpointPath ?? defaultCommentBrowserCdpEndpointPath();

  console.log(
    `[INFO] launching the resident chromium for niconama comments (profile=${profileDir}, display=${LOGIN_DISPLAY})...`,
  );
  // The browser owns the profile, so a stale endpoint from a previous process
  // must not outlive this launch.
  removeCommentBrowserCdpEndpoint(endpointPath);
  await (options.ensureLoginDisplay ?? ensureLoginDisplay)();
  const context = await launchPersistentContext(profileDir, {
    headless: false,
    // 表示 :11 は noVNC で人間が見るサインイン用。DISPLAY=:10（配信）は
    // OBS とゲームのためのものなので共有しない。
    env: { ...currentEnvironment(), DISPLAY: LOGIN_DISPLAY },
    locale: "ja-JP",
    userAgent: USER_AGENT,
    // 配信 :10 と同じ 1280x720。1600x900 より描画 / 合成の CPU が少ない。
    viewport: { width: 1280, height: 720 },
    args: [
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--mute-audio",
      // コメントはページの WebSocket 更新で増える。バックグラウンドの
      // タイマー抑制で描画が遅れても取りこぼさないよう抑制を外す。
      "--disable-background-timer-throttling",
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      // Playwright connects over its own pipe, but the CDP endpoint published
      // for reserve.ts needs a loopback TCP listener as well.
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--remote-allow-origins=*",
    ],
  });
  const activePort = readDevToolsActivePort(profileDir);
  if (activePort === undefined) {
    await context.close().catch(() => undefined);
    throw new Error(
      `the comment browser did not publish its CDP endpoint (profile=${profileDir})`,
    );
  }
  writeCommentBrowserCdpEndpoint(endpointPath, {
    version: 1,
    serverPid: process.pid,
    profileDir,
    host: COMMENT_BROWSER_CDP_HOST,
    port: activePort.port,
    browserWSPath: activePort.browserWSPath,
  });
  const page = context.pages()[0] ?? (await context.newPage());
  console.log(
    `[INFO] resident chromium launched for niconama comments (cdp=${COMMENT_BROWSER_CDP_HOST}:${activePort.port})`,
  );

  let discarded = false;
  let discardPromise: Promise<void> | undefined;
  let consecutiveReadTimeouts = 0;
  let warnedDomFallback = false;
  let warnedCountDivergence = false;

  /**
   * Close the context within a bound, then make sure the Chromium process is
   * gone. A wedged `page.evaluate` can keep `context.close()` unavailable; the
   * profile must still be released so reserve/relaunch can proceed.
   */
  const discard = (): Promise<void> => {
    discardPromise ??= (async () => {
      discarded = true;
      // Withdraw the endpoint first: reserve.ts must never connect to a
      // browser that is being torn down.
      removeCommentBrowserCdpEndpoint(endpointPath);
      try {
        await withTimeout(
          context.close(),
          READ_TIMEOUT_MS,
          "chromium context close",
        );
        return;
      } catch {
        /* fall through to killing the owner */
      }
      const pid = confirmedChromiumProfileOwnerPid(profileDir);
      if (pid !== undefined && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
          console.warn(
            `[WARN] killed the unresponsive chromium profile owner (pid=${pid})`,
          );
        } catch (error) {
          console.warn(
            "[WARN] failed to kill the unresponsive chromium profile owner:",
            error instanceof Error ? error.message : String(error),
          );
        }
      } else {
        const rawPid = chromiumProfileOwnerPid(profileDir);
        if (rawPid !== undefined && rawPid !== process.pid) {
          console.warn(
            `[WARN] refusing to SIGKILL pid=${rawPid}: could not confirm it is the Chromium profile owner for ${profileDir}`,
          );
        }
      }
    })();
    return discardPromise;
  };

  return {
    open: async (watchPageUrl) => {
      if (discarded) {
        throw new Error("the comment browser was discarded");
      }
      console.log(`[INFO] opening the niconama watch page: ${watchPageUrl}`);
      const response = await page.goto(watchPageUrl, {
        waitUntil: "domcontentloaded",
        timeout: NAVIGATION_TIMEOUT_MS,
      });
      console.log(
        `[INFO] niconama watch page opened (status=${response?.status() ?? "unknown"}, url=${page.url()})`,
      );
      // 埋め込み番組情報が出るまで待つ。さらにコメント行が描画されるまで
      // 待って、起動直後の最初の読み取りが過去コメントを取り込めるようにする。
      await page
        .waitForFunction(
          () =>
            document.querySelector("#embedded-data") !== null ||
            document.querySelector(".table-row[data-comment-type]") !== null,
          undefined,
          { timeout: COMMENT_LIST_READY_TIMEOUT_MS },
        )
        .catch(() => undefined);
      await page
        .waitForSelector(".table-row[data-comment-type]", {
          timeout: COMMENT_LIST_READY_TIMEOUT_MS,
        })
        .catch(() => undefined);
    },
    read: async () => {
      if (discarded) {
        throw new Error("the comment browser was discarded");
      }
      let snapshot: RawPageSnapshot;
      try {
        snapshot = await withTimeout(
          page.evaluate(readPageSnapshot),
          READ_TIMEOUT_MS,
          "niconama comment read",
        );
        consecutiveReadTimeouts = 0;
      } catch (error) {
        if (error instanceof EvaluateTimeoutError) {
          consecutiveReadTimeouts += 1;
          // A renderer that never answers also never lets `context.close()`
          // finish gracefully; discard it only after repeated timeouts so a
          // single slow cycle under host load does not restart Chromium
          // (2027-01-01: 60 restarts in six hours).
          if (consecutiveReadTimeouts >= MAX_CONSECUTIVE_READ_TIMEOUTS) {
            console.warn(
              `[WARN] niconama comment read timed out ${consecutiveReadTimeouts} times in a row; discarding the browser`,
            );
            await discard();
          }
        }
        throw error;
      }
      if (snapshot.usedDomFallback && !warnedDomFallback) {
        warnedDomFallback = true;
        console.warn(
          "[WARN] reading niconama comments from the DOM fallback; commenter name and userId are unavailable until the page structure is fixed",
        );
      }
      if (
        !warnedCountDivergence &&
        snapshot.rowCount > snapshot.comments.length
      ) {
        warnedCountDivergence = true;
        console.warn(
          `[WARN] the niconama comment rows and the extracted comments diverge (rows=${snapshot.rowCount}, extracted=${snapshot.comments.length}); the page structure may have changed`,
        );
      }
      const embedded = parseEmbeddedData(snapshot.embeddedDataProps);
      const program: WatchPageProgram | undefined =
        parseWatchPageProgram(embedded);

      const cookies = await context
        .cookies("https://www.nicovideo.jp")
        .catch(() => undefined);
      // Cookies are authoritative: a sign-in on a new tab (the comment tab
      // keeps its stale embedded value) must be picked up on the next read.
      const cookieLoggedIn =
        cookies === undefined ? undefined : hasNiconicoSession(cookies);
      const embeddedLoggedIn = isEmbeddedLoggedIn(embedded);
      const isLoggedIn = resolveNiconicoLoginState(
        cookieLoggedIn,
        embeddedLoggedIn,
      );

      const reading: WatchPageCommentReading = {
        readable:
          isWatchPageUrl(snapshot.pageUrl) ||
          snapshot.hasCommentTable ||
          snapshot.embeddedDataProps !== null,
        program,
        comments: snapshot.comments,
        hasCommentTable: snapshot.hasCommentTable,
        hasCommentData: snapshot.hasCommentData,
        usedDomFallback: snapshot.usedDomFallback,
        isLoggedIn,
        pageUrl: snapshot.pageUrl,
        pageTitle: snapshot.pageTitle,
      };
      return reading;
    },
    isAlive: () => {
      if (discarded || page.isClosed()) {
        return false;
      }
      const connected = context.browser();
      return connected === null || connected.isConnected();
    },
    discard,
  };
};
