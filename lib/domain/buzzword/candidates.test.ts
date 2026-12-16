import { describe, expect, it } from "bun:test";
import {
  BUZZWORD_EXCLUSION_CRITERIA,
  extractBuzzwordCandidates,
  isBuzzwordCandidateToken,
  isGeneralWord,
  isSystemOrNoiseToken,
  mayContainPersonalInfo,
  type TokenStat,
} from "./candidates";

const stat = (token: string, asToWeight: number, asFrom = 1): TokenStat => ({
  token,
  asToWeight,
  asFrom,
});

describe("isSystemOrNoiseToken", () => {
  it("rejects n-gram context keys, symbols, digits and identifiers", () => {
    for (const token of [
      "a\u0000b",
      "。",
      "123",
      "１２３",
      "https://example.com",
      "@someone",
      "#tag",
      "/command",
      "user_123",
      "  ",
    ]) {
      expect(isSystemOrNoiseToken(token)).toBe(true);
    }
  });

  it("accepts ordinary Japanese words", () => {
    expect(isSystemOrNoiseToken("流行語")).toBe(false);
    expect(isSystemOrNoiseToken("ゲーム")).toBe(false);
  });
});

describe("mayContainPersonalInfo", () => {
  it("flags handles, urls, long digit runs and mail-like tokens", () => {
    expect(mayContainPersonalInfo("user@example.com")).toBe(true);
    expect(mayContainPersonalInfo("http://example.com")).toBe(true);
    expect(mayContainPersonalInfo("123456")).toBe(true);
    expect(mayContainPersonalInfo("@user")).toBe(true);
  });

  it("does not flag short ordinary words", () => {
    expect(mayContainPersonalInfo("馬可無序")).toBe(false);
  });
});

describe("isGeneralWord", () => {
  it("excludes function words and normalizes full-width text", () => {
    expect(isGeneralWord("は")).toBe(true);
    expect(isGeneralWord("です")).toBe(true);
    expect(isGeneralWord("する")).toBe(true);
    expect(isGeneralWord("それ")).toBe(true);
    expect(isGeneralWord("こと")).toBe(true);
    expect(isGeneralWord("ｆｕｌｌ")).toBe(false);
  });
});

describe("isBuzzwordCandidateToken", () => {
  it("keeps meaningful Japanese words and drops noise/general words", () => {
    expect(isBuzzwordCandidateToken("流行語")).toBe(true);
    expect(isBuzzwordCandidateToken("した")).toBe(true);
    for (const token of ["は", "。", "123", "@user", "あ", "abc"]) {
      expect(isBuzzwordCandidateToken(token)).toBe(false);
    }
  });
});

describe("extractBuzzwordCandidates", () => {
  it("ranks by transition weight then breadth, with a stable basis", () => {
    const candidates = extractBuzzwordCandidates([
      stat("配信", 1),
      stat("流行語", 10, 3),
      stat("大賞", 10, 8),
      stat("ゲーム", 4, 2),
      stat("は", 999, 999),
      stat("@someone", 500, 500),
    ]);
    expect(candidates.map((item) => item.word)).toEqual([
      "大賞",
      "流行語",
      "ゲーム",
      "配信",
    ]);
    expect(candidates[0]?.basis).toContain("(asToWeight)=10");
    expect(candidates[0]?.basis).toContain("(asFrom)=8");
  });

  it("limits the number of nominees and treats a negative limit as zero", () => {
    const stats = [stat("流行語", 5), stat("大賞", 4), stat("ゲーム", 3)];
    expect(extractBuzzwordCandidates(stats, { limit: 2 })).toHaveLength(2);
    expect(extractBuzzwordCandidates(stats, { limit: 0 })).toHaveLength(0);
    expect(extractBuzzwordCandidates(stats, { limit: -3 })).toHaveLength(0);
  });

  it("does not mutate the input stats", () => {
    const stats = [stat("流行語", 1), stat("大賞", 9)];
    extractBuzzwordCandidates(stats);
    expect(stats.map((item) => item.token)).toEqual(["流行語", "大賞"]);
  });

  it("documents the exclusion criteria for operators", () => {
    expect(BUZZWORD_EXCLUSION_CRITERIA.length).toBeGreaterThan(0);
    for (const criterion of BUZZWORD_EXCLUSION_CRITERIA) {
      expect(criterion.length).toBeGreaterThan(0);
    }
  });
});
