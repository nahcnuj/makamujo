import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";
import { collectArchitectureSourceFacts } from "./architectureDocSource.ts";
import { resolveMermaidAsset } from "./mermaidAsset.ts";

const root = path.resolve(import.meta.dir, "..");
const html = readFileSync(
  path.join(root, "docs", "architecture.html"),
  "utf-8",
);
const dom = new JSDOM(html, { url: "https://example.com/" });
const facts = collectArchitectureSourceFacts(root);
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

function bodyText(): string {
  return dom.window.document.body.textContent ?? "";
}

function diagrams(): string[] {
  return [...dom.window.document.querySelectorAll("pre.mermaid")].map(
    (element) => element.textContent ?? "",
  );
}

describe("docs/architecture.html", () => {
  it("loads the installed mermaid version with its integrity hash", () => {
    const asset = resolveMermaidAsset(root);

    const script = dom.window.document.querySelector(
      `script[src="${asset.cdnUrl}"]`,
    );
    expect(script).not.toBeNull();
    expect(script?.getAttribute("integrity")).toBe(asset.integrity);
    expect(script?.getAttribute("crossorigin")).toBe("anonymous");
    expect(bodyText()).toContain(`mermaid@${asset.version}`);
  });

  it("derives the entry point and package metadata from package.json", () => {
    expect(facts.entryPath).toBeDefined();
    const entry = facts.entryPath ?? "";
    expect(bodyText()).toContain(entry);
    expect(bodyText()).toContain(facts.packageJson.name ?? "");
    expect(bodyText()).toContain(facts.packageJson.version ?? "");
  });

  it("renders every scanned source path and export in the module section", () => {
    const source = facts.sources.find(
      (item) => item.path === "routes/index.ts",
    );
    expect(source).toBeDefined();
    expect(source?.exports).toContain("POST");
    expect(bodyText()).toContain("routes/index.ts");

    const moduleDiagram = diagrams().find((text) =>
      text.includes("routes/index.ts"),
    );
    expect(moduleDiagram).toBeDefined();
    for (const fact of facts.sources.slice(0, 10)) {
      expect(bodyText()).toContain(fact.path);
    }
  });

  it("derives HTTP routes from source call sites instead of hardcoded paths", () => {
    const routes = facts.sources.flatMap((item) => item.routes);
    expect(routes.length).toBeGreaterThan(0);
    const routeDiagram = diagrams().find((text) => text.includes("GET /api/"));
    expect(routeDiagram).toBeDefined();
    for (const route of routes) {
      expect(routeDiagram).toContain(`${route.method} ${route.path}`);
      expect(bodyText()).toContain(`${route.source}:${route.line}`);
    }
  });

  it("derives environment variables from source references", () => {
    const names = new Set(facts.sources.flatMap((item) => item.envVars));
    expect(names.size).toBeGreaterThan(0);
    const envDiagram = diagrams().find((text) => text.includes("NICONAMA_"));
    expect(envDiagram).toBeDefined();
    for (const name of names) {
      expect(envDiagram).toContain(name);
      expect(bodyText()).toContain(name);
    }
  });

  it("derives workflow metadata from the Pages workflow", () => {
    expect(facts.workflow.path).toBeDefined();
    expect(facts.workflow.triggers).toContain("push");
    expect(facts.workflow.commands).toContain(
      "bun run generate-architecture-doc",
    );
    expect(bodyText()).toContain(facts.workflow.path ?? "");
    for (const command of facts.workflow.commands ?? []) {
      expect(bodyText()).toContain(command.split("\n")[0] ?? "");
    }
  });

  it("does not contain stale hardcoded architecture labels", () => {
    const text = bodyText();
    expect(text).not.toContain("PUT /api/comments");
    expect(text).not.toContain("XSHM capture");
    expect(text).not.toContain("わんコメ");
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
    expect(diagrams()).toHaveLength(4);

    const { default: mermaid } = await import("mermaid");
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      theme: "default",
      layout: "dagre",
      look: "classic",
    });

    for (const diagram of diagrams()) {
      const result = await mermaid.parse(diagram);
      expect(result.diagramType).not.toBe("");
    }
  });
});
