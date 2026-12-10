import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildMermaidCdnUrl,
  computeSri,
  resolveMermaidAsset,
} from "./mermaidAsset.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "mermaid-asset-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("computeSri", () => {
  it("returns the sha384 SRI for the given content", () => {
    expect(computeSri("hello")).toBe(
      "sha384-WeF0h3dEjGnea4ANejO7+5/xtGPkQ1TDVTvNucZm+pASWjx5+QOXvfX2oT3oKGhP",
    );
  });

  it("is stable across equivalent string and byte input", () => {
    expect(computeSri("hello")).toBe(
      computeSri(new TextEncoder().encode("hello")),
    );
  });
});

describe("buildMermaidCdnUrl", () => {
  it("pins the version in the jsDelivr URL", () => {
    expect(buildMermaidCdnUrl("11.4.1")).toBe(
      "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.min.js",
    );
  });
});

describe("resolveMermaidAsset", () => {
  it("reads the installed version and computes integrity from the bundle", () => {
    const root = makeTempDir();
    const mermaidDir = path.join(root, "node_modules", "mermaid");
    mkdirSync(path.join(mermaidDir, "dist"), { recursive: true });
    writeFileSync(
      path.join(mermaidDir, "package.json"),
      JSON.stringify({ version: "9.9.9" }),
      "utf-8",
    );
    writeFileSync(
      path.join(mermaidDir, "dist", "mermaid.min.js"),
      "bundle-bytes",
      "utf-8",
    );

    const asset = resolveMermaidAsset(root);

    expect(asset.version).toBe("9.9.9");
    expect(asset.cdnUrl).toBe(buildMermaidCdnUrl("9.9.9"));
    expect(asset.integrity).toBe(computeSri("bundle-bytes"));
  });

  it("throws a helpful error when mermaid is not installed", () => {
    const root = makeTempDir();

    expect(() => resolveMermaidAsset(root)).toThrow(
      "mermaid is not installed. Run `bun ci` before generating the architecture doc.",
    );
  });

  it("throws when the installed package has no version", () => {
    const root = makeTempDir();
    const mermaidDir = path.join(root, "node_modules", "mermaid");
    mkdirSync(path.join(mermaidDir, "dist"), { recursive: true });
    writeFileSync(path.join(mermaidDir, "package.json"), "{}", "utf-8");
    writeFileSync(
      path.join(mermaidDir, "dist", "mermaid.min.js"),
      "bundle",
      "utf-8",
    );

    expect(() => resolveMermaidAsset(root)).toThrow(
      "Could not read the mermaid version",
    );
  });

  // Dependabot bumps the mermaid devDependency automatically. Running this
  // against the real installed package makes CI fail (before merge) if a bump
  // stops shipping the bundle the Pages generator expects.
  it("resolves the mermaid devDependency installed in this repository", () => {
    const root = path.resolve(import.meta.dir, "..");
    const asset = resolveMermaidAsset(root);

    expect(asset.version).toMatch(/^\d+\.\d+\.\d+(?:[-+].+)?$/);
    expect(asset.cdnUrl).toBe(buildMermaidCdnUrl(asset.version));
    expect(asset.integrity).toMatch(/^sha384-[A-Za-z0-9+/]+=*$/);
  });
});
