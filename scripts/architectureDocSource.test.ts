import { describe, expect, it } from "bun:test";
import path from "node:path";
import { collectArchitectureSourceFacts } from "./architectureDocSource.ts";

const root = path.resolve(import.meta.dir, "..");
const facts = collectArchitectureSourceFacts(root);

function findSource(rel: string) {
  const source = facts.sources.find((item) => item.path === rel);
  if (!source) throw new Error(`source not found: ${rel}`);
  return source;
}

describe("collectArchitectureSourceFacts", () => {
  it("finds the entry point from package scripts", () => {
    expect(facts.entryPath).toBe("index.ts");
  });

  it("collects source files without tests or generated output", () => {
    expect(facts.sources.length).toBeGreaterThan(20);
    for (const source of facts.sources) {
      expect(source.path.endsWith(".ts") || source.path.endsWith(".tsx")).toBe(
        true,
      );
      expect(source.path).not.toContain(".test.");
      expect(source.path).not.toContain("node_modules");
      expect(source.path).not.toContain("docs/");
    }
  });

  it("resolves relative imports to source paths", () => {
    const entry = findSource("index.ts");
    const composition = entry.imports.filter((item) =>
      item.resolvedPath?.startsWith("composition/"),
    );
    expect(composition.length).toBeGreaterThan(0);
    for (const item of composition) {
      expect(
        facts.sources.some((source) => source.path === item.resolvedPath),
      ).toBe(true);
    }
  });

  it("collects named exports from source declarations", () => {
    const routes = findSource("routes/index.ts");
    expect(routes.exports).toContain("POST");
    expect(routes.exports).toContain("PUT");
  });

  it("extracts HTTP routes with method, path and source line", () => {
    const allRoutes = facts.sources.flatMap((source) => source.routes);
    expect(allRoutes.length).toBeGreaterThan(0);
    const meta = allRoutes.filter((route) => route.path === "/api/meta");
    expect(meta.map((route) => route.method).sort()).toEqual(["GET", "POST"]);
    for (const route of allRoutes) {
      expect(route.path.startsWith("/")).toBe(true);
      expect(route.line).toBeGreaterThan(0);
      expect(route.source).toBeTruthy();
    }
  });

  it("extracts environment variable names from source references", () => {
    const names = new Set(facts.sources.flatMap((source) => source.envVars));
    expect(names.has("NICONAMA_WATCH_PAGE_DISABLED")).toBe(true);
    expect(names.has("NICONAMA_COMMENT_SOURCE_ENABLED")).toBe(true);
    for (const name of names) {
      expect(name).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });

  it("extracts workflow triggers and commands from the Pages workflow", () => {
    expect(facts.workflow.path).toBe(".github/workflows/pages.yml");
    expect(facts.workflow.triggers).toContain("push");
    expect(facts.workflow.commands).toContain(
      "bun run generate-architecture-doc",
    );
  });

  it("reads package metadata from package.json", () => {
    expect(facts.packageJson.name).toBe("@nahcnuj/makamujo");
    expect(facts.packageJson.dependencies.hono).toBeDefined();
    expect(facts.packageJson.imports.react).toBeDefined();
  });
});
