/**
 * 馬可無序流行語大賞を毎年の定例企画として回すための純粋ロジック。
 *
 * - 起動（12月）ごとにその年の企画を 1 回だけ立ち上げる（冪等）。
 * - 候補・大賞はモデルの統計だけから決める（投票はしない）。
 * - 言語モデルには日時データが無いので、対象は稼働開始からの全期間とする。
 * - 年ごとの結果（ノミネート・大賞）は履歴として残し、翌年以降から参照できる。
 */

import {
  type BuzzwordCandidate,
  extractBuzzwordCandidates,
  type TokenStat,
} from "./candidates";

/** 企画が自動で立ち上がる月（12月）。 */
export const AWARD_MONTH = 12;
export const AWARD_HISTORY_VERSION = 1;

export type AwardPhase = "nominees" | "announced";
export type AwardAnnouncementKind = "nominees" | "winner";

/** 1 年分の結果。ノミネート発表後は phase="nominees"、大賞発表後は announced。 */
export type AwardYearRecord = {
  year: number;
  phase: AwardPhase;
  candidates: BuzzwordCandidate[];
  winner?: BuzzwordCandidate;
  startedAt?: string;
  announcedAt?: string;
};

/** 過去年を含む永続化対象の履歴（year の昇順）。 */
export type AwardHistory = {
  version: typeof AWARD_HISTORY_VERSION;
  years: AwardYearRecord[];
};

export const EMPTY_AWARD_HISTORY: AwardHistory = {
  version: AWARD_HISTORY_VERSION,
  years: [],
};

export type AwardAnnouncement = {
  kind: AwardAnnouncementKind;
  year: number;
  text: string;
};

export type AnnualAwardInput = {
  now: Date;
  stats: readonly TokenStat[];
  history: AwardHistory;
  limit?: number;
};

export type AnnualAwardResult = {
  /** 12月でなければ undefined。12月なら対象年。 */
  year?: number;
  history: AwardHistory;
  announcements: AwardAnnouncement[];
  /** 状態が変わった（＝今年の企画を進めた）ときだけ true。 */
  changed: boolean;
};

/** 12月なら対象年を返す。それ以外や不正な日付は undefined。 */
export const awardYearFor = (now: Date): number | undefined => {
  if (!Number.isFinite(now.getTime())) return undefined;
  return now.getMonth() + 1 === AWARD_MONTH ? now.getFullYear() : undefined;
};

/** 指定年の記録を探す。 */
export const findAwardYear = (
  history: AwardHistory,
  year: number,
): AwardYearRecord | undefined =>
  history.years.find((record) => record.year === year);

/** 年の昇順で記録を挿入 / 置換する（同じ年は 1 件だけ）。 */
export const upsertAwardYear = (
  history: AwardHistory,
  record: AwardYearRecord,
): AwardHistory => ({
  version: AWARD_HISTORY_VERSION,
  years: [
    ...history.years.filter((item) => item.year !== record.year),
    record,
  ].sort((a, b) => a.year - b.year),
});

/**
 * 大賞をデータだけで決める。候補の並び（＝頻度順）を主とし、
 * asToWeight → asFrom → 元の順序の順で決めるため結果は決定的。
 */
export const decideAwardWinner = (
  candidates: readonly BuzzwordCandidate[],
): BuzzwordCandidate | undefined => {
  const ranked = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort(
      (a, b) =>
        b.candidate.asToWeight - a.candidate.asToWeight ||
        b.candidate.asFrom - a.candidate.asFrom ||
        a.index - b.index,
    );
  return ranked[0]?.candidate;
};

/** 直近の発表済みの年（指定年より前）を返す。 */
export const mostRecentAnnouncedYear = (
  history: AwardHistory,
  beforeYear: number,
): AwardYearRecord | undefined => {
  const previous = history.years.filter(
    (record) => record.phase === "announced" && record.year < beforeYear,
  );
  return previous[previous.length - 1];
};

export const formatAwardNomineesSpeech = (
  year: number,
  candidates: readonly BuzzwordCandidate[],
): string => {
  if (candidates.length === 0) return "流行語大賞の候補はまだありません。";
  const words = candidates
    .map((candidate) => `「${candidate.word}」`)
    .join("、");
  return `馬可無序流行語大賞${year}、ノミネート候補を発表します。${words}です。`;
};

export const formatAwardWinnerSpeech = (
  year: number,
  winner: BuzzwordCandidate,
  previous?: AwardYearRecord,
): string => {
  const previousLine =
    previous?.winner !== undefined
      ? `昨年の大賞は「${previous.winner.word}」でした。`
      : "";
  return `馬可無序流行語大賞${year}、大賞は「${winner.word}」でした。根拠は出現頻度${winner.asToWeight}、遷移先の広がり${winner.asFrom}です。${previousLine}みなさんありがとうございました。`;
};

/**
 * 12月の企画を進める（純関数・年ごとに冪等）。
 *
 * - 12月でない / その年が既に announced / 候補が 0 件のときは何もしない。
 * - その年の記録が無ければ候補を抽出してノミネート発表の記録を作る。
 * - 引き続き統計から大賞を決め、発表して記録を完成させる。
 * - 記録がノミネート止まりなら、保存済みの候補から大賞発表だけを行う。
 *
 * 1 回の呼び出しで両段階を進めるので、プロセスが 12 月に 1 回だけ起動しても
 * 候補抽出→ノミネート発表→大賞発表まで完了する。翌年は別の年として
 * 同じ関数を再実行でき、過去年の記録は変更しない。
 */
export const advanceAnnualAward = (
  input: AnnualAwardInput,
): AnnualAwardResult => {
  const year = awardYearFor(input.now);
  if (year === undefined) {
    return {
      history: input.history,
      announcements: [],
      changed: false,
    };
  }

  const existing = findAwardYear(input.history, year);
  if (existing?.phase === "announced") {
    return { year, history: input.history, announcements: [], changed: false };
  }

  const candidates =
    existing?.candidates ??
    extractBuzzwordCandidates(input.stats, { limit: input.limit });
  if (candidates.length === 0) {
    return { year, history: input.history, announcements: [], changed: false };
  }

  const startedAt = existing?.startedAt ?? input.now.toISOString();
  const nominations: AwardYearRecord = {
    year,
    phase: "nominees",
    candidates,
    startedAt,
  };
  const announcements: AwardAnnouncement[] =
    existing === undefined
      ? [
          {
            kind: "nominees",
            year,
            text: formatAwardNomineesSpeech(year, candidates),
          },
        ]
      : [];

  const winner = decideAwardWinner(candidates);
  if (winner === undefined) {
    return { year, history: input.history, announcements: [], changed: false };
  }

  const completed: AwardYearRecord = {
    ...nominations,
    phase: "announced",
    winner,
    announcedAt: input.now.toISOString(),
  };
  announcements.push({
    kind: "winner",
    year,
    text: formatAwardWinnerSpeech(
      year,
      winner,
      mostRecentAnnouncedYear(input.history, year),
    ),
  });

  return {
    year,
    history: upsertAwardYear(input.history, completed),
    announcements,
    changed: true,
  };
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const asNonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const parseCandidate = (value: unknown): BuzzwordCandidate | undefined => {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const word = asNonEmptyString(record.word);
  if (word === undefined) return undefined;
  return {
    word,
    asToWeight: asFiniteNumber(record.asToWeight) ?? 0,
    asFrom: asFiniteNumber(record.asFrom) ?? 0,
    basis: asNonEmptyString(record.basis) ?? "",
  };
};

const parseYearRecord = (value: unknown): AwardYearRecord | undefined => {
  const record = asRecord(value);
  if (record === undefined) return undefined;
  const year = asFiniteNumber(record.year);
  if (year === undefined || !Number.isInteger(year)) return undefined;
  const candidates = Array.isArray(record.candidates)
    ? record.candidates
        .map(parseCandidate)
        .filter((item): item is BuzzwordCandidate => item !== undefined)
    : [];
  const phase: AwardPhase =
    record.phase === "announced" ? "announced" : "nominees";
  const winner =
    phase === "announced" ? parseCandidate(record.winner) : undefined;
  const parsed: AwardYearRecord = {
    year,
    phase: winner === undefined && phase === "announced" ? "nominees" : phase,
    candidates,
    startedAt: asNonEmptyString(record.startedAt),
    announcedAt: asNonEmptyString(record.announcedAt),
  };
  if (winner !== undefined) parsed.winner = winner;
  return parsed;
};

/** 壊れた JSON でも起動が落ちないように、不正な項目を落として読み込む。 */
export const parseAwardHistory = (raw: unknown): AwardHistory => {
  const record = asRecord(raw);
  const years = Array.isArray(record?.years)
    ? record.years
        .map(parseYearRecord)
        .filter((item): item is AwardYearRecord => item !== undefined)
    : [];
  const unique = new Map<number, AwardYearRecord>();
  for (const item of years) {
    if (!unique.has(item.year)) unique.set(item.year, item);
  }
  return {
    version: AWARD_HISTORY_VERSION,
    years: [...unique.values()].sort((a, b) => a.year - b.year),
  };
};
