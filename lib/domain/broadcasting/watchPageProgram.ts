/**
 * 配信ページ（放送者としてログインした状態）から読む番組情報。
 *
 * ページの `<script id="embedded-data">` の `data-props` に、視聴画面が
 * 実際に描画に使っている番組情報が JSON で埋まっている。統計行やコメント行の
 * 描画と同じく、生 HTML ではなく JS 実行後の DOM から読む。
 *
 * ここは純粋な型と正規化だけで、Playwright には依存しない。
 */

export type WatchPageProgram = {
  /** 番組 ID（`lv...`）。空の場合は `url` で代用する。 */
  programId: string;
  title: string;
  /** 番組の視聴 URL（`https://live.nicovideo.jp/watch/lv...`）。 */
  url: string;
  /** 番組開始時刻（Unix 秒）。読めなければ undefined。 */
  startTime?: number;
  /**
   * ページが `ON_AIR` を出しているか。`status` が読めないときは undefined
   * （既存の番組状態を閉じないため、false と区別する）。
   */
  isLive?: boolean;
  /** ページが持つ生の状態（`ON_AIR` / `ENDED` など）。 */
  status: string;
  /** 配信者のユーザー ID。放送者コメント（`isOwner`）の判定に使う。 */
  providerId?: string;
};

/** 生の埋め込み JSON（`data-props`）から番組情報を取り出す。 */
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;

const definedString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const definedUnixSeconds = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return undefined;
  }
  return Math.trunc(value);
};

/**
 * `embedded-data` の `data-props` を解析して番組情報にする。
 * 読めない（番組が無い / JSON が壊れている）ときは undefined を返す。
 */
export const parseWatchPageProgram = (
  dataProps: unknown,
): WatchPageProgram | undefined => {
  const root = asRecord(dataProps);
  const program = asRecord(root?.program);
  if (program === undefined) {
    return undefined;
  }

  const programId =
    definedString(program.nicoliveProgramId) ?? definedString(program.id);
  const url =
    definedString(program.watchPageUrl) ?? definedString(program.watchUrl);
  if (programId === undefined && url === undefined) {
    return undefined;
  }

  const supplier = asRecord(program.supplier);
  const providerId =
    definedString(supplier?.programProviderId) ?? definedString(supplier?.id);

  const status = definedString(program.status) ?? "";
  return {
    programId: programId ?? url ?? "",
    title: definedString(program.title) ?? "",
    url: url ?? "",
    startTime:
      definedUnixSeconds(program.beginTime) ??
      definedUnixSeconds(program.openTime),
    // status が無いだけの周期で現在の番組を閉じないよう、false と区別する。
    isLive: status.length === 0 ? undefined : status === "ON_AIR",
    status,
    providerId,
  };
};

/**
 * 番組 ID が無いページでもカーソルを分けられるよう、安定したキーを作る。
 * URL のクエリ / ハッシュは落とす（同じ番組の再読み込みで変わらない）。
 */
export const watchPageProgramKey = (program: WatchPageProgram): string => {
  if (program.programId.length > 0) {
    return program.programId;
  }
  try {
    const url = new URL(program.url);
    return `${url.origin}${url.pathname}`;
  } catch {
    return program.url;
  }
};

/** 番組切り替え判定用に URL を比較可能な形にする。 */
export const normalizeProgramUrl = (url: string | undefined): string => {
  if (url === undefined || url.length === 0) {
    return "";
  }
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`.replace(/\/$/, "");
  } catch {
    return url;
  }
};
