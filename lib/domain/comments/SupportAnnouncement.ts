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
  /** 字幕と音声に共通で使うお礼の文。 */
  speech: string;
  /** 観測時刻（epoch ms）。 */
  at: number;
};

export type SupportAnnouncementInput = {
  id: string;
  kind: SupportKind;
  name?: string;
  anonymous: boolean;
  at: number;
};

/** 公開ペイロードと画面に残す直近のお礼の件数。 */
export const SUPPORT_ANNOUNCEMENT_LIMIT = 8;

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

/** 画面の見出し（例: 太郎さんから広告）。 */
export const formatSupportHeadline = (
  announcement: SupportAnnouncement,
): string => `${announcement.supporterLabel}から${announcement.kindLabel}`;

export const createSupportAnnouncement = (
  input: SupportAnnouncementInput,
): SupportAnnouncement => {
  const trimmedName = input.name?.trim();
  // 名前が無い応援（システムメッセージの欠損など）も匿名として扱い、
  // 「undefinedさん」のような表示・発話を作らない。
  const anonymous =
    input.anonymous || trimmedName === undefined || trimmedName.length === 0;
  const name = anonymous ? undefined : trimmedName;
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
  return announcement;
};

/** 新しいお礼を先頭に置き、直近 `limit` 件だけ残す。 */
export const appendSupportAnnouncement = (
  announcements: readonly SupportAnnouncement[],
  announcement: SupportAnnouncement,
  limit: number = SUPPORT_ANNOUNCEMENT_LIMIT,
): SupportAnnouncement[] => [announcement, ...announcements].slice(0, limit);
