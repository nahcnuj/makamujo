import { afterEach, describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { sight } from "./server";

const installDom = (
  bodyHtml: string,
  url = "https://www.nahcnuj.work/vigilant-fiesta/",
) => {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><head><title>落ち物パズルゲーム・蘇</title></head><body>${bodyHtml}</body></html>`,
    {
      url,
    },
  );
  const { window } = dom;
  // Prefer attribute visibility over empty getClientRects in JSDOM.
  window.HTMLElement.prototype.checkVisibility = function checkVisibility() {
    return !this.hasAttribute("hidden");
  };
  // Set globals for JSDOM (cast to any for strict mode)
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).window = window;
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).document = window.document;
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).location = window.location;
  return dom;
};

afterEach(() => {
  // Clean up globals after each test
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).document = undefined;
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).window = undefined;
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  (globalThis as any).location = undefined;
});

describe("vigilant-fiesta sight (DOM)", () => {
  it("detects title screen", () => {
    installDom(`
      <section id="screen-title"><button id="btn-start">スタート</button></section>
      <section id="screen-playing" hidden>
        <span id="score">Score: 0</span><span id="level">Level: 1</span>
      </section>
      <div id="result-overlay" hidden><p id="result-score">Score: 0</p></div>
    `);
    const s = sight();
    expect(s.screen).toBe("title");
  });

  it("detects playing screen with score and level", () => {
    installDom(`
      <section id="screen-title" hidden></section>
      <section id="screen-playing">
        <span id="score">Score: 1,234</span>
        <span id="level">Level: 7</span>
      </section>
      <div id="result-overlay" hidden><p id="result-score">Score: 0</p></div>
    `);
    const s = sight();
    expect(s.screen).toBe("playing");
    expect(s.score).toBe(1234);
    expect(s.level).toBe(7);
  });

  it("detects result overlay and prefers result-score", () => {
    installDom(`
      <section id="screen-title" hidden></section>
      <section id="screen-playing" hidden>
        <span id="score">Score: 10</span>
        <span id="level">Level: 2</span>
      </section>
      <div id="result-overlay">
        <p id="result-score">Score: 999</p>
        <button id="btn-retry">もう一度</button>
      </div>
    `);
    const s = sight();
    expect(s.screen).toBe("result");
    expect(s.score).toBe(999);
  });

  it("returns unknown when no screens are visible", () => {
    installDom(`
      <section id="screen-title" hidden></section>
      <section id="screen-playing" hidden></section>
      <div id="result-overlay" hidden></div>
    `);
    expect(sight().screen).toBe("unknown");
  });

  it("reports consentRequired=true while #consent-accept is visible", () => {
    installDom(`
      <section id="screen-title">
        <button id="btn-start">スタート</button>
      </section>
      <footer id="site-footer">
        <button id="consent-accept">同意する</button>
      </footer>
    `);
    const s = sight();
    expect(s.screen).toBe("title");
    expect(s.consentRequired).toBe(true);
  });

  it("reports consentRequired=false when #consent-accept is hidden after consent", () => {
    installDom(`
      <section id="screen-title">
        <button id="btn-start">スタート</button>
      </section>
      <footer id="site-footer">
        <button id="consent-accept" hidden>同意する</button>
      </footer>
    `);
    expect(sight().consentRequired).toBe(false);
  });

  it("reports consentRequired=false when the consent button is absent", () => {
    installDom(`
      <section id="screen-title">
        <button id="btn-start">スタート</button>
      </section>
    `);
    expect(sight().consentRequired).toBe(false);
  });

  it("reads exact fractional HUD score on the playing screen", () => {
    installDom(`
      <section id="screen-title" hidden></section>
      <section id="screen-playing">
        <span id="score">Score: 5/6</span>
        <span id="level">Level: 3</span>
      </section>
      <div id="result-overlay" hidden><p id="result-score">Score: 0.00 (0)</p></div>
    `);
    const s = sight();
    expect(s.screen).toBe("playing");
    expect(s.scoreRational).toBe("5/6");
    expect(s.score).toBeCloseTo(5 / 6);
  });

  it("reads exact fraction from result score with decimal and fraction", () => {
    installDom(`
      <section id="screen-title" hidden></section>
      <section id="screen-playing" hidden>
        <span id="score">Score: 1/3</span>
        <span id="level">Level: 2</span>
      </section>
      <div id="result-overlay">
        <p id="result-score">Score: <span class="score-decimal">0.33</span> <span class="score-fraction">(1/3)</span></p>
        <button id="btn-retry">もう一度</button>
      </div>
    `);
    const s = sight();
    expect(s.screen).toBe("result");
    expect(s.scoreRational).toBe("1/3");
    expect(s.score).toBeCloseTo(1 / 3);
  });
});
