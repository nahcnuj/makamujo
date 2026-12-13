/**
 * 配信ページのコメント行から読んだ生データを、既存のコメントパイプライン
 * （`CommentApplicationService.listen`）が受け取る `CommentData` へ変換する。
 *
 * ここは純粋関数だけで、Playwright / DOM には依存しない。ページ側で React の
 * コメント一覧が持つ resource から取り出した値を渡す。
 */

import type { AgentComment } from "automated-gameplay-transmitter";
import type { CommentData } from "../../application/types";
import type { WatchPageProgram } from "../broadcasting/watchPageProgram";
import {
  isCruiseQuoteStart,
  isStreamEndOneMinute,
} from "./SystemSpeechScripts";

/** ページのコメント一覧が 1 行について持つ値（resource の accessor の結果）。 */
export type RawWatchPageComment = {
  /** ページ内で安定したコメント ID。空ならブラウザ側で合成する。 */
  id: string;
  text: string;
  /** コメント番号。システムメッセージは undefined。 */
  no?: number;
  /** 表示名。匿名コメントは空のことが多い。 */
  name?: string;
  /** 投稿者の ID。匿名は `a:` で始まるハッシュ。 */
  userId?: string;
  /** ページが匿名と明示したか。不明なら undefined（userId で判定する）。 */
  anonymity?: boolean;
  /** ページの `data-comment-type` / resource の type。 */
  type: string;
  /** ページ到着時に「新着」と印が付いていたか。 */
  isNew?: boolean;
  /** ページ上のコメント時刻（vpos 由来）。 */
  time?: number;
};

export type WatchPageCommentKind =
  | "chat"
  | "operator"
  | "nicoad"
  | "gift"
  | "cruise"
  | "streamEnd"
  | "system";

const OPERATOR_TYPES = new Set(["operator", "operatorComment"]);
const CHAT_TYPES = new Set(["normal", "transparent", "chat", ""]);
const SYSTEM_TYPES = new Set([
  "nicoad",
  "gift",
  "simpleNotification",
  "generalSystemMessage",
  "emotion",
  "userFollow",
  "userLevelup",
  "commentLock",
  "warning",
  "system",
]);

/** 匿名コメントの userId は `a:` で始まるハッシュ。保存しない。 */
export const isAnonymousCommentUserId = (userId: string | undefined): boolean =>
  userId === undefined || userId.length === 0 || userId.startsWith("a:");

/**
 * ギフト行が匿名か。ページが明示したフラグを優先し、無い場合だけ `a:` ハッシュ
 * を見る。システム行は userId を持たないことがあり、それを匿名扱いすると
 * 名前付きのギフトまで一般的なお礼になってしまう。
 */
const isAnonymousGift = (raw: RawWatchPageComment): boolean =>
  raw.anonymity ?? raw.userId?.startsWith("a:") === true;

/**
 * ページの行 type を解釈できるか。
 *
 * 未知の type は通常コメントとして扱う（型名が変わっただけで学習・記録から
 * 外れないようにする）。ただし呼び出し側が警告を出せるように、判別結果を
 * ここで公開する。
 */
export const isKnownWatchPageCommentType = (type: string): boolean =>
  OPERATOR_TYPES.has(type) || CHAT_TYPES.has(type) || SYSTEM_TYPES.has(type);

/**
 * システム系メッセージかどうかを、type と本文の両方から判定する。
 * type が判別できる場合は type を優先する。クルーズ / 終了1分前は専用 type が
 * ないため、type が取れない（未知）場合だけ本文の完全一致（表示ゆれ吸収あり）
 * でフォールバック判定する。既知の chat/system type では本文で上書きしない
 * （視聴者が定型文を投稿した通常コメントを誤判定しないため）。
 */
export const classifyWatchPageComment = (
  raw: RawWatchPageComment,
): WatchPageCommentKind => {
  if (raw.type === "nicoad") {
    return "nicoad";
  }
  if (raw.type === "gift") {
    return "gift";
  }
  if (OPERATOR_TYPES.has(raw.type)) {
    return "operator";
  }
  if (CHAT_TYPES.has(raw.type)) {
    return "chat";
  }
  if (SYSTEM_TYPES.has(raw.type)) {
    return "system";
  }
  // 未知の type: 本文の完全一致フォールバックのみ試し、それ以外は通常コメント。
  const text = raw.text.trim();
  if (isCruiseQuoteStart(text)) {
    return "cruise";
  }
  if (isStreamEndOneMinute(text)) {
    return "streamEnd";
  }
  return "chat";
};

/**
 * ギフトの本文から贈り主名を取り出す。
 * 例: `【ギフト貢献1位】花子さんがギフト「ハート（100pt）」を贈りました`
 *
 * ギフト名の引用は「」と『』のどちらでもよいため、両方に耐える。
 */
export const extractGiftAdvertiserName = (
  rawComment: string,
): string | undefined => {
  const text = rawComment.replace(/^【ギフト貢献\d+位】/, "");
  const match = /^(.+?)さんがギフト[「『]/.exec(text);
  return match?.[1];
};

/**
 * ギフトの本文からギフト名（引用内の内容）を取り出す。
 * 例: `【ギフト貢献1位】花子さんがギフト「ハート（100pt）」を贈りました` → `ハート（100pt）`
 */
export const extractGiftItemName = (rawComment: string): string | undefined => {
  const text = rawComment.replace(/^【ギフト貢献\d+位】/, "");
  const match = /ギフト[「『]([^」』]+)[」』]/.exec(text);
  return match?.[1];
};

const toFiniteInteger = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Number.isInteger(value) ? value : Math.trunc(value);
};

const toPositiveCommentNo = (value: unknown): number | undefined => {
  const no = toFiniteInteger(value);
  return no !== undefined && no > 0 ? no : undefined;
};

export type WatchPageAgentComment = {
  data: CommentData & {
    origin?: {
      message?: { gift?: { advertiserName?: string; giftName?: string } };
    };
  };
};

const definedDisplayName = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
};

/** 1 行を `CommentData` に変換する。 */
export const toWatchPageCommentData = (
  raw: RawWatchPageComment,
  program: WatchPageProgram,
): WatchPageAgentComment | undefined => {
  const comment = raw.text.normalize("NFC").trim();
  if (comment.length === 0) {
    return undefined;
  }

  const kind = classifyWatchPageComment(raw);
  const no = toPositiveCommentNo(raw.no);

  if (
    kind === "nicoad" ||
    kind === "gift" ||
    kind === "cruise" ||
    kind === "streamEnd" ||
    kind === "system"
  ) {
    const anonymity = kind === "gift" && isAnonymousGift(raw);
    const base: WatchPageAgentComment["data"] = {
      comment,
      // ギフトは匿名の贈り主でも本文に名前が出ることがある。贈り主名で
      // お礼を言わないよう、匿名性は行のフラグ / `a:` ハッシュから引き継ぐ。
      anonymity,
      hasGift: kind === "gift",
      userId: "onecomme.system",
      no,
    };
    if (kind === "cruise") {
      base.name = "生放送クルーズ";
    }
    if (kind === "gift" && !anonymity) {
      const advertiserName = extractGiftAdvertiserName(comment);
      if (advertiserName !== undefined) {
        const giftName = extractGiftItemName(comment);
        const gift: { advertiserName: string; giftName?: string } = {
          advertiserName,
        };
        if (giftName !== undefined) {
          gift.giftName = giftName;
        }
        base.origin = { message: { gift } };
      }
    }
    return { data: base };
  }

  const anonymous =
    kind === "operator" ? false : isAnonymousCommentUserId(raw.userId);
  const userId = anonymous ? undefined : raw.userId;
  const isOwner =
    kind === "operator" ||
    (program.providerId !== undefined &&
      userId !== undefined &&
      userId === program.providerId);

  const data: WatchPageAgentComment["data"] = {
    comment,
    anonymity: anonymous,
    hasGift: false,
    no,
  };
  if (definedDisplayName(raw.name) !== undefined) {
    data.name = raw.name;
  }
  if (userId !== undefined) {
    data.userId = userId;
  }
  if (isOwner) {
    data.isOwner = true;
  }
  return { data };
};

/** コメント行の配列を、順序を保ったまま `AgentComment[]` にする。 */
export const toWatchPageAgentComments = (
  comments: readonly RawWatchPageComment[],
  program: WatchPageProgram,
): AgentComment[] => {
  const result: AgentComment[] = [];
  for (const raw of comments) {
    const converted = toWatchPageCommentData(raw, program);
    if (converted !== undefined) {
      result.push(converted as AgentComment);
    }
  }
  return result;
};

/**
 * 再起動・ページ再読み込みで過去コメントを再処理しないためのカーソル。
 * `programId` が変わったら別番組として扱う。
 */
export type CommentCursor = {
  programId?: string;
  latestCommentNo: number;
  /** 直近に見たコメント ID。番号を持たないシステムメッセージの重複防止。 */
  recentCommentIds: string[];
};

export const EMPTY_COMMENT_CURSOR: CommentCursor = {
  programId: undefined,
  latestCommentNo: 0,
  recentCommentIds: [],
};

export const COMMENT_CURSOR_RECENT_ID_LIMIT = 1024;

const toStringArray = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];

/** 壊れたカーソルファイルでも起動できるように、安全側へ丸める。 */
export const parseCommentCursor = (raw: unknown): CommentCursor => {
  const record =
    raw !== null && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : undefined;
  const latestCommentNo = toFiniteInteger(record?.latestCommentNo) ?? 0;
  return {
    programId:
      typeof record?.programId === "string" && record.programId.length > 0
        ? record.programId
        : undefined,
    latestCommentNo: Math.max(latestCommentNo, 0),
    // 新しい ID を残す（古いものを先に捨てる）。
    recentCommentIds: toStringArray(record?.recentCommentIds).slice(
      -COMMENT_CURSOR_RECENT_ID_LIMIT,
    ),
  };
};

export type AdvanceCommentCursorOptions = {
  programId: string;
  comments: readonly RawWatchPageComment[];
  cursor: CommentCursor;
  /**
   * 明示的にバックログを無視する（テスト用）。`ignoreBacklog` が true のときは
   * カーソルだけ進める。永続カーソルがまったく無い初回起動では、この値に
   * 関係なく画面に残っている過去コメントを捨てる（新着印のみ拾う）。
   */
  ignoreBacklog: boolean;
};

export type AdvanceCommentCursorResult = {
  /** 新着として既存パイプラインへ流すコメント（DOM の並び順）。 */
  selected: RawWatchPageComment[];
  cursor: CommentCursor;
  cursorChanged: boolean;
};

const maxCommentNo = (comments: readonly RawWatchPageComment[]): number => {
  let max = 0;
  for (const comment of comments) {
    const no = toPositiveCommentNo(comment.no);
    if (no !== undefined && no > max) {
      max = no;
    }
  }
  return max;
};

const sameCursor = (a: CommentCursor, b: CommentCursor): boolean =>
  a.programId === b.programId &&
  a.latestCommentNo === b.latestCommentNo &&
  a.recentCommentIds.length === b.recentCommentIds.length &&
  a.recentCommentIds.every((id, index) => id === b.recentCommentIds[index]);

/**
 * 今回の読み取りから新着だけを選び、次回用カーソルを返す。
 *
 * - 永続カーソルがまったく無い（初回起動）ときは、画面に残っている過去
 *   コメントを処理しない。ただしページが新着と印を付けた行（`isNew`）は、
 *   ページを開いた後に届いたコメントなので拾う。
 * - 番組が切り替わった（別番組のカーソルが残っている）ときは、画面に残って
 *   いるコメントは新しい番組のものなので、最初の一群も落とさずに拾う
 *   （次枠開始直後のコメントを取りこぼさない）。
 * - 永続カーソルがある同じ番組では、再起動をまたいだ新着（カーソルより後の
 *   コメント番号）を拾う。画面に残っている過去コメントは番号で弾く。
 * - コメント番号は単調増加とは限らない。番号が進んでいなくても、ページが
 *   新着と印を付けた行は拾う（`isNew`）。番号を持たないシステムメッセージは
 *   ID の集合で重複を防ぐ。
 * - 並びはページの表示順（到着順）を保つ。番号順に並べ替えない。
 * - `recentCommentIds` は新しい側を残す（古い ID から捨てる）。
 */
export const advanceCommentCursor = ({
  programId,
  comments,
  cursor,
  ignoreBacklog,
}: AdvanceCommentCursorOptions): AdvanceCommentCursorResult => {
  // 永続カーソルが無い（初回起動）ときだけ backlog を捨てる。別番組の
  // カーソルが残っている場合は番組遷移なので、新しい番組のコメントは拾う。
  const hasCursorForProgram = cursor.programId === programId;
  const isFirstEverObservation = cursor.programId === undefined;
  const ignore = ignoreBacklog || isFirstEverObservation;
  const recentIds = new Set(cursor.recentCommentIds);

  const selected: RawWatchPageComment[] = [];
  for (const comment of comments) {
    if (comment.id.length === 0 || recentIds.has(comment.id)) {
      continue;
    }
    if (ignoreBacklog) {
      continue;
    }
    // 初回起動では、画面を開いた後に届いた新着印だけを拾う。
    if (isFirstEverObservation) {
      if (comment.isNew === true) {
        selected.push(comment);
      }
      continue;
    }
    if (hasCursorForProgram) {
      const no = toPositiveCommentNo(comment.no);
      if (no !== undefined) {
        if (no > cursor.latestCommentNo || comment.isNew === true) {
          selected.push(comment);
        }
        continue;
      }
      // システムメッセージ（no なし）は ID で重複を防ぐ。
      selected.push(comment);
      continue;
    }
    // 番組遷移: 画面に残っているものは新しい番組のコメント。
    selected.push(comment);
  }

  const observedIds = comments
    .map((comment) => comment.id)
    .filter((id) => id.length > 0);
  // 番組が変わったら前番組の ID は引き継がない（新しい側だけを残す）。
  const retainedIds =
    ignore || !hasCursorForProgram ? [] : cursor.recentCommentIds;
  const nextRecentCommentIds = Array.from(
    new Set([...retainedIds, ...observedIds]),
  ).slice(-COMMENT_CURSOR_RECENT_ID_LIMIT);

  const nextCursor: CommentCursor = {
    programId,
    latestCommentNo: ignore
      ? maxCommentNo(comments)
      : hasCursorForProgram
        ? Math.max(cursor.latestCommentNo, maxCommentNo(comments))
        : maxCommentNo(comments),
    recentCommentIds: nextRecentCommentIds,
  };

  return {
    selected,
    cursor: nextCursor,
    cursorChanged: !sameCursor(cursor, nextCursor),
  };
};
