import { describe, expect, it } from "bun:test";
import Component from "./ReactComponent";
import type { State } from "./State";

const baseState = {
  screen: "playing" as const,
  score: 0,
  level: 1,
  scoreText: "Score: 0",
  levelText: "Level: 1",
  url: "https://www.nahcnuj.work/vigilant-fiesta/",
  title: "落ち物パズルゲーム・蘇",
  selectedText: "",
  timestamp: 0,
  consentRequired: false,
} satisfies State;

const renderHtml = (state: State): string => {
  const node = Component({ state }) as unknown;
  return typeof node === "string" ? node : String(node);
};

describe("vigilant-fiesta ReactComponent", () => {
  it("formats integer bests with grouped digits", () => {
    const html = renderHtml({
      ...baseState,
      sessionBest: "1234",
      allTimeBest: "88",
    });
    expect(html).toContain("1,234");
    expect(html).toContain("88");
  });

  it("shows fractional bests as decimal and exact fraction", () => {
    const html = renderHtml({
      ...baseState,
      sessionBest: "5/6",
      allTimeBest: "1/3",
    });
    expect(html).toContain("0.83 (5/6)");
    expect(html).toContain("0.33 (1/3)");
  });

  it("accepts legacy numeric bests", () => {
    const html = renderHtml({
      ...baseState,
      sessionBest: 42,
      allTimeBest: 100,
    } as unknown as State);
    expect(html).toContain("42");
    expect(html).toContain("100");
  });
});
