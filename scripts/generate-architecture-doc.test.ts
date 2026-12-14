import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { resolveMermaidAsset } from "./mermaidAsset.ts";

const root = path.resolve(import.meta.dir, "..");
const html = readFileSync(
  path.join(root, "docs", "architecture.html"),
  "utf-8",
);
const dom = new JSDOM(html, { url: "https://example.com/" });
const previousGlobals = new Map<string, PropertyDescriptor | undefined>();

beforeAll(() => {
  // Mermaid's DOMPurify dependency only exposes the sanitizer instance when a
  // document is globally available while it is first imported. Expose the
  // fixture DOM so the real sanitizer runs, then put the globals back.
  for (const key of ["window", "document"] as const) {
    previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value: key === "window" ? dom.window : dom.window.document,
    });
  }
});

afterAll(() => {
  for (const [key, descriptor] of previousGlobals) {
    if (descriptor) {
      Object.defineProperty(globalThis, key, descriptor);
    } else {
      delete (globalThis as unknown as Record<string, unknown>)[key];
    }
  }
  dom.window.close();
});

describe("docs/architecture.html", () => {
  it("loads the installed mermaid version with its integrity hash", () => {
    const asset = resolveMermaidAsset(root);

    const script = dom.window.document.querySelector(
      `script[src="${asset.cdnUrl}"]`,
    );
    expect(script).not.toBeNull();
    expect(script?.getAttribute("integrity")).toBe(asset.integrity);
    expect(script?.getAttribute("crossorigin")).toBe("anonymous");
    expect(dom.window.document.body.textContent).toContain(
      `mermaid@${asset.version}`,
    );
  });

  it("documents the implemented watch-page comment source", () => {
    const text = dom.window.document.body.textContent ?? "";
    const routeSource = readFileSync(
      path.join(root, "routes/index.ts"),
      "utf-8",
    );
    const commentMethods = ["GET", "POST", "PUT", "PATCH", "DELETE"].filter(
      (m) => new RegExp(`export\\s+const\\s+${m}\\b`).test(routeSource),
    );
    const expectedRoute =
      commentMethods.length > 0 ? `${commentMethods.join("/")} /` : "(none)";

    expect(text).toContain("niconamaCommentSource");
    expect(text).toContain("コメント/番組情報取得");
    expect(text).toContain(expectedRoute);
    expect(text).not.toContain("Playwright, 任意");
    expect(text).not.toContain("PUT /api/comments");
  });

  it("renders the module diagram from the scanned source files", () => {
    const diagrams = [
      ...dom.window.document.querySelectorAll("pre.mermaid"),
    ].map((element) => element.textContent ?? "");
    const moduleDiagram =
      diagrams.find((text) => text.startsWith("flowchart TB")) ?? "";

    expect(moduleDiagram).toContain("niconamaCommentSource");
    expect(moduleDiagram).toContain("obsSingleInstanceGuard");
    expect(moduleDiagram).toContain("speech");
    expect(moduleDiagram).toContain("tts");
  });

  it("pins the pre-mermaid-12 layout, look and theme", () => {
    const scripts = [...dom.window.document.querySelectorAll("script")]
      .map((script) => script.textContent)
      .filter((text) => text.includes("mermaid.initialize"));
    expect(scripts).toHaveLength(1);
    const initialize = scripts[0] ?? "";

    expect(initialize).toContain('theme: "default"');
    expect(initialize).toContain('layout: "dagre"');
    expect(initialize).toContain('look: "classic"');
  });

  it("contains diagrams that parse with the installed mermaid version", async () => {
    const diagrams = [
      ...dom.window.document.querySelectorAll("pre.mermaid"),
    ].map((element) => element.textContent ?? "");
    expect(diagrams).toHaveLength(4);

    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "default",
      layout: "dagre",
      look: "classic",
    });

    for (const diagram of diagrams) {
      const result = await mermaid.parse(diagram);
      expect(result.diagramType).not.toBe("");
    }
  });
});
