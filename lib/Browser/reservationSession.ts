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
