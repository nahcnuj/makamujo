/**
 * 番組企画の実施・振り返りを、配信画面と発話へ渡す共通の値。
 * 下書きのままの企画や承認前の告知はここから作らない。
 */

import type { ProgramRecord } from "./lifecycle";

export type ProgramAnnouncementPhase = "running" | "retrospective";

export type ProgramAnnouncement = {
  id: string;
  programId: string;
  title: string;
  phase: ProgramAnnouncementPhase;
  headline: string;
  speech: string;
  /** 観測時刻（epoch ms）。表示の有効期限に使う。 */
  at: number;
  /** 振り返りのひとこと（結果・異常）。なくてもよい。 */
  summary?: string;
};

/** 発表は「見せ場」なので一定時間だけ出す。SupportPanel と同じ考え方。 */
export const PROGRAM_ANNOUNCEMENT_TTL_MS = 120_000;

export const isProgramAnnouncementVisible = (
  announcement: ProgramAnnouncement,
  now: number,
): boolean => now - announcement.at < PROGRAM_ANNOUNCEMENT_TTL_MS;

/** 実施中 / 振り返りの見出し。画面と発話で同じ呼び名を使う。 */
export const formatProgramAnnouncementHeadline = (
  title: string,
  phase: ProgramAnnouncementPhase,
  summary?: string,
): string => {
  if (phase === "running") {
    return `「${title}」開催中！`;
  }
  return summary === undefined || summary.length === 0
    ? `「${title}」終了しました`
    : `「${title}」終了：${summary}`;
};

export const formatProgramAnnouncementSpeech = (
  title: string,
  phase: ProgramAnnouncementPhase,
  summary?: string,
): string => {
  if (phase === "running") {
    return `ただいまから「${title}」を始めます。`;
  }
  return summary === undefined || summary.length === 0
    ? `「${title}」が終わりました。お疲れさまでした。`
    : `「${title}」が終わりました。${summary}`;
};

/**
 * 承認を通過した企画から、配信画面 / 発話用の発表を作る。
 * フェーズが違うときは undefined（画面には何も出さない）。
 */
export const createProgramAnnouncement = (
  record: ProgramRecord,
  phase: ProgramAnnouncementPhase,
  at: number,
  summary?: string,
): ProgramAnnouncement | undefined => {
  if (record.phase !== phase) {
    return undefined;
  }
  const title = record.title;
  const announcement: ProgramAnnouncement = {
    id: `${record.id}-${phase}-${at}`,
    programId: record.id,
    title,
    phase,
    headline: formatProgramAnnouncementHeadline(title, phase, summary),
    speech: formatProgramAnnouncementSpeech(title, phase, summary),
    at,
  };
  if (summary !== undefined && summary.length > 0) {
    announcement.summary = summary;
  }
  return announcement;
};
