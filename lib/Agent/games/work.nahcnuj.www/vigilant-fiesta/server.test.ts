import { describe, expect, it } from "bun:test";
import { buildSightResult, GAME_HOME_URL } from "./server";

describe("vigilant-fiesta buildSightResult", () => {
  it("parses score and level from HUD text", () => {
    const result = buildSightResult({
      screen: "playing",
      scoreText: "Score: 1,234",
      levelText: "Level: 5",
      url: GAME_HOME_URL,
      title: "落ち物パズルゲーム・蘇",
      selectedText: "",
      timestamp: 1,
      consentRequired: false,
    });
    expect(result.screen).toBe("playing");
    expect(result.score).toBe(1234);
    expect(result.level).toBe(5);
    expect(result.consentRequired).toBe(false);
  });

  it("returns NaN when labels are missing", () => {
    const result = buildSightResult({
      screen: "title",
      scoreText: "",
      levelText: "",
      url: GAME_HOME_URL,
      title: "t",
      selectedText: "",
      timestamp: 0,
      consentRequired: true,
    });
    expect(Number.isNaN(result.score)).toBe(true);
    expect(result.scoreRational).toBeUndefined();
    expect(Number.isNaN(result.level)).toBe(true);
    expect(result.consentRequired).toBe(true);
  });

  it("parses fractional HUD scores without rounding", () => {
    const result = buildSightResult({
      screen: "playing",
      scoreText: "Score: 1/3",
      levelText: "Level: 2",
      url: GAME_HOME_URL,
      title: "t",
      selectedText: "",
      timestamp: 1,
      consentRequired: false,
    });
    expect(result.score).toBeCloseTo(1 / 3);
    expect(result.scoreRational).toBe("1/3");
  });

  it("prefers the exact fraction over the rounded decimal on result", () => {
    const result = buildSightResult({
      screen: "result",
      scoreText: "Score: 0.33 (1/3)",
      levelText: "Level: 2",
      url: GAME_HOME_URL,
      title: "t",
      selectedText: "",
      timestamp: 1,
      consentRequired: false,
    });
    expect(result.scoreRational).toBe("1/3");
    expect(result.score).toBeCloseTo(1 / 3);
  });

  it("parses negative integer scores and legacy decimal result text", () => {
    expect(
      buildSightResult({
        screen: "playing",
        scoreText: "Score: -4",
        levelText: "Level: 1",
        url: GAME_HOME_URL,
        title: "t",
        selectedText: "",
        timestamp: 1,
        consentRequired: false,
      }).scoreRational,
    ).toBe("-4");
    expect(
      buildSightResult({
        screen: "result",
        scoreText: "Score: 0.75",
        levelText: "Level: 1",
        url: GAME_HOME_URL,
        title: "t",
        selectedText: "",
        timestamp: 1,
        consentRequired: false,
      }).scoreRational,
    ).toBe("3/4");
  });
});
