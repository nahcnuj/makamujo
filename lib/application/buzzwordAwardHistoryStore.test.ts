import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AwardHistory,
  EMPTY_AWARD_HISTORY,
} from "../domain/buzzword/annualAward";
import {
  BUZZWORD_AWARD_HISTORY_BASENAME,
  loadAwardHistory,
  saveAwardHistory,
} from "./buzzwordAwardHistoryStore";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "buzzword-award-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const history: AwardHistory = {
  version: 1,
  years: [
    {
      year: 2026,
      phase: "announced",
      candidates: [
        {
          word: "流行語",
          asToWeight: 20,
          asFrom: 4,
          basis: "root",
        },
      ],
      winner: { word: "流行語", asToWeight: 20, asFrom: 4, basis: "root" },
      startedAt: "2026-12-01T00:00:00.000Z",
      announcedAt: "2026-12-31T00:00:00.000Z",
    },
  ],
};

describe("buzzwordAwardHistoryStore", () => {
  it("names the persisted history", () => {
    expect(BUZZWORD_AWARD_HISTORY_BASENAME).toBe("buzzword-award-history.json");
  });

  it("starts empty when the file is missing", () => {
    expect(loadAwardHistory(join(dir, "missing.json"))).toEqual(
      EMPTY_AWARD_HISTORY,
    );
  });

  it("creates the parent directory and round-trips all years", () => {
    const path = join(dir, "nested", "var", BUZZWORD_AWARD_HISTORY_BASENAME);
    saveAwardHistory(path, {
      ...history,
      years: [
        ...history.years,
        {
          year: 2025,
          phase: "nominees",
          candidates: history.years[0]?.candidates ?? [],
        },
      ],
    });
    expect(loadAwardHistory(path).years.map((item) => item.year)).toEqual([
      2025, 2026,
    ]);
  });

  it("starts fresh on corrupt JSON without throwing", () => {
    const path = join(dir, BUZZWORD_AWARD_HISTORY_BASENAME);
    writeFileSync(path, "{not json");
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(loadAwardHistory(path)).toEqual(EMPTY_AWARD_HISTORY);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("leaves no temporary file behind after an atomic save", () => {
    const path = join(dir, BUZZWORD_AWARD_HISTORY_BASENAME);
    saveAwardHistory(path, history);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(history);
    expect(readdirSync(dir)).toEqual([BUZZWORD_AWARD_HISTORY_BASENAME]);
  });
});
