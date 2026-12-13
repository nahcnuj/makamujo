/**
 * 広告 / ギフトへのお礼を、発話（字幕 + 音声）と画面表示で共有するための
 * 純粋な値と書式。匿名の応援は名前を保持しない（個人識別情報を出さない）。
 */

import { formatAdThanks, formatGiftThanks } from "./SystemSpeechScripts";

export type SupportKind = "ad" | "gift";

export type SupportAnnouncement = {
  /** 画面側が新着を判定するためのプロセス内で一意な ID。 */
  id: string;
  kind: SupportKind;
  /** 何の応援か（広告 / ギフト）。 */
  kindLabel: string;
  /** 誰からの応援か。匿名は名前を含めない。 */
  supporterLabel: string;
  anonymous: boolean;
  /** 表示してよい名前だけを持つ。匿名ではキー自体を作らない。 */
  name?: string;
  /** ギフトのお礼の場合のギフト名（例: `ハート（100pt)`）。匿名・広告では持たない。 */
  giftName?: string;
  /** 字幕と音声に共通で使うお礼の文。 */
  speech: string;
  /** 観測時刻（epoch ms）。 */
  at: number;
};

export type SupportAnnouncementInput = {
  id: string;
  kind: SupportKind;
  name?: string;
  /** ギフトのお礼の場合のギフト名。匿名・広告では渡さない。 */
  giftName?: string;
  anonymous: boolean;
  at: number;
};

/**
 * 画面に出すために、同じ人・同じ種別のお礼をまとめた値。
 * 発話はイベントごとの `SupportAnnouncement.speech` を使い、ここでは変えない。
 */
export type SupportAnnouncementSummary = {
  /** まとめた中で最新のお礼の ID（画面の key に使う）。 */
  id: string;
  kind: SupportKind;
  kindLabel: string;
  supporterLabel: string;
  anonymous: boolean;
  /** 表示してよい名前だけを持つ。匿名ではキー自体を作らない。 */
  name?: string;
  /** まとめた中で最新のギフト名。匿名・広告では持たない。 */
  giftName?: string;
  /** 直近履歴に残っている、同じ人の同じ種別のお礼の回数。 */
  count: number;
  /** まとめた中で最新の観測時刻（epoch ms）。 */
  at: number;
};

/** 公開ペイロードと画面に残す直近のお礼の件数。 */
export const SUPPORT_ANNOUNCEMENT_LIMIT = 8;

/**
 * お礼表示に残す時間。観測からこの経過後は表示から外す
 * （「連続しても消えない」表示ではなく、一定時間で消える見せ場にする）。
 */
export const SUPPORT_ANNOUNCEMENT_TTL_MS = 60_000;

/** お礼が表示中か（観測から TTL 未満なら true）。 */
export const isSupportAnnouncementVisible = (
  announcement: SupportAnnouncement,
  now: number,
): boolean => now - announcement.at < SUPPORT_ANNOUNCEMENT_TTL_MS;

export const supportKindLabel = (kind: SupportKind): string =>
  kind === "ad" ? "広告" : "ギフト";

export const supportIcon = (kind: SupportKind): string =>
  kind === "ad" ? "📣" : "🎁";

/** 匿名なら名前を出さず「匿名」にする。 */
export const formatSupportSupporterLabel = (
  name: string | undefined,
  anonymous: boolean,
): string => {
  const trimmed = name?.trim();
  if (anonymous || trimmed === undefined || trimmed.length === 0) {
    return "匿名";
  }
  return `${trimmed}さん`;
};

/**
 * 画面の見出し（例: 太郎さんから広告）。
 * ギフトで名前が分かる場合は、右下のお礼表示にギフト名も含める。
 */
export const formatSupportHeadline = (
  announcement: Pick<
    SupportAnnouncement,
    "supporterLabel" | "kindLabel" | "giftName"
  >,
): string => {
  const base = `${announcement.supporterLabel}から${announcement.kindLabel}`;
  if (announcement.giftName !== undefined) {
    return `${base}「${announcement.giftName}」`;
  }
  return base;
};

export const createSupportAnnouncement = (
  input: SupportAnnouncementInput,
): SupportAnnouncement => {
  const trimmedName = input.name?.trim();
  // 名前が無い応援（システムメッセージの欠損など）も匿名として扱い、
  // 「undefinedさん」のような表示・発話を作らない。
  const anonymous =
    input.anonymous || trimmedName === undefined || trimmedName.length === 0;
  const name = anonymous ? undefined : trimmedName;
  // ギフト名も、名前（贈り主）が分かる場合だけ保持する。
  // 匿名のお礼では個人識別情報（贈り主名）を出さない方針を同じく適用する。
  const giftName =
    anonymous || input.giftName === undefined
      ? undefined
      : input.giftName.trim();
  const speech =
    input.kind === "ad"
      ? formatAdThanks(name ?? "", anonymous)
      : formatGiftThanks(name, anonymous);

  const announcement: SupportAnnouncement = {
    id: input.id,
    kind: input.kind,
    kindLabel: supportKindLabel(input.kind),
    supporterLabel: formatSupportSupporterLabel(name, anonymous),
    anonymous,
    speech,
    at: input.at,
  };
  if (name !== undefined) {
    announcement.name = name;
  }
  if (giftName !== undefined && giftName.length > 0) {
    announcement.giftName = giftName;
  }
  return announcement;
};

/**
 * 同じ人・同じ種別のお礼を、表示用に 1 件へまとめる。
 *
 * - 入力は新しい順。まとめた行も、最初に現れた（最新の）位置に置く。
 * - 名前のある応援だけを名前でまとめる。匿名は 1 件ずつ別の応援として扱い、
 *   同じ「匿名」でも同一人物にはしない。
 * - 名前は既存の `name` を表示用に写すだけで、新しい識別子は作らない。
 */
export const summarizeSupportAnnouncements = (
  announcements: readonly SupportAnnouncement[],
): SupportAnnouncementSummary[] => {
  const summaries: SupportAnnouncementSummary[] = [];
  const namedIndex = new Map<string, number>();

  for (const announcement of announcements) {
    const name = announcement.anonymous ? undefined : announcement.name;
    if (name !== undefined) {
      const key = `${announcement.kind}\u0000${name}`;
      const existingIndex = namedIndex.get(key);
      if (existingIndex !== undefined) {
        const existing = summaries[existingIndex];
        if (existing !== undefined) {
          summaries[existingIndex] = { ...existing, count: existing.count + 1 };
        }
        continue;
      }
      namedIndex.set(key, summaries.length);
    }

    const summary: SupportAnnouncementSummary = {
      id: announcement.id,
      kind: announcement.kind,
      kindLabel: announcement.kindLabel,
      supporterLabel: announcement.supporterLabel,
      anonymous: announcement.anonymous,
      count: 1,
      at: announcement.at,
    };
    if (name !== undefined) {
      summary.name = name;
    }
    if (announcement.giftName !== undefined) {
      summary.giftName = announcement.giftName;
    }
    summaries.push(summary);
  }

  return summaries;
};

/** 新しいお礼を先頭に置き、直近 `limit` 件だけ残す。 */
export const appendSupportAnnouncement = (
  announcements: readonly SupportAnnouncement[],
  announcement: SupportAnnouncement,
  limit: number = SUPPORT_ANNOUNCEMENT_LIMIT,
): SupportAnnouncement[] => [announcement, ...announcements].slice(0, limit);
