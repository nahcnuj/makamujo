/**
 * 定例企画のスケジュール。JST（UTC+9、夏時間なし）の月日・時刻で年次繰り返しを
 * 表現し、「いつ何をするか」を純関数で求める。タイマーや I/O は持たない。
 */

/** 日本の定例番組は夏時間を使わないので固定オフセットで扱う。 */
export const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/**
 * 長期停止後に何年分もの企画を一気に作らないための遡及上限。
 * 立案は開始の 7 日前なので、それより前の開始はもう企画しない。
 */
export const PROGRAM_SCHEDULE_LOOKBACK_MS = 7 * 24 * 60 * 60_000;

export type ProgramScheduleRule = {
  id: string;
  title: string;
  description: string;
  /** 1〜12。JST の月。 */
  month: number;
  /** 1〜31。存在しない日（例: 2/30, 閏年でない 2/29）の年は飛ばす。 */
  day: number;
  /** 0〜23。JST の時。 */
  hour: number;
  /** 0〜59。JST の分。 */
  minute: number;
  durationMinutes: number;
  /** 立案のタイミング（開始の何 ms 前か）。 */
  planLeadMs: number;
  /** 告知の下書きを作る時点（開始の何 ms 前か）。 */
  announcementLeadMs: number;
};

export type ProgramScheduleAction = "plan" | "announce" | "start" | "finish";

export type DueProgramScheduleAction = {
  key: string;
  ruleId: string;
  action: ProgramScheduleAction;
  dueAt: number;
  startAt: number;
  endAt: number;
};

const ACTION_LEAD: Record<
  ProgramScheduleAction,
  (rule: ProgramScheduleRule) => number
> = {
  plan: (rule) => rule.planLeadMs,
  announce: (rule) => rule.announcementLeadMs,
  start: () => 0,
  finish: (rule) => -rule.durationMinutes * 60_000,
};

const ACTIONS: readonly ProgramScheduleAction[] = [
  "plan",
  "announce",
  "start",
  "finish",
];

export const scheduleActionKey = (
  ruleId: string,
  action: ProgramScheduleAction,
  startAt: number,
): string => `${action}:${ruleId}:${startAt}`;

/** 年次ルールの開始時刻（epoch ms）。その年に指定日が無ければ undefined。 */
export const occurrenceStartUtcMs = (
  rule: ProgramScheduleRule,
  year: number,
): number | undefined => {
  const utcMs = Date.UTC(
    year,
    rule.month - 1,
    rule.day,
    rule.hour,
    rule.minute,
  );
  const date = new Date(utcMs);
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== rule.month ||
    date.getUTCDate() !== rule.day
  ) {
    return undefined;
  }
  return utcMs - JST_OFFSET_MS;
};

/**
 * `now` までに期限が来て、まだ処理していない行動を古い順に返す。
 * 処理済みは永続化した key で dedupe するので、再起動や二重 tick でも
 * 同じ企画を二重に作らない。
 */
export const findDueProgramScheduleActions = (
  rules: readonly ProgramScheduleRule[],
  now: number,
  completedKeys: readonly string[],
): DueProgramScheduleAction[] => {
  if (!Number.isFinite(now)) return [];
  const completed = new Set(completedKeys);
  const currentYear = new Date(now).getUTCFullYear();
  const due: DueProgramScheduleAction[] = [];

  for (let year = currentYear - 1; year <= currentYear + 2; year += 1) {
    for (const rule of rules) {
      const startAt = occurrenceStartUtcMs(rule, year);
      if (startAt === undefined) continue;
      if (startAt < now - PROGRAM_SCHEDULE_LOOKBACK_MS) continue;
      const endAt = startAt + rule.durationMinutes * 60_000;
      for (const action of ACTIONS) {
        const dueAt = startAt - ACTION_LEAD[action](rule);
        if (dueAt > now) continue;
        const key = scheduleActionKey(rule.id, action, startAt);
        if (completed.has(key)) continue;
        due.push({ key, ruleId: rule.id, action, dueAt, startAt, endAt });
      }
    }
  }

  return due.sort((left, right) =>
    left.dueAt === right.dueAt
      ? left.key.localeCompare(right.key)
      : left.dueAt - right.dueAt,
  );
};
