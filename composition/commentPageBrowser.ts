/**
 * 放送者としてログインした状態の配信ページから、コメントと番組情報を読む
 * ブラウザ実体の契約。
 *
 * この実体が永続プロファイルとプロセスの所有者になる。`bin/x/reserve.ts` は
 * プロファイルを開き直さず、実装が公開する CDP エンドポイントへ接続する。
 *
 * 統計用ブラウザ（`composition/watchPageBrowser.ts`）とは別実体にする。
 * 統計はサインアウトの使い捨てブラウザで映像の動きを測っており、ログイン
 * 状態にすると広告の出方が変わって freeze watchdog の観測に影響しうる。
 *
 * Playwright 実装は `composition/chromiumCommentPageBrowser.ts`、採取ループは
 * `composition/niconamaCommentSource.ts` にある。ここでは「いま画面に
 * 表示されているコメント一覧と番組情報を 1 回読む」だけを契約にする。
 */

import type { WatchPageProgram } from "../lib/domain/broadcasting/watchPageProgram";
import type { RawWatchPageComment } from "../lib/domain/comments/watchPageComments";

export type WatchPageCommentReading = {
  /** 配信ページとして読めたか。false はログインページ / エラーページ / JS 実行前。 */
  readable: boolean;
  /** 番組情報。終了後などで読めないときは undefined。 */
  program?: WatchPageProgram;
  /** コメント一覧（ページの表示順）。 */
  comments: RawWatchPageComment[];
  /** コメント一覧の DOM が描画済みか。初回カーソル確定の根拠に使う。 */
  hasCommentTable?: boolean;
  /**
   * コメント一覧を実際に列挙できたか。行はあるが resource が空、という
   * 周期でカーソルを番組へ結び付けないためのフラグ。
   */
  hasCommentData?: boolean;
  /** resource ではなく DOM フォールバックで読んだか（名前 / userId が欠ける）。 */
  usedDomFallback?: boolean;
  /** ログインセッションがあるか（サインアウト検知用）。 */
  isLoggedIn: boolean;
  pageUrl: string;
  pageTitle: string;
};

/** 差し替え口。`composition/chromiumCommentPageBrowser.ts` が実装する。 */
export type CommentPageBrowser = {
  /** 配信ページを開き、コメント一覧 / 埋め込み番組情報が現れるまで待つ。 */
  open: (watchPageUrl: string) => Promise<void>;
  /** いま表示されているコメントと番組情報を読む。 */
  read: () => Promise<WatchPageCommentReading>;
  /** ブラウザ実体（プロセス / ページ）が生きているか。 */
  isAlive: () => boolean;
  /** ブラウザ実体を捨てる。捨てたあとは再利用してはならない。 */
  discard: () => Promise<void>;
};

/**
 * コメントは数秒程度の遅延で拾う。ページは WebSocket で追記される。
 *
 * 2027-01-01 の高負荷（load 18-25）では、2 秒ごとの React fiber 走査が
 * コメント用 Chromium の renderer を圧迫し、読み取りタイムアウト → ブラウザ
 * 再起動 → 再オープンでさらに負荷が上がるループになっていた。10 秒へ緩める。
 */
export const DEFAULT_NICONAMA_COMMENT_READ_INTERVAL_MS = 10_000;

/**
 * 番組が終了 / オフライン表示の間、次枠を拾うためにページを開き直す間隔の初期値。
 * 実際は失敗が続くと指数バックオフする（`niconamaCommentSource.ts`）。
 */
export const NICONAMA_OFFLINE_RELOAD_INTERVAL_MS = 120_000;
