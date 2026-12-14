/**
 * Generate a static architecture design page (docs/architecture.html) from the
 * current source code. The page is published via GitHub Pages (docs/).
 *
 * Run:
 *   bun run scripts/generate-architecture-doc.ts
 */

import { writeFileSync } from "node:fs";
import path from "node:path";
import {
  type ArchitectureSourceFacts,
  collectArchitectureSourceFacts,
  type SourceFileFact,
} from "./architectureDocSource.ts";
import { type MermaidAsset, resolveMermaidAsset } from "./mermaidAsset.ts";

const root = path.resolve(import.meta.dir, "..");
const outputPath = path.join(root, "docs", "architecture.html");

function esc(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function mermaidLabel(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll('"', "#quot;")
    .replaceAll("\r", " ")
    .replaceAll("\n", " ");
}

function createIdFactory(): (key: string) => string {
  const ids = new Map<string, string>();
  return (key: string): string => {
    const existing = ids.get(key);
    if (existing) return existing;
    const id = `n${ids.size}`;
    ids.set(key, id);
    return id;
  };
}

function topLevel(source: string): string {
  const separator = source.indexOf("/");
  return separator === -1 ? "." : source.slice(0, separator);
}

function groupBy<T>(
  items: readonly T[],
  key: (item: T) => string,
): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = key(item);
    const members = groups.get(group);
    if (members) members.push(item);
    else groups.set(group, [item]);
  }
  return new Map(
    [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)),
  );
}

function li(items: readonly string[]): string {
  return items.map((item) => `<li>${esc(item)}</li>`).join("\n");
}

function diagramEntry(facts: ArchitectureSourceFacts): string {
  const id = createIdFactory();
  const entry = facts.entryPath;
  const entryFact = facts.sources.find((source) => source.path === entry);
  if (!entry || !entryFact) {
    return 'flowchart LR\n  n0["(no entry source found)"]';
  }

  const lines = ["flowchart LR"];
  const sourceImports = new Map<string, SourceFileFact>();
  const externalSpecifiers = new Set<string>();
  for (const imported of entryFact.imports) {
    if (imported.resolvedPath) {
      const source = facts.sources.find(
        (item) => item.path === imported.resolvedPath,
      );
      if (source) sourceImports.set(source.path, source);
      continue;
    }
    if (!imported.specifier.startsWith(".")) {
      externalSpecifiers.add(imported.specifier);
    }
  }

  lines.push(`  subgraph ${id("group:entry")}["エントリ"]`);
  lines.push(`    ${id(`source:${entry}`)}["${mermaidLabel(entry)}"]`);
  lines.push("  end");

  for (const [directory, members] of groupBy(
    [...sourceImports.values()],
    (source) => topLevel(source.path),
  )) {
    lines.push(
      `  subgraph ${id(`group:${directory}`)}["${mermaidLabel(directory)}"]`,
    );
    for (const source of members) {
      lines.push(
        `    ${id(`source:${source.path}`)}["${mermaidLabel(source.path)}"]`,
      );
    }
    lines.push("  end");
  }

  if (externalSpecifiers.size > 0) {
    lines.push(`  subgraph ${id("group:external")}["外部パッケージ"]`);
    for (const specifier of [...externalSpecifiers].sort()) {
      lines.push(
        `    ${id(`external:${specifier}`)}["${mermaidLabel(specifier)}"]`,
      );
    }
    lines.push("  end");
  }

  for (const source of sourceImports.values()) {
    lines.push(`  ${id(`source:${entry}`)} --> ${id(`source:${source.path}`)}`);
  }
  for (const specifier of [...externalSpecifiers].sort()) {
    lines.push(`  ${id(`source:${entry}`)} --> ${id(`external:${specifier}`)}`);
  }
  return lines.join("\n");
}

function diagramModules(facts: ArchitectureSourceFacts): string {
  if (facts.sources.length === 0) {
    return 'flowchart TB\n  n0["(no source files found)"]';
  }
  const id = createIdFactory();
  const paths = new Set(facts.sources.map((source) => source.path));
  const lines = ["flowchart TB"];

  for (const [directory, members] of groupBy(facts.sources, (source) =>
    topLevel(source.path),
  )) {
    lines.push(
      `  subgraph ${id(`group:${directory}`)}["${mermaidLabel(directory)}"]`,
    );
    for (const source of members) {
      lines.push(
        `    ${id(`source:${source.path}`)}["${mermaidLabel(source.path)}"]`,
      );
    }
    lines.push("  end");
  }

  for (const source of facts.sources) {
    for (const imported of source.imports) {
      const resolved = imported.resolvedPath;
      if (!resolved || resolved === source.path || !paths.has(resolved))
        continue;
      lines.push(
        `  ${id(`source:${source.path}`)} --> ${id(`source:${resolved}`)}`,
      );
    }
  }
  return lines.join("\n");
}

function diagramRoutes(facts: ArchitectureSourceFacts): string {
  const routes = facts.sources.flatMap((source) => source.routes);
  if (routes.length === 0) {
    return 'flowchart TB\n  n0["(no HTTP routes found)"]';
  }
  const id = createIdFactory();
  const lines = ["flowchart TB"];
  for (const [source, members] of groupBy(routes, (route) => route.source)) {
    lines.push(
      `  subgraph ${id(`group:${source}`)}["${mermaidLabel(source)}"]`,
    );
    lines.push(`    ${id(`source:${source}`)}["${mermaidLabel(source)}"]`);
    for (const route of members) {
      const key = `route:${route.method}:${route.path}:${route.source}:${route.line}`;
      const label = `${route.method} ${route.path}`;
      lines.push(`    ${id(key)}["${mermaidLabel(label)}"]`);
    }
    lines.push("  end");
    for (const route of members) {
      const key = `route:${route.method}:${route.path}:${route.source}:${route.line}`;
      lines.push(`  ${id(`source:${source}`)} --> ${id(key)}`);
    }
  }
  return lines.join("\n");
}

function diagramEnv(facts: ArchitectureSourceFacts): string {
  const entries = facts.sources.flatMap((source) =>
    source.envVars.map((name) => ({ name, source: source.path })),
  );
  if (entries.length === 0) {
    return 'flowchart LR\n  n0["(no environment variables found)"]';
  }
  const id = createIdFactory();
  const lines = ["flowchart LR"];
  for (const [source, members] of groupBy(entries, (entry) => entry.source)) {
    lines.push(
      `  subgraph ${id(`group:${source}`)}["${mermaidLabel(source)}"]`,
    );
    lines.push(`    ${id(`source:${source}`)}["${mermaidLabel(source)}"]`);
    for (const entry of members) {
      lines.push(
        `    ${id(`env:${entry.name}`)}["${mermaidLabel(entry.name)}"]`,
      );
    }
    lines.push("  end");
    for (const entry of members) {
      lines.push(`  ${id(`source:${source}`)} --> ${id(`env:${entry.name}`)}`);
    }
  }
  return lines.join("\n");
}

function renderSourceRows(sources: readonly SourceFileFact[]): string {
  return sources
    .map((source) => {
      const exports = source.exports.join(", ") || "-";
      return `<tr><td><code>${esc(source.path)}</code></td><td>${esc(source.description)}</td><td><code>${esc(exports)}</code></td><td>${source.imports.length}</td></tr>`;
    })
    .join("\n");
}

function renderRouteRows(facts: ArchitectureSourceFacts): string {
  return facts.sources
    .flatMap((source) => source.routes)
    .map(
      (route) =>
        `<tr><td><code>${esc(route.method)}</code></td><td><code>${esc(route.path)}</code></td><td><code>${esc(route.source)}:${route.line}</code></td></tr>`,
    )
    .join("\n");
}

function renderEnvRows(facts: ArchitectureSourceFacts): string {
  const byName = new Map<string, string[]>();
  for (const source of facts.sources) {
    for (const name of source.envVars) {
      const sources = byName.get(name);
      if (sources) sources.push(source.path);
      else byName.set(name, [source.path]);
    }
  }
  return [...byName.entries()]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(
      ([name, sources]) =>
        `<tr><td><code>${esc(name)}</code></td><td>${sources
          .map((source) => `<code>${esc(source)}</code>`)
          .join("<br />")}</td></tr>`,
    )
    .join("\n");
}

export function renderArchitectureHtml(
  facts: ArchitectureSourceFacts,
  mermaidAsset: MermaidAsset,
  generatedAt: string,
): string {
  const { packageJson } = facts;
  const displayName = packageJson.name ?? "architecture";
  const version = packageJson.version ?? "";
  const dependencies = Object.entries(packageJson.dependencies).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  const devDependencies = Object.entries(packageJson.devDependencies).sort(
    ([a], [b]) => a.localeCompare(b),
  );
  const importRemaps = Object.entries(packageJson.imports).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  const sourceCount = facts.sources.length;
  const routeCount = facts.sources.reduce(
    (total, source) => total + source.routes.length,
    0,
  );
  const envCount = new Set(facts.sources.flatMap((source) => source.envVars))
    .size;
  const workflowCommands = (facts.workflow.commands ?? [])
    .map((command) => `<pre><code>${esc(command)}</code></pre>`)
    .join("\n");

  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(displayName)} 現状の設計（ソースコードから生成）</title>
  <meta name="description" content="${esc(displayName)} の現状の設計。ソースコードから生成され、main への push ごとに更新されます。" />
  <link rel="icon" href="favicon-32x32.png" type="image/png" />
  <style>
    :root {
      --bg: #0b0f0d;
      --surface: #111a16;
      --text: #e7f3ec;
      --muted: #a7c7b8;
      --accent: #6ee7b7;
      --border: #244236;
      --code: #d7fbe9;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Noto Sans JP", system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.7;
    }
    header {
      padding: 2rem 1.25rem 1.25rem;
      border-bottom: 1px solid var(--border);
      background: linear-gradient(180deg, #10241b 0%, var(--bg) 100%);
    }
    .wrap { max-width: 1180px; margin: 0 auto; }
    h1 { margin: 0 0 0.4rem; font-size: clamp(1.5rem, 3.5vw, 2.2rem); color: var(--accent); }
    .lead { margin: 0.25rem 0; color: var(--muted); }
    .meta { margin-top: 0.75rem; font-size: 0.9rem; color: var(--muted); }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      font-size: 0.92em;
      color: var(--code);
      background: #0a1411;
      padding: 0.08rem 0.35rem;
      border-radius: 4px;
    }
    main { padding: 1rem 1.25rem 3rem; }
    section {
      margin: 1.25rem 0;
      padding: 1.1rem 1.1rem 1rem;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
    }
    h2 { margin: 0 0 0.75rem; font-size: 1.25rem; color: #bff3d8; }
    h3 { margin: 1rem 0 0.5rem; font-size: 1.02rem; color: #cfeee0; }
    p { margin: 0.5rem 0; }
    ul { margin: 0.4rem 0 0.4rem 1.25rem; padding: 0; }
    li { margin: 0.2rem 0; }
    pre {
      background: #f7fffb;
      color: #102018;
      border-radius: 8px;
      padding: 1rem;
      overflow-x: auto;
      border: 1px solid #cfe9dc;
      line-height: 1.35;
    }
    pre code { background: transparent; color: inherit; padding: 0; }
    .note {
      font-size: 0.92rem;
      color: var(--muted);
      border-left: 3px solid #2f7a5f;
      padding-left: 0.75rem;
      margin: 0.75rem 0;
    }
    table { width: 100%; border-collapse: collapse; margin-top: 0.5rem; font-size: 0.95rem; }
    th, td { text-align: left; padding: 0.5rem 0.6rem; border-bottom: 1px solid var(--border); vertical-align: top; }
    th { color: #cfeee0; font-weight: 700; }
    a { color: #8ee7c2; }
    footer { padding: 1rem 1.25rem 2rem; color: var(--muted); font-size: 0.88rem; }
    .pill {
      display: inline-block;
      font-size: 0.78rem;
      padding: 0.12rem 0.55rem;
      border: 1px solid #2f7a5f;
      border-radius: 999px;
      color: #bff3d8;
      margin-right: 0.35rem;
    }
  </style>
</head>
<body>
  <header>
    <div class="wrap">
      <p class="meta"><a href="./index.html">← ランディングページ</a></p>
      <h1>${esc(displayName)} 現状の設計</h1>
      <p class="lead">リポジトリのソースコードから生成した、現時点の設計ドキュメントです。</p>
      <p class="meta">
        <span class="pill">自動生成</span>
        生成日: <code>${esc(generatedAt)}</code>
        / 対象: <code>${esc(displayName)}</code> <code>${esc(version)}</code>
        / 生成元: <code>scripts/generate-architecture-doc.ts</code>
      </p>
    </div>
  </header>
  <main class="wrap">
    <section>
      <h2>1. 生成時点の事実</h2>
      <ul>
        <li>エントリ: <code>${esc(facts.entryPath ?? "(not found)")}</code></li>
        <li>ソースファイル: <code>${sourceCount}</code></li>
        <li>HTTP ルート候補: <code>${routeCount}</code></li>
        <li>環境変数: <code>${envCount}</code></li>
      </ul>
      <h3>依存</h3>
      <ul>
        ${li(dependencies.map(([name, range]) => `${name} ${range}`))}
      </ul>
      <h3>開発依存</h3>
      <ul>
        ${li(devDependencies.map(([name, range]) => `${name} ${range}`))}
      </ul>
      <h3>import のリマップ</h3>
      <ul>
        ${li(importRemaps.map(([name, target]) => `${name} → ${target}`))}
      </ul>
      <p class="note">
        このページの図は Mermaid で記述しています。描画用ライブラリは devDependency の
        <code>mermaid@${esc(mermaidAsset.version)}</code> からバージョンと SRI（integrity）を
        生成時に算出し、<code>${esc(mermaidAsset.cdnUrl)}</code> を integrity 付きで読み込みます。
      </p>
    </section>

    <section>
      <h2>2. エントリの import</h2>
      <p><code>${esc(facts.entryPath ?? "(not found)")}</code> から直接 import しているパスと外部パッケージです。</p>
      <pre class="mermaid">${esc(diagramEntry(facts))}</pre>
    </section>

    <section>
      <h2>3. ソース依存グラフ</h2>
      <p>ソースツリー内の相対 import をそのまま結んだグラフです。ノードと辺は生成時に走査したファイルから取得しています。</p>
      <pre class="mermaid">${esc(diagramModules(facts))}</pre>
      <table>
        <thead><tr><th>パス</th><th>先頭コメント</th><th>export</th><th>import 数</th></tr></thead>
        <tbody>
${renderSourceRows(facts.sources)}
        </tbody>
      </table>
    </section>

    <section>
      <h2>4. HTTP ルート</h2>
      <p>ソース中の HTTP メソッド呼び出しから抽出した、パス literal を持つルートです。</p>
      <pre class="mermaid">${esc(diagramRoutes(facts))}</pre>
      <table>
        <thead><tr><th>メソッド</th><th>パス</th><th>定義位置</th></tr></thead>
        <tbody>
${renderRouteRows(facts)}
        </tbody>
      </table>
    </section>

    <section>
      <h2>5. 環境変数</h2>
      <p>ソース中の <code>process.env</code> / <code>env</code> 参照から抽出した名前です。</p>
      <pre class="mermaid">${esc(diagramEnv(facts))}</pre>
      <table>
        <thead><tr><th>名前</th><th>参照元</th></tr></thead>
        <tbody>
${renderEnvRows(facts)}
        </tbody>
      </table>
    </section>

    <section>
      <h2>6. 更新の仕組み</h2>
      <p>
        <code>scripts/generate-architecture-doc.ts</code> がソースを走査して
        <code>docs/architecture.html</code> を再生成し、<code>docs/</code> を GitHub Pages へデプロイします。
      </p>
      <ul>
        <li>ワークフロー: <code>${esc(facts.workflow.path ?? "(not found)")}</code></li>
        <li>trigger: ${esc(facts.workflow.triggers.join(", ") || "(not found)")}</li>
      </ul>
      ${workflowCommands}
    </section>
  </main>
  <footer class="wrap">
    <p>Generated from source by <code>scripts/generate-architecture-doc.ts</code> on ${esc(generatedAt)}.</p>
  </footer>

  <!--
    Mermaid is loaded from jsDelivr pinned to an exact version with an SRI
    integrity hash and crossorigin attribute to mitigate supply-chain risk.
    The version and hash are derived from the installed mermaid devDependency.
  -->
  <script src="${esc(mermaidAsset.cdnUrl)}"
    integrity="${esc(mermaidAsset.integrity)}"
    crossorigin="anonymous"></script>
  <script>
    if (window.mermaid) {
      mermaid.initialize({
        startOnLoad: true,
        securityLevel: "strict",
        theme: "default",
        layout: "dagre",
        look: "classic",
      });
    } else {
      document.querySelectorAll("pre.mermaid").forEach((el) => {
        var msg = document.createElement("p");
        msg.className = "note";
        msg.textContent = "Mermaid ライブラリを読み込めなかったため、図をテキストのまま表示しています。";
        el.parentNode.insertBefore(msg, el);
      });
    }
  </script>
</body>
</html>
`;
}

if (import.meta.main) {
  const facts = collectArchitectureSourceFacts(root);
  const mermaidAsset = resolveMermaidAsset(root);
  const generatedAt = new Date().toISOString().slice(0, 10);
  writeFileSync(
    outputPath,
    renderArchitectureHtml(facts, mermaidAsset, generatedAt),
    "utf-8",
  );
  console.log(`Architecture doc generated: ${outputPath}`);
}
