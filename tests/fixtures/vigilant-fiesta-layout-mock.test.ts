import { describe, expect, it } from "bun:test";
import {
  readVigilantFiestaLayoutMockHtml,
  startVigilantFiestaLayoutMockServer,
} from "./vigilant-fiesta-layout-mock";

describe("vigilant-fiesta layout mock", () => {
  it("reproduces the unified #game-content structure without external assets", () => {
    const html = readVigilantFiestaLayoutMockHtml();
    for (const selector of [
      'id="game-content"',
      'id="site-header"',
      'id="btn-start"',
      'id="screen-playing"',
      'id="play-layout"',
      'id="hud-left"',
      'id="game-container"',
      'id="game-board"',
      'id="ad-side-left"',
    ]) {
      expect(html).toContain(selector);
    }
    expect(html).toContain('content.style.transform = "scale(1.15)"');
    expect(html).not.toContain("<script src=");
    expect(html).not.toContain("https://");
  });

  it("serves the mock HTML over loopback", async () => {
    const server = await startVigilantFiestaLayoutMockServer();
    try {
      const response = await fetch(server.url);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(await response.text()).toBe(readVigilantFiestaLayoutMockHtml());
    } finally {
      await server.close();
    }
  });
});
