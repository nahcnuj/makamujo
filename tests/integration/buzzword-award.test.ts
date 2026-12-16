import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AnnualAwardPorts,
  createAnnualAwardRunner,
} from "../../composition/annualBuzzwordAward";
import {
  BUZZWORD_AWARD_HISTORY_BASENAME,
  loadAwardHistory,
  saveAwardHistory,
} from "../../lib/application/buzzwordAwardHistoryStore";
import type { AwardAnnouncement } from "../../lib/domain/buzzword/annualAward";
import type { TokenStat } from "../../lib/domain/buzzword/candidates";

let dir: string;
let historyPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "buzzword-award-integration-"));
  historyPath = join(dir, BUZZWORD_AWARD_HISTORY_BASENAME);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const stats: TokenStat[] = [
  { token: "今年の言葉", asToWeight: 30, asFrom: 6 },
  { token: "去年の言葉", asToWeight: 12, asFrom: 2 },
  { token: "は", asToWeight: 999, asFrom: 99 },
];

const createRunner = (
  now: Date,
  nextStats: readonly TokenStat[] = stats,
): {
  ports: AnnualAwardPorts;
  announcements: AwardAnnouncement[];
  errors: unknown[];
} => {
  const announcements: AwardAnnouncement[] = [];
  const errors: unknown[] = [];
  const ports: AnnualAwardPorts = {
    clock: () => now,
    readTokenStats: () => nextStats,
    loadHistory: () => loadAwardHistory(historyPath),
    saveHistory: (history) => saveAwardHistory(historyPath, history),
    announce: (announcement) => {
      announcements.push(announcement);
    },
    onError: (error) => {
      errors.push(error);
    },
  };
  return { ports, announcements, errors };
};

describe("annual buzzword award persistence", () => {
  it("keeps nominees and winner per year across restarts", async () => {
    const first = createRunner(new Date(2026, 11, 3));
    const firstResult = await createAnnualAwardRunner(first.ports).tick();
    expect(firstResult?.changed).toBe(true);
    expect(first.announcements.map((item) => item.kind)).toEqual([
      "nominees",
      "winner",
    ]);
    expect(first.errors).toEqual([]);

    const saved = JSON.parse(readFileSync(historyPath, "utf8"));
    expect(saved.years.map((item: { year: number }) => item.year)).toEqual([
      2026,
    ]);
    expect(saved.years[0].winner.word).toBe("今年の言葉");

    // プロセス再起動を想定：同じ 12 月に回しても発話も記録も増えない。
    const restarted = createRunner(new Date(2026, 11, 31));
    const again = await createAnnualAwardRunner(restarted.ports).tick();
    expect(again?.changed).toBe(false);
    expect(restarted.announcements).toEqual([]);

    // 翌年は新しい企画として再実行し、過去年の結果は残る。
    const nextYear = createRunner(new Date(2027, 11, 1), [
      { token: "新語", asToWeight: 50, asFrom: 8 },
    ]);
    const nextResult = await createAnnualAwardRunner(nextYear.ports).tick();
    expect(nextResult?.changed).toBe(true);
    expect(nextYear.announcements).toHaveLength(2);
    expect(nextYear.announcements[1]?.text).toContain("「今年の言葉」");
    const finalHistory = loadAwardHistory(historyPath);
    expect(finalHistory.years.map((item) => item.year)).toEqual([2026, 2027]);
    expect(finalHistory.years[0]?.candidates.map((item) => item.word)).toEqual([
      "今年の言葉",
      "去年の言葉",
    ]);
    expect(finalHistory.years[1]?.winner?.word).toBe("新語");
  });

  it("starts fresh without crashing when the history file is corrupt", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(historyPath, "{broken");
    const h = createRunner(new Date(2026, 11, 10));
    const result = await createAnnualAwardRunner(h.ports).tick();
    expect(result?.changed).toBe(true);
    expect(h.errors).toEqual([]);
    expect(loadAwardHistory(historyPath).years).toHaveLength(1);
  });
});
