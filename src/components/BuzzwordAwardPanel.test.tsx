import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import { BuzzwordAwardPanel } from "./BuzzwordAwardPanel";

describe("BuzzwordAwardPanel", () => {
  it("renders nothing when no award", () => {
    expect(renderToString(<BuzzwordAwardPanel />)).toBe("");
  });

  it("shows nominees and vote counts", () => {
    const html = renderToString(
      <BuzzwordAwardPanel
        award={{
          phase: "voting",
          candidates: [
            { candidateId: "a", word: "えーあい", votes: 3 },
            { candidateId: "b", word: "なんなん", votes: 1 },
          ],
        }}
      />,
    );
    expect(html).toContain("馬可無序流行語大賞2026");
    expect(html).toContain("コメント投票受付中");
    expect(html).toContain("えーあい");
    expect(html).toContain("3票");
    expect(html).toContain("候補の言葉をコメントして投票");
  });

  it("shows winner on announce", () => {
    const html = renderToString(
      <BuzzwordAwardPanel
        award={{
          phase: "announced",
          candidates: [{ candidateId: "a", word: "えーあい", votes: 5 }],
          winner: { candidateId: "a", word: "えーあい", votes: 5 },
        }}
      />,
    );
    expect(html).toContain("大賞発表");
    expect(html).toContain("大賞「えーあい」");
  });
});
