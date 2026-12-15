/**
 * Extract facts for the generated architecture page from the repository itself.
 *
 * Nothing about concrete modules, routes, or environment variables lives here.
 * The generator only knows how to read source files and package metadata; the
 * published page is rendered from the facts collected in this module.
 */

import { type Dirent, existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";

export type SourceImportFact = {
  specifier: string;
  resolvedPath?: string;
  names: string[];
  isTypeOnly: boolean;
  isDynamic: boolean;
};

export type HttpRouteFact = {
  method: string;
  path: string;
  source: string;
  line: number;
};

export type SourceFileFact = {
  path: string;
  imports: SourceImportFact[];
  exports: string[];
  routes: HttpRouteFact[];
  envVars: string[];
  description: string;
};

export type PackageFacts = {
  name?: string;
  version?: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  imports: Record<string, string>;
  scripts: Record<string, string>;
};

export type WorkflowFacts = {
  path?: string;
  triggers: string[];
  commands: string[];
};

export type ArchitectureSourceFacts = {
  packageJson: PackageFacts;
  entryPath?: string;
  sources: SourceFileFact[];
  workflow: WorkflowFacts;
};

const SOURCE_EXTENSIONS = [".ts", ".tsx"];
const IGNORED_DIRS = new Set([
  ".git",
  ".github",
  "ansible",
  "architecture",
  "dist",
  "docs",
  "etc",
  "node_modules",
  "obs-studio",
  "playwright-report",
  "test-results",
  "tests",
  "var",
]);
const HTTP_METHODS = new Set([
  "all",
  "delete",
  "get",
  "patch",
  "post",
  "put",
  "route",
  "use",
]);

function toRepoPath(root: string, absolutePath: string): string {
  return path.relative(root, absolutePath).split(path.sep).join("/");
}

function isSourcePath(rel: string): boolean {
  return (
    SOURCE_EXTENSIONS.some((ext) => rel.endsWith(ext)) &&
    !rel.includes(".test.") &&
    !rel.endsWith(".d.ts")
  );
}

function listSourcePaths(root: string): string[] {
  const found: string[] = [];
  const walk = (directory: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) walk(absolutePath);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = toRepoPath(root, absolutePath);
      if (isSourcePath(rel)) found.push(rel);
    }
  };
  walk(root);
  return found.sort();
}

function resolveImportPath(
  root: string,
  from: string,
  specifier: string,
  available: ReadonlySet<string>,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = path.normalize(path.join(path.dirname(from), specifier));
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    path.join(base, "index.ts"),
    path.join(base, "index.tsx"),
  ];
  for (const candidate of candidates) {
    const rel = candidate.split(path.sep).join("/");
    if (available.has(rel) && existsSync(path.join(root, rel))) return rel;
  }
  return undefined;
}

function namesFromImportClause(clause: string): string[] {
  const names = new Set<string>();
  const defaultMatch = clause.match(/^\s*([A-Za-z_$][\w$]*)\s*(?:,|$)/);
  if (defaultMatch?.[1]) names.add(defaultMatch[1]);
  if (/ \*\s+as\s+/.test(clause)) names.add("namespace");
  const named = clause.match(/\{([\s\S]*?)\}/)?.[1];
  if (named) {
    for (const entry of named.split(",")) {
      const name = entry
        .trim()
        .replace(/^type\s+/, "")
        .split(/\s+as\s+/)[0]
        ?.trim();
      if (name) names.add(name);
    }
  }
  return [...names];
}

function collectImports(
  source: string,
  from: string,
  root: string,
  available: ReadonlySet<string>,
): SourceImportFact[] {
  const imports = new Map<string, SourceImportFact>();
  const add = (
    specifier: string,
    names: string[],
    isTypeOnly: boolean,
    isDynamic: boolean,
  ): void => {
    const key = JSON.stringify([
      specifier,
      [...names].sort(),
      isTypeOnly,
      isDynamic,
    ]);
    if (imports.has(key)) return;
    imports.set(key, {
      specifier,
      resolvedPath: resolveImportPath(root, from, specifier, available),
      names: [...new Set(names)],
      isTypeOnly,
      isDynamic,
    });
  };

  const fromClause =
    /\b(import|export)\s+([\s\S]*?)\s+from\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(fromClause)) {
    const clause = match[2] ?? "";
    const specifier = match[3];
    if (!specifier) continue;
    add(
      specifier,
      namesFromImportClause(clause),
      /\btype\b/.test(clause) && !/\{/.test(clause),
      false,
    );
  }

  const sideEffect = /\bimport\s*["']([^"']+)["']/g;
  for (const match of source.matchAll(sideEffect)) {
    const specifier = match[1];
    if (specifier) add(specifier, [], false, false);
  }

  const dynamic = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const match of source.matchAll(dynamic)) {
    const specifier = match[1];
    if (specifier) add(specifier, ["dynamic"], false, true);
  }

  return [...imports.values()].sort((a, b) =>
    a.specifier.localeCompare(b.specifier),
  );
}

function collectExports(source: string): string[] {
  const names = new Set<string>();
  const declarations =
    /\bexport\s+(?:declare\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|function|const|let|var|type|interface|enum|namespace)\s+([A-Za-z_$][\w$]*)/g;
  for (const match of source.matchAll(declarations)) {
    if (match[1]) names.add(match[1]);
  }
  const named = /\bexport\s+(?:type\s+)?\{([^}]*)\}/g;
  for (const match of source.matchAll(named)) {
    for (const entry of (match[1] ?? "").split(",")) {
      const name = entry
        .trim()
        .split(/\s+as\s+/)
        .at(-1)
        ?.trim();
      if (name) names.add(name);
    }
  }
  if (/\bexport\s+default\b/.test(source)) names.add("default");
  if (/\bexport\s+\*/.test(source)) names.add("*");
  return [...names].sort();
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split("\n").length;
}

function collectRoutes(source: string, rel: string): HttpRouteFact[] {
  const routes: HttpRouteFact[] = [];
  const pattern =
    /\.(get|post|put|patch|delete|all|route|use)\s*\(\s*(["'`])(\/[^"'`]*)\2/g;
  for (const match of source.matchAll(pattern)) {
    const method = match[1];
    const routePath = match[3];
    if (!method || !routePath || !HTTP_METHODS.has(method)) continue;
    const index = match.index ?? 0;
    routes.push({
      method: method.toUpperCase(),
      path: routePath,
      source: rel,
      line: lineAt(source, index),
    });
  }
  return routes.sort(
    (a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method),
  );
}

function collectEnvVars(source: string): string[] {
  const names = new Set<string>();
  const dotted = /\b(?:process\.env|env)\??\.([A-Z][A-Z0-9_]*)\b/g;
  for (const match of source.matchAll(dotted)) {
    if (match[1]) names.add(match[1]);
  }
  const bracketed = /\bprocess\.env\s*\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]/g;
  for (const match of source.matchAll(bracketed)) {
    if (match[1]) names.add(match[1]);
  }
  return [...names].sort();
}

function descriptionFromSource(source: string, exports: string[]): string {
  const comment = source.match(/\/\*\*([\s\S]*?)\*\//)?.[1];
  if (comment) {
    const line = comment
      .split("\n")
      .map((part) => part.replace(/^\s*\*\s?/, "").trim())
      .find((part) => part.length > 0 && !part.startsWith("@"));
    if (line) return line.slice(0, 160);
  }
  return exports.slice(0, 4).join(", ") || "-";
}

function parsePackage(root: string): PackageFacts {
  const empty = {
    dependencies: {},
    devDependencies: {},
    imports: {},
    scripts: {},
  };
  try {
    const parsed = JSON.parse(
      readFileSync(path.join(root, "package.json"), "utf-8"),
    ) as {
      name?: unknown;
      version?: unknown;
      dependencies?: unknown;
      devDependencies?: unknown;
      imports?: unknown;
      scripts?: unknown;
    };
    const stringRecord = (value: unknown): Record<string, string> => {
      if (typeof value !== "object" || value === null) return {};
      return Object.fromEntries(
        Object.entries(value).flatMap(([key, item]) =>
          typeof item === "string" ? [[key, item]] : [],
        ),
      );
    };
    return {
      ...empty,
      name: typeof parsed.name === "string" ? parsed.name : undefined,
      version: typeof parsed.version === "string" ? parsed.version : undefined,
      dependencies: stringRecord(parsed.dependencies),
      devDependencies: stringRecord(parsed.devDependencies),
      imports: stringRecord(parsed.imports),
      scripts: stringRecord(parsed.scripts),
    };
  } catch {
    return empty;
  }
}

function findEntryPath(
  scripts: Record<string, string>,
  available: ReadonlySet<string>,
): string | undefined {
  const preferred = [
    scripts.dev,
    scripts.start,
    ...Object.entries(scripts)
      .filter(([name]) => name !== "dev" && name !== "start")
      .map(([, command]) => command),
  ];
  for (const command of preferred) {
    if (!command) continue;
    const match = command.match(/(?:^|\s)([^\s"']+\.tsx?)(?=\s|$)/);
    const candidate = match?.[1]?.split(path.sep).join("/");
    if (candidate && available.has(candidate)) return candidate;
  }
  const rootFiles = [...available]
    .filter((rel) => !rel.includes("/"))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  return rootFiles[0];
}

function listWorkflowPaths(root: string): string[] {
  const workflowDir = path.join(root, ".github", "workflows");
  let entries: Dirent[];
  try {
    entries = readdirSync(workflowDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (entry) =>
        entry.isFile() &&
        (entry.name.endsWith(".yml") || entry.name.endsWith(".yaml")),
    )
    .map((entry) => `.github/workflows/${entry.name}`)
    .sort();
}

function collectWorkflow(root: string): WorkflowFacts {
  for (const rel of listWorkflowPaths(root)) {
    let text = "";
    try {
      text = readFileSync(path.join(root, rel), "utf-8");
    } catch {
      continue;
    }
    if (!/generate[-: ]?architecture[-: ]?doc/i.test(text)) continue;
    const commands: string[] = [];
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      const match = line.match(/^(\s*)run:\s*(.*)$/);
      if (!match) continue;
      const value = (match[2] ?? "").trim();
      if (value === "|" || value === ">") {
        const indent = match[1]?.length ?? 0;
        const block: string[] = [];
        for (let next = index + 1; next < lines.length; next += 1) {
          const candidate = lines[next] ?? "";
          if (candidate.trim().length === 0) {
            block.push("");
            continue;
          }
          const candidateIndent = candidate.match(/^\s*/)?.[0]?.length ?? 0;
          if (candidateIndent <= indent) break;
          block.push(candidate.trim());
        }
        const joined = block.filter(Boolean).join("\n");
        if (joined) commands.push(joined);
      } else if (value.length > 0) {
        commands.push(value);
      }
    }
    const onBlock = text.match(/^on:\s*\n([\s\S]*?)(?=^\S)/m)?.[1] ?? "";
    const triggers = [
      ...new Set(
        [...onBlock.matchAll(/^\s{2}([A-Za-z_][\w-]*):/gm)].map(
          (match) => match[1] ?? "",
        ),
      ),
    ]
      .filter(Boolean)
      .sort();
    return { path: rel, triggers, commands };
  }
  return { triggers: [], commands: [] };
}

export function collectArchitectureSourceFacts(
  root: string,
): ArchitectureSourceFacts {
  const sourcePaths = listSourcePaths(root);
  const available = new Set(sourcePaths);
  const packageJson = parsePackage(root);
  const sources = sourcePaths.map((rel): SourceFileFact => {
    const source = readFileSync(path.join(root, rel), "utf-8");
    const exports = collectExports(source);
    return {
      path: rel,
      imports: collectImports(source, rel, root, available),
      exports,
      routes: collectRoutes(source, rel),
      envVars: collectEnvVars(source),
      description: descriptionFromSource(source, exports),
    };
  });

  return {
    packageJson,
    entryPath: findEntryPath(packageJson.scripts, available),
    sources,
    workflow: collectWorkflow(root),
  };
}
