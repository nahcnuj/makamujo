import { describe, expect, it } from "bun:test";
import {
  AWARD_MONTH,
  type AwardHistory,
  type AwardYearRecord,
  advanceAnnualAward,
  awardYearFor,
  decideAwardWinner,
  EMPTY_AWARD_HISTORY,
  findAwardYear,
  formatAwardNomineesSpeech,
  formatAwardWinnerSpeech,
  parseAwardHistory,
  upsertAwardYear,
} from "./annualAward";
import type { BuzzwordCandidate, TokenStat } from "./candidates";

const december = (year: number, day = 16): Date => new Date(year, 11, day);
const otherMonth = (year: number): Date => new Date(year, 0, 10);

const candidate = (
  word: string,
  asToWeight = 1,
  asFrom = 1,
): BuzzwordCandidate => ({
  word,
  asToWeight,
  asFrom,
  basis: `出現頻度(asToWeight)=${asToWeight}, 遷移先種類(asFrom)=${asFrom}`,
});

const stats: TokenStat[] = [
  { token: "流行語", asToWeight: 20, asFrom: 4 },
  { token: "大賞", asToWeight: 12, asFrom: 2 },
  { token: "は", asToWeight: 999, asFrom: 50 }, // 一般語は除外
];

const run = (
  overrides: Partial<Parameters<typeof advanceAnnualAward>[0]> = {},
) =>
  advanceAnnualAward({
    now: december(2026),
    stats,
    history: { ...EMPTY_AWARD_HISTORY, years: [] },
    limit: 10,
    ...overrides,
  });

describe("AWARD_MONTH / awardYearFor", () => {
  it("targets December only", () => {
    expect(AWARD_MONTH).toBe(12);
    expect(awardYearFor(december(2026))).toBe(2026);
    expect(awardYearFor(december(2025, 1))).toBe(2025);
    expect(awardYearFor(otherMonth(2026))).toBeUndefined();
    expect(awardYearFor(new Date("invalid"))).toBeUndefined();
  });
});

describe("decideAwardWinner", () => {
  it("picks the highest data score, breaking ties by transition breadth", () => {
    expect(decideAwardWinner([])).toBeUndefined();
    const winner = decideAwardWinner([
      candidate("流行語", 8, 2),
      candidate("大賞", 10, 2),
      candidate("ゲーム", 10, 5),
    ]);
    expect(winner?.word).toBe("ゲーム");
  });

  it("is deterministic for identical scores", () => {
    const first = decideAwardWinner([
      candidate("先", 5, 3),
      candidate("後", 5, 3),
    ]);
    const second = decideAwardWinner([
      candidate("先", 5, 3),
      candidate("後", 5, 3),
    ]);
    expect(first?.word).toBe(second?.word);
  });
});

describe("format speeches", () => {
  it("uses the target year and lists the nominees", () => {
    const speech = formatAwardNomineesSpeech(2026, [
      candidate("流行語"),
      candidate("大賞"),
    ]);
    expect(speech).toContain("2026");
    expect(speech).toContain("「流行語」");
    expect(speech).toContain("ノミネート候補");
    expect(formatAwardNomineesSpeech(2026, [])).toContain("まだありません");
  });

  it("explains the data basis and references the previous year", () => {
    const previous: AwardYearRecord = {
      year: 2025,
      phase: "announced",
      candidates: [candidate("昨年語")],
      winner: candidate("昨年語"),
    };
    const speech = formatAwardWinnerSpeech(
      2026,
      candidate("今年語", 30, 9),
      previous,
    );
    expect(speech).toContain("2026");
    expect(speech).toContain("「今年語」");
    expect(speech).toContain("30");
    expect(speech).toContain("「昨年語」");
  });
});

describe("advanceAnnualAward", () => {
  it("does nothing outside December", () => {
    const history = { ...EMPTY_AWARD_HISTORY, years: [] };
    const result = run({ now: otherMonth(2026), history });
    expect(result.changed).toBe(false);
    expect(result.year).toBeUndefined();
    expect(result.announcements).toEqual([]);
    expect(result.history).toBe(history);
  });

  it("runs extraction → nomination → announcement in one December start", () => {
    const result = run();
    expect(result.year).toBe(2026);
    expect(result.changed).toBe(true);
    expect(result.announcements.map((item) => item.kind)).toEqual([
      "nominees",
      "winner",
    ]);
    expect(result.announcements[0]?.text).toContain("「流行語」");
    expect(result.announcements[0]?.text).not.toContain("「は」");
    expect(result.announcements[1]?.text).toContain("大賞は「流行語」");
    const record = findAwardYear(result.history, 2026);
    expect(record?.phase).toBe("announced");
    expect(record?.candidates.map((item) => item.word)).toEqual([
      "流行語",
      "大賞",
    ]);
    expect(record?.winner?.word).toBe("流行語");
    expect(record?.startedAt).toBeDefined();
    expect(record?.announcedAt).toBeDefined();
  });

  it("is idempotent for the same year, even across process restarts", () => {
    const first = run();
    const second = run({ history: first.history, now: december(2026, 28) });
    expect(second.changed).toBe(false);
    expect(second.history).toBe(first.history);
    expect(second.announcements).toEqual([]);
    expect(second.history.years).toHaveLength(1);
  });

  it("re-runs the whole flow for a new year and keeps past results", () => {
    const first = run();
    const second = run({
      history: first.history,
      now: december(2027, 3),
      stats: [
        { token: "新語", asToWeight: 30, asFrom: 7 },
        { token: "は", asToWeight: 999, asFrom: 99 },
      ],
    });
    expect(second.changed).toBe(true);
    expect(second.announcements).toHaveLength(2);
    expect(second.announcements[1]?.text).toContain("「流行語」");
    expect(second.history.years.map((item) => item.year)).toEqual([2026, 2027]);
    expect(findAwardYear(second.history, 2026)).toEqual(
      findAwardYear(first.history, 2026),
    );
    expect(findAwardYear(second.history, 2027)?.winner?.word).toBe("新語");
  });

  it("resumes a year that only has the nomination phase", () => {
    const nominations: AwardYearRecord = {
      year: 2026,
      phase: "nominees",
      candidates: [candidate("候補", 4, 2)],
      startedAt: "2026-12-01T00:00:00.000Z",
    };
    const history: AwardHistory = {
      version: 1,
      years: [nominations],
    };
    const result = run({
      history,
      now: december(2026, 20),
      // 再実行時に統計が空でも、記録済みの候補から大賞を決める。
      stats: [],
    });
    expect(result.changed).toBe(true);
    expect(result.announcements.map((item) => item.kind)).toEqual(["winner"]);
    expect(findAwardYear(result.history, 2026)?.winner?.word).toBe("候補");
  });

  it("does not record a year without candidates", () => {
    const result = run({
      stats: [{ token: "は", asToWeight: 100, asFrom: 9 }],
    });
    expect(result.changed).toBe(false);
    expect(result.announcements).toEqual([]);
    expect(result.history.years).toEqual([]);
  });

  it("respects the nominee limit from the caller", () => {
    const result = run({ limit: 1 });
    expect(findAwardYear(result.history, 2026)?.candidates).toHaveLength(1);
  });
});

describe("history helpers", () => {
  it("upserts years in ascending order without duplicates", () => {
    const history = upsertAwardYear(
      { version: 1, years: [candidateYear(2027)] },
      candidateYear(2025),
    );
    expect(history.years.map((item) => item.year)).toEqual([2025, 2027]);
    const replaced = upsertAwardYear(history, {
      ...candidateYear(2025),
      phase: "announced",
      winner: candidate("更新", 1),
    });
    expect(replaced.years.map((item) => item.year)).toEqual([2025, 2027]);
    expect(findAwardYear(replaced, 2025)?.phase).toBe("announced");
  });

  it("parses saved history and drops invalid or duplicate records", () => {
    const valid = {
      year: 2026,
      phase: "announced",
      candidates: [
        { word: "流行語", asToWeight: 10, asFrom: 3, basis: "root" },
        { word: "", asToWeight: 99, asFrom: 9 },
      ],
      winner: { word: "流行語", asToWeight: 10, asFrom: 3, basis: "root" },
      startedAt: "2026-12-01T00:00:00.000Z",
      announcedAt: "2026-12-31T00:00:00.000Z",
    };
    const parsed = parseAwardHistory({
      version: 1,
      years: [valid, valid, { year: "bad" }, null],
    });
    expect(parsed.years).toHaveLength(1);
    expect(parsed.years[0]?.candidates).toHaveLength(1);
    expect(parsed.years[0]?.winner?.word).toBe("流行語");
    expect(parseAwardHistory(undefined).years).toEqual([]);
    expect(parseAwardHistory({ years: "bad" }).years).toEqual([]);
  });

  it("downgrades an announced record without a winner to nominees", () => {
    const parsed = parseAwardHistory({
      years: [{ year: 2026, phase: "announced", candidates: [] }],
    });
    expect(parsed.years[0]?.phase).toBe("nominees");
  });

  it("ignores an unknown history version but keeps the current one", () => {
    expect(parseAwardHistory({ version: 99, years: [] }).version).toBe(1);
  });
});

const candidateYear = (year: number): AwardYearRecord => ({
  year,
  phase: "nominees",
  candidates: [candidate(`語${year}`, year)],
});
