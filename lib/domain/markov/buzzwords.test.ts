import { describe, expect, it } from "bun:test";
import {
  BUZZWORD_EXCLUSION_CRITERIA,
  extractBuzzwordCandidates,
  isBuzzwordCandidateToken,
  isGeneralWord,
  isSystemOrNoiseToken,
  mayContainPersonalInfo,
} from "./buzzwords";

describe("isSystemOrNoiseToken", () => {
  it("rejects n-gram context keys (internal representation)", () => {
    expect(isSystemOrNoiseToken("ベージュ\u0000パンティー")).toBe(true);
  });

  it("rejects punctuation-only tokens", () => {
    expect(isSystemOrNoiseToken("。")).toBe(true);
    expect(isSystemOrNoiseToken("！")).toBe(true);
    expect(isSystemOrNoiseToken("...")).toBe(true);
  });

  it("rejects number-only tokens", () => {
    expect(isSystemOrNoiseToken("123")).toBe(true);
    expect(isSystemOrNoiseToken("１２３")).toBe(true);
  });

  it("rejects urls, mentions, commands, hashtags", () => {
    expect(isSystemOrNoiseToken("https://example.com")).toBe(true);
    expect(isSystemOrNoiseToken("@someone")).toBe(true);
    expect(isSystemOrNoiseToken("#tag")).toBe(true);
    expect(isSystemOrNoiseToken("/help")).toBe(true);
  });

  it("rejects ascii-id-like tokens", () => {
    expect(isSystemOrNoiseToken("user_name-123")).toBe(true);
  });

  it("keeps normal Japanese words", () => {
    expect(isSystemOrNoiseToken("パンティー")).toBe(false);
    expect(isSystemOrNoiseToken("配信")).toBe(false);
  });
});

describe("isGeneralWord", () => {
  it("rejects common particles and auxiliaries", () => {
    for (const w of [
      "は",
      "が",
      "を",
      "に",
      "で",
      "と",
      "です",
      "ます",
      "する",
    ]) {
      expect(isGeneralWord(w)).toBe(true);
    }
  });

  it("does not reject content words", () => {
    for (const w of ["パンティー", "配信", "ゲーム", "冒険"]) {
      expect(isGeneralWord(w)).toBe(false);
    }
  });
});

describe("mayContainPersonalInfo", () => {
  it("detects emails/handles/urls/long digit sequences", () => {
    expect(mayContainPersonalInfo("user@example.com")).toBe(true);
    expect(mayContainPersonalInfo("@alice")).toBe(true);
    expect(mayContainPersonalInfo("https://example.com/x")).toBe(true);
    expect(mayContainPersonalInfo("id123456")).toBe(true);
  });

  it("does not flag normal words", () => {
    expect(mayContainPersonalInfo("配信")).toBe(false);
  });
});

describe("isBuzzwordCandidateToken", () => {
  it("accepts meaningful content words", () => {
    expect(isBuzzwordCandidateToken("パンティー")).toBe(true);
    expect(isBuzzwordCandidateToken("初見")).toBe(true);
  });

  it("rejects 1-char tokens, general words, and system tokens", () => {
    expect(isBuzzwordCandidateToken("の")).toBe(false);
    expect(isBuzzwordCandidateToken("。")).toBe(false);
    expect(isBuzzwordCandidateToken("する")).toBe(false);
    expect(isBuzzwordCandidateToken("a")).toBe(false);
  });
});

describe("extractBuzzwordCandidates", () => {
  const stats = [
    { token: "。", asFrom: 0, asToWeight: 100 },
    { token: "は", asFrom: 0, asToWeight: 80 },
    { token: "パンティー", asFrom: 3, asToWeight: 50 },
    { token: "する", asFrom: 2, asToWeight: 40 },
    { token: "配信", asFrom: 5, asToWeight: 30 },
    { token: "ベージュ\u0000パンティー", asFrom: 1, asToWeight: 25 },
    { token: "https://example.com", asFrom: 0, asToWeight: 20 },
    { token: "user@example.com", asFrom: 0, asToWeight: 20 },
    { token: "12345", asFrom: 0, asToWeight: 18 },
    { token: "初見", asFrom: 1, asToWeight: 15 },
    { token: "冒険", asFrom: 4, asToWeight: 15 },
    { token: "@someone", asFrom: 0, asToWeight: 12 },
  ];

  it("filters out general/system/personal tokens and ranks by frequency", () => {
    const result = extractBuzzwordCandidates(stats, { limit: 10 });
    expect(result.map((r) => r.token)).toEqual([
      "パンティー",
      "配信",
      "冒険",
      "初見",
    ]);
  });

  it("includes basis with frequency and transition info", () => {
    const result = extractBuzzwordCandidates(stats, { limit: 1 });
    expect(result[0]).toEqual({
      token: "パンティー",
      asToWeight: 50,
      asFrom: 3,
      basis: "出現頻度(asToWeight)=50, 遷移先種類(asFrom)=3",
    });
  });

  it("respects limit", () => {
    const result = extractBuzzwordCandidates(stats, { limit: 2 });
    expect(result).toHaveLength(2);
  });

  it("breaks ties by asFrom desc", () => {
    const tied = [
      { token: "冒険", asFrom: 1, asToWeight: 10 },
      { token: "配信", asFrom: 5, asToWeight: 10 },
    ];
    const result = extractBuzzwordCandidates(tied, { limit: 10 });
    expect(result.map((r) => r.token)).toEqual(["配信", "冒険"]);
  });

  it("does not mutate input", () => {
    const copy = stats.map((s) => ({ ...s }));
    extractBuzzwordCandidates(stats, { limit: 10 });
    expect(stats).toEqual(copy);
  });

  it("defaults to limit 10", () => {
    const many = Array.from({ length: 20 }, (_, i) => ({
      token: `単語${i}`,
      asFrom: 1,
      asToWeight: 100 - i,
    }));
    expect(extractBuzzwordCandidates(many)).toHaveLength(10);
  });
});

describe("BUZZWORD_EXCLUSION_CRITERIA", () => {
  it("documents exclusion criteria explicitly", () => {
    expect(BUZZWORD_EXCLUSION_CRITERIA.length).toBeGreaterThanOrEqual(5);
    expect(BUZZWORD_EXCLUSION_CRITERIA.join("\n")).toContain("助詞");
    expect(BUZZWORD_EXCLUSION_CRITERIA.join("\n")).toContain("個人特定");
  });
});
