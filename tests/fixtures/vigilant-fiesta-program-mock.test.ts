import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  resolveVigilantFiestaProgramMockFile,
  startVigilantFiestaProgramMockServer,
  VIGILANT_FIESTA_PROGRAM_MOCK_ROOT,
} from "./vigilant-fiesta-program-mock";

describe("vigilant-fiesta program mock", () => {
  const html = readFileSync(
    resolve(VIGILANT_FIESTA_PROGRAM_MOCK_ROOT, "vigilant-fiesta/index.html"),
    "utf-8",
  );

  it("freezes the #160 program page without external scripts or stylesheets", () => {
    for (const selector of [
      'id="game-content"',
      'id="site-header"',
      'id="btn-start"',
      'id="screen-playing"',
      'id="play-layout"',
      'id="hud-left"',
      'id="game-container"',
    ]) {
      expect(html).toContain(selector);
    }
    expect(html).toContain('href="style.css"');
    expect(html).toContain('src="js/main.js"');
    expect(html).not.toMatch(/<script[^>]+src="https?:\/\//);
    expect(html).not.toMatch(
      /<link[^>]+rel="stylesheet"[^>]+href="https?:\/\//,
    );
  });

  it("resolves paths inside the mock root", () => {
    expect(resolveVigilantFiestaProgramMockFile("/vigilant-fiesta/")).toBe(
      resolve(VIGILANT_FIESTA_PROGRAM_MOCK_ROOT, "vigilant-fiesta/index.html"),
    );
    expect(
      resolveVigilantFiestaProgramMockFile("/vigilant-fiesta/js/main.js"),
    ).toBe(
      resolve(
        VIGILANT_FIESTA_PROGRAM_MOCK_ROOT,
        "vigilant-fiesta/js/main.js.frozen",
      ),
    );
  });

  it("serves HTML, CSS and JS over loopback", async () => {
    const server = await startVigilantFiestaProgramMockServer();
    try {
      const index = await fetch(`${server.url}?e2e=1`);
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toContain("text/html");
      expect(await index.text()).toBe(html);

      const css = await fetch(`${server.url}style.css`);
      expect(css.status).toBe(200);
      expect(css.headers.get("content-type")).toContain("text/css");
      expect(await css.text()).toContain("#game-content");

      const js = await fetch(`${server.url}js/main.js`);
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toContain("text/javascript");
      expect((await js.text()).length).toBeGreaterThan(10_000);

      expect((await fetch(`${server.url}missing.js`)).status).toBe(404);
    } finally {
      await server.close();
    }
  });
});
