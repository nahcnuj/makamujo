/**
 * Resolve the Mermaid browser bundle used by the generated architecture page.
 *
 * The version (and therefore the CDN URL) and the SRI integrity hash are
 * derived from the locally installed `mermaid` devDependency, which Dependabot
 * keeps up to date. Pinning the version and verifying it with SRI keeps the
 * supply-chain risk of the CDN load low.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";

export type MermaidAsset = {
  version: string;
  cdnUrl: string;
  integrity: string;
};

export function computeSri(content: Uint8Array | string): string {
  const hash = createHash("sha384").update(content).digest("base64");
  return `sha384-${hash}`;
}

export function buildMermaidCdnUrl(version: string): string {
  return `https://cdn.jsdelivr.net/npm/mermaid@${version}/dist/mermaid.min.js`;
}

export function resolveMermaidAsset(root: string): MermaidAsset {
  const packagePath = path.join(
    root,
    "node_modules",
    "mermaid",
    "package.json",
  );
  const bundlePath = path.join(
    root,
    "node_modules",
    "mermaid",
    "dist",
    "mermaid.min.js",
  );

  let version: string | undefined;
  let bundle: Buffer;
  try {
    const packageJson = JSON.parse(readFileSync(packagePath, "utf-8")) as {
      version?: string;
    };
    version = packageJson.version;
    bundle = readFileSync(bundlePath);
  } catch {
    throw new Error(
      "mermaid is not installed. Run `bun ci` before generating the architecture doc.",
    );
  }

  if (!version) {
    throw new Error(`Could not read the mermaid version from ${packagePath}.`);
  }

  return {
    version,
    cdnUrl: buildMermaidCdnUrl(version),
    integrity: computeSri(bundle),
  };
}
