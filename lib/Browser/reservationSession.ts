/**
 * `bin/x/reserve.ts` が予約操作用に開くブラウザセッションの選択。
 *
 * 常駐コメントブラウザが永続プロファイルと Chromium プロセスの所有者なので、
 * 生きているエンドポイントがあるときは CDP で相乗りする。この実行が開いた
 * ページだけを閉じ、ブラウザ / コンテキスト自体は閉じない。常駐ブラウザが
 * いない（機能無効 / dev シェル）ときだけ単体起動へフォールバックする。
 *
 * 接続に失敗した場合に単体起動へ落ちると、同じプロファイルを二重に開いて
 * プロファイル競合で失敗するだけなので、フォールバックせずエラーにする。
 */

import type { CommentBrowserCdpEndpoint } from "./commentBrowserEndpoint";

/**
 * The first Bun release whose `node:http` client emits `upgrade` for a 101
 * response. Playwright bundles `ws`, which waits for that event when
 * `connectOverCDP` attaches; older Bun releases close the socket right after
 * the handshake (https://github.com/oven-sh/bun/issues/32526). It is the
 * CDP-specific floor; `package.json` and
 * `ansible/playbooks/tasks/ensure_bun.yml` pin a higher runtime (1.5.0) for
 * jsdom's `undici.interceptors.decompress` requirement.
 */
export const MINIMUM_CDP_ATTACH_BUN_VERSION = "1.4.5" as const;

const parseVersion = (version: string): number[] | undefined => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (match === null) {
    return undefined;
  }
  return match.slice(1, 4).map((part) => Number.parseInt(part, 10));
};

/**
 * Whether `version` is at least `minimum`. Versions are compared numerically
 * (so `1.10.0` is newer than `1.4.5`), not lexicographically. Invalid input
 * returns false so an unknown runtime is treated as unsupported.
 */
export const isBunVersionAtLeast = (
  version: string,
  minimum: string = MINIMUM_CDP_ATTACH_BUN_VERSION,
): boolean => {
  const actual = parseVersion(version);
  const required = parseVersion(minimum);
  if (actual === undefined || required === undefined) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    const value = actual[index] ?? 0;
    const target = required[index] ?? 0;
    if (value !== target) {
      return value > target;
    }
  }
  return true;
};

export type ReservationPageLike = {
  close(): Promise<void>;
};

export type ReservationContextLike<TPage extends ReservationPageLike> = {
  newPage(): Promise<TPage>;
  close(): Promise<void>;
};

export type ReservationBrowserLike<TContext> = {
  contexts(): TContext[];
};

export type ReservationSession<
  TPage extends ReservationPageLike,
  TContext extends ReservationContextLike<TPage>,
> = {
  context: TContext;
  page: TPage;
  /**
   * True when the page lives in the resident comment browser. That browser owns
   * the profile and the process, so this run closes only its own page.
   */
  attached: boolean;
  /** Close only the resources this run opened. Never closes the browser. */
  release: () => Promise<void>;
};

export type OpenReservationSessionOptions<
  TPage extends ReservationPageLike,
  TContext extends ReservationContextLike<TPage>,
> = {
  /**
   * A live resident browser's endpoint for the same profile. `undefined` means
   * no process owns the profile, so a standalone launch is safe.
   */
  endpoint: CommentBrowserCdpEndpoint | undefined;
  connectOverCDP: (url: string) => Promise<ReservationBrowserLike<TContext>>;
  launchStandalone: () => Promise<{ context: TContext; page: TPage }>;
  /**
   * The Bun runtime executing this process. Omit to read the running Bun
   * version; tests may pass it explicitly.
   */
  runtimeVersion?: string;
  log?: Pick<Console, "debug">;
};

export const openReservationSession = async <
  TPage extends ReservationPageLike,
  TContext extends ReservationContextLike<TPage>,
>(
  options: OpenReservationSessionOptions<TPage, TContext>,
): Promise<ReservationSession<TPage, TContext>> => {
  const log = options.log ?? console;
  const { endpoint } = options;

  if (endpoint !== undefined) {
    const runtimeVersion =
      options.runtimeVersion ??
      (typeof Bun === "undefined" ? undefined : Bun.version);
    if (runtimeVersion !== undefined && !isBunVersionAtLeast(runtimeVersion)) {
      throw new Error(
        `Bun ${runtimeVersion} cannot attach to the resident comment browser over CDP; upgrade to Bun ${MINIMUM_CDP_ATTACH_BUN_VERSION} or newer. Not launching a standalone browser because the resident browser owns the profile.`,
      );
    }
    const url = `http://${endpoint.host}:${endpoint.port}`;
    let browser: ReservationBrowserLike<TContext>;
    try {
      browser = await options.connectOverCDP(url);
    } catch (error) {
      // The resident browser owns the profile. Launching a standalone browser
      // here would only collide with it, so surface the failure instead of
      // pretending reserve can run.
      throw new Error(
        `failed to attach to the resident comment browser at ${url}; not launching a standalone browser because it owns the profile: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    const context = browser.contexts()[0];
    if (context === undefined) {
      throw new Error(
        `the resident comment browser at ${url} has no browser context to attach to`,
      );
    }
    const page = await context.newPage();
    log.debug(
      `Attached to the resident comment browser over CDP (${endpoint.host}:${endpoint.port}); the comment tab stays open.`,
    );
    return {
      context,
      page,
      attached: true,
      release: () => page.close(),
    };
  }

  log.debug("No resident comment browser; launching a standalone one.");
  const { context, page } = await options.launchStandalone();
  return {
    context,
    page,
    attached: false,
    release: () => context.close(),
  };
};
