/**
 * Generate a static architecture design page (docs/architecture.html) from the
 * current source code. The page is published via GitHub Pages (docs/).
 *
 * Run:
 *   bun run scripts/generate-architecture-doc.ts
 */

import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveMermaidAsset } from "./mermaidAsset.ts";

const root = path.resolve(import.meta.dir, "..");
const outputPath = path.join(root, "docs", "architecture.html");
const mermaidAsset = resolveMermaidAsset(root);

const pkg = JSON.parse(
  readFileSync(path.join(root, "package.json"), "utf-8"),
) as {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
};

function listFiles(dir: string, exts: string[]): string[] {
  const abs = path.join(root, dir);
  let entries: string[] = [];
  try {
    entries = readdirSync(abs);
  } catch {
    return [];
  }
  return entries
    .filter((name) => {
      const full = path.join(abs, name);
      try {
        if (statSync(full).isDirectory()) return false;
      } catch {
        return false;
      }
      return exts.some((ext) => name.endsWith(ext)) && !name.includes(".test.");
    })
    .sort();
}

function listDirs(dir: string): string[] {
  const abs = path.join(root, dir);
  let entries: string[] = [];
  try {
    entries = readdirSync(abs);
  } catch {
    return [];
  }
  return entries
    .filter((name) => {
      try {
        return statSync(path.join(abs, name)).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

const libDomain = listDirs("lib/domain");
const libTop = listDirs("lib").filter((d) => d !== "domain");
const compositionFiles = listFiles("composition", [".ts"]);
const routeFiles = listFiles("routes/api", [".ts"]);
const consoleSrcFiles = listFiles("console/src", [".ts", ".tsx"]);
const srcComponents = listFiles("src/components", [".ts", ".tsx"]);
const binScripts = listFiles("bin", [".ts", ".sh"]).length;
const scripts = listFiles("scripts", [".ts", ".sh"]);
const applicationFiles = listFiles("lib/application", [".ts"]);

function readSource(rel: string): string {
  try {
    return readFileSync(path.join(root, rel), "utf-8");
  } catch {
    return "";
  }
}

function hasSource(rel: string): boolean {
  return readSource(rel).length > 0;
}

function exportedHttpMethods(rel: string): string[] {
  const src = readSource(rel);
  return ["GET", "POST", "PUT", "PATCH", "DELETE"].filter((method) =>
    new RegExp(String.raw`export\s+const\s+${method}\b`).test(src),
  );
}

// Module names (source file / directory basenames) used to render diagrams from
// the scanned source tree.
const compositionModuleNames = compositionFiles.map((name) =>
  name.replace(/\.ts$/, ""),
);
const applicationModuleNames = applicationFiles
  .map((name) => name.replace(/\.ts$/, ""))
  .filter((name) => name !== "types");

const indexSource = readSource("index.ts");
const commentRouteMethods = exportedHttpMethods("routes/index.ts");
const metaRouteMethods = exportedHttpMethods("routes/api/meta.ts");
const hasNiconamaCommentSource =
  hasSource("composition/niconamaCommentSource.ts") &&
  indexSource.includes("niconamaCommentSource");
const hasWatchPageStatisticsSource =
  hasSource("composition/watchPageStatisticsSource.ts") &&
  indexSource.includes("watchPageStatisticsSource");
const hasFreezeWatchdog =
  hasSource("composition/broadcastFreezeWatchdog.ts") &&
  indexSource.includes("broadcastFreezeWatchdog");
const hasConsole = hasSource("console/index.ts") || consoleSrcFiles.length > 0;
const hasSseWs =
  indexSource.includes("/api/ws") || indexSource.includes("text/event-stream");

const commentRouteLabel =
  commentRouteMethods.length > 0
    ? `${commentRouteMethods.join("/")} / (取得無効時)`
    : "(none)";
const metaRouteLabel =
  metaRouteMethods.length > 0
    ? metaRouteMethods.map((m) => `${m} /api/meta`).join(", ")
    : "POST /api/meta";

const depAgt = pkg.dependencies?.["automated-gameplay-transmitter"] ?? "(none)";
const depHono = pkg.dependencies?.hono ?? "(none)";
const depPlaywright = pkg.dependencies?.playwright ?? "(none)";

const generatedAt = new Date().toISOString().slice(0, 10);

function esc(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function li(items: string[]): string {
  return items.map((i) => `<li><code>${esc(i)}</code></li>`).join("\n");
}

// Render a Mermaid flowchart node declaration for each given module name.
function mermaidNodeLines(names: string[]): string {
  return names.map((name) => `    ${name}["${name}"]`).join("\n");
}

// Mermaid diagrams. Node/module names are derived from the scanned source
// tree and source-presence checks above. Edges describe runtime flow and should
// be kept consistent with the code; node identifiers/labels come from source
// facts (file names, exported HTTP methods, detected modules) so the generator
// reflects the current source rather than hard-coding stale names.
const diagramSystem = (() => {
  const lines: string[] = ["flowchart LR"];
  lines.push(`  subgraph OBS["OBS (配信PC)"]`);
  lines.push(`    CAP["XSHM capture\\n(Xorg :10)"]`);
  lines.push("  end");
  lines.push(`  subgraph HOST["配信ホスト (Bun / Hono プロセス)"]`);
  lines.push(`    IDX["index.ts\\n(入口・配線)"]`);
  if (compositionModuleNames.length > 0) {
    lines.push(`    COMP["composition/*\\n(組み立て)"]`);
  }
  lines.push(`    ROUTES["routes/\\n(HTTP API)"]`);
  if (hasConsole) {
    lines.push(`    CONSOLE["console/\\n(管理UI/API)"]`);
  }
  lines.push(`    UI["src/ + routes/index\\n(配信画面 UI)"]`);
  lines.push(`    AGT["lib/Agent (MakaMujo)\\n+ MarkovChainModel + TTS"]`);
  lines.push("  end");
  lines.push(`  subgraph EXT["外部"]`);
  lines.push(`    NICONICO["ニコニコ生放送\\n(配信ページ / コメント)"]`);
  lines.push(`    ONECOME["わんコメ\\n(コメント/メタ POST)"]`);
  lines.push(`    VIEWER["視聴者ブラウザ"]`);
  lines.push("  end");
  lines.push("");
  lines.push(
    `  ONECOME -->|"${commentRouteLabel}\\n${metaRouteLabel}"| ROUTES`,
  );
  lines.push("  ROUTES --> IDX");
  if (hasNiconamaCommentSource && compositionModuleNames.length > 0) {
    lines.push(`  NICONICO -->|"配信ページ (ログイン/描画)"| COMP`);
    lines.push(`  COMP -->|"コメント/番組情報取得\\n(Playwright)"| IDX`);
  }
  if (hasWatchPageStatisticsSource && compositionModuleNames.length > 0) {
    lines.push(`  COMP -->|"統計読み取り\\n(Playwright)"| IDX`);
  }
  if (compositionModuleNames.length > 0) {
    lines.push("  IDX --> COMP");
    lines.push("  COMP --> AGT");
  } else {
    lines.push("  IDX --> AGT");
  }
  lines.push(`  AGT -->|"発話 (speech state)"| IDX`);
  if (hasSseWs) {
    lines.push(`  IDX -->|"SSE / WebSocket\\nstate payload"| UI`);
  } else {
    lines.push(`  IDX -->|"state payload"| UI`);
  }
  lines.push(`  UI -->|"配信画面 (HTTP)"| CAP`);
  lines.push(`  CAP -->|"RTMP(S)"| NICONICO`);
  lines.push(`  VIEWER -->|"視聴"| NICONICO`);
  if (hasConsole) {
    lines.push(`  CONSOLE -->|"管理操作"| IDX`);
  }
  return lines.join("\n").trim();
})();

const diagramModules = (() => {
  const lines: string[] = ["flowchart TB"];
  lines.push(`  subgraph entry["入口"]`);
  lines.push(`    INDEX["index.ts"]`);
  lines.push("  end");
  lines.push(`  subgraph composition["composition/ (配線・副作用)"]`);
  lines.push(mermaidNodeLines(compositionModuleNames));
  lines.push("  end");
  lines.push(`  subgraph app["lib/application (アプリ層)"]`);
  lines.push(mermaidNodeLines(applicationModuleNames));
  lines.push("  end");
  lines.push(`  subgraph domain["lib/domain (純関数ポリシー)"]`);
  lines.push(mermaidNodeLines(libDomain));
  lines.push("  end");
  lines.push(`  subgraph agent["lib/Agent + model + TTS + browser"]`);
  lines.push(`    MAKA["MakaMujo (Agent)"]`);
  lines.push(`    MKV["MarkovChainModel"]`);
  lines.push(`    TTS["TTS (OpenJTalk/ALSA)"]`);
  lines.push(`    BRS["Browser (chromium, socket, heartbeat)"]`);
  lines.push("  end");
  lines.push(`  subgraph ui["UI / routes"]`);
  lines.push(`    ROUTE["routes/ (index, api/*)"]`);
  lines.push(`    SRC["src/ (Hono JSX 配信画面)"]`);
  if (hasConsole) lines.push(`    CONS["console/ (管理コンソール)"]`);
  lines.push("  end");
  lines.push("");
  if (compositionModuleNames.length > 0) {
    lines.push("  INDEX --> composition");
    lines.push("  composition --> app");
    lines.push("  composition --> agent");
    lines.push("  app --> domain");
  } else {
    lines.push("  INDEX --> app");
    lines.push("  app --> domain");
  }
  lines.push("  app --> agent");
  lines.push("  INDEX --> ROUTE");
  if (hasConsole) lines.push("  INDEX --> CONS");
  lines.push("  ROUTE --> SRC");
  lines.push("  MAKA --> MKV");
  lines.push("  MAKA --> TTS");
  lines.push("  MAKA --> BRS");
  return lines.join("\n").trim();
})();

const diagramComment = (() => {
  const commentRoute = commentRouteLabel.replace(" (取得無効時)", "");
  const lines: string[] = ["sequenceDiagram", "  autonumber"];
  if (hasNiconamaCommentSource) {
    lines.push(`  participant NIC as ニコニコ配信ページ (常駐ブラウザ)`);
    lines.push(`  participant SRC as niconamaCommentSource`);
  }
  lines.push(`  participant OC as わんコメ (取得無効時)`);
  lines.push(`  participant API as ルート (${commentRoute})`);
  lines.push(`  participant CAS as CommentApplicationService`);
  lines.push(`  participant AG as MakaMujo (Agent)`);
  lines.push(`  participant SQ as SpeechQueue / TTS`);
  lines.push(`  participant PUB as assemblePublishedPayload`);
  lines.push(`  participant SSE as SSE/WS broadcast`);
  lines.push(`  participant UI as 配信画面 (src/)`);
  lines.push("");
  if (hasNiconamaCommentSource) {
    lines.push(`  NIC->>SRC: コメント/番組情報を読み直す`);
    lines.push(`  SRC->>CAS: 新着コメントを postComments で取り込み`);
    lines.push(`  SRC-->>PUB: 番組情報を niconama へマージ`);
  }
  lines.push(`  OC->>API: ${commentRoute} (comments[])`);
  lines.push(`  API->>CAS: コメント取り込み`);
  lines.push(`  CAS->>AG: listen(comments) / canSpeak 判定`);
  lines.push(`  AG->>AG: MarkovChainModel で返答生成`);
  lines.push(`  AG->>SQ: speech(text)`);
  lines.push(`  SQ->>SQ: OpenJTalk -> 再生 (TTS)`);
  lines.push(`  SQ-->>AG: 発話完了`);
  lines.push(`  AG-->>API: speech state 更新`);
  lines.push(`  API->>PUB: 現在状態を集約`);
  lines.push(`  PUB-->>SSE: PublishedStreamPayload`);
  lines.push(`  SSE-->>UI: state (speech, niconama, history...)`);
  lines.push(`  UI-->>UI: 字幕/状態を描画`);
  return lines.join("\n").trim();
})();

const diagramStats = (() => {
  const lines: string[] = ["flowchart LR"];
  const watchBrowserName = compositionModuleNames.includes("watchPageBrowser")
    ? "composition/watchPageBrowser"
    : "composition/watchPageStatisticsSource";
  lines.push(
    `  PAGE["配信ページ\\n(nicolive)"] -->|"Playwright で描画\\n(30s周期, 開いたまま)"| READ["${watchBrowserName}\\n(read / measurePictureMotion)"]`,
  );
  lines.push(
    `  READ -->|"DisplayedStatistics"| MERGE["assemblePublishedPayload\\n(applyDisplayedStatistics)"]`,
  );
  lines.push(
    `  META["${metaRouteLabel}\\n(わんコメ)"] -->|"番組情報/フォールバック"| MERGE`,
  );
  lines.push(`  MERGE --> PAYLOAD["PublishedStreamPayload"]`);
  lines.push(`  PAYLOAD --> SSE["SSE / WS / GET /api/meta"]`);
  if (hasFreezeWatchdog) {
    lines.push(
      `  READ -->|"motion (still/moving/unknown)"| FREEZE["CompositeFreezePolicy\\n(純粋ポリシー)"]`,
    );
    const watchdogName = compositionModuleNames.includes(
      "broadcastFreezeWatchdog",
    )
      ? "broadcastFreezeWatchdog"
      : "freezeWatchdog";
    lines.push(
      `  FREEZE -->|"回復ラング"| WD["${watchdogName}\\n(systemd restart)"]`,
    );
  }
  return lines.join("\n").trim();
})();

const moduleRows: Array<[string, string]> = [
  [
    "index.ts",
    "プロセス入口。Hono サーバ起動、配線、SSE/WS、コメント/メタ API、終了処理",
  ],
  [
    "composition/",
    "副作用の組み立て（agent 配線、配信、アイドル発話、統計採取、停止回復）",
  ],
  [
    "lib/application/",
    "ユースケース層（コメント処理、発話キュー、配信状態、ゲーム進行）",
  ],
  [
    "lib/domain/",
    "純関数ポリシー/値オブジェクト（broadcasting, comments, publication, games, console）",
  ],
  [
    "lib/Agent/",
    "配信エージェント（MakaMujo）。ゲーム・発話・コメント反応の中核",
  ],
  ["lib/MarkovChainModel/", "マルコフ連鎖モデル（学習/生成）"],
  ["lib/TTS/", "音声合成（OpenJTalk）と再生（ALSA）"],
  ["lib/Browser/", "Chromium 制御・ソケット・ハートビート"],
  ["routes/", "HTTP ルート（配信画面 / API / console）"],
  ["src/", "配信画面 UI（Hono JSX、React ではない）"],
  ["console/", "管理コンソール（Hono + UI）"],
  ["scripts/", "運用・生成スクリプト（OGP生成、配信チェック等）"],
  ["tests/", "単体/統合/E2E/シェル/VRT テスト"],
  ["architecture/", "設計・契約ドキュメント（人手管理の正本）"],
  ["docs/", "GitHub Pages 静的資産（ランディング + この設計ページ）"],
];
const moduleRowsHtml = moduleRows
  .map(
    ([name, desc]) =>
      `<tr><td><code>${esc(name)}</code></td><td>${esc(desc)}</td></tr>`,
  )
  .join("\n");

const html = `<!doctype html>
<html lang="ja">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>makamujo 現状の設計（ソースコードから生成）</title>
  <meta name="description" content="makamujo の現状の設計。ソースコードから生成され、main への push ごとに更新されます。" />
  <link rel="icon" href="favicon-32x32.png" type="image/png" />
  <style>
    :root {
      --bg: #0b0f0d;
      --surface: #111a16;
      --surface2: #0d1512;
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
    .meta code { color: var(--code); }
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
    pre.mermaid {
      background: #f7fffb;
      color: #102018;
      border-radius: 8px;
      padding: 1rem;
      overflow-x: auto;
      border: 1px solid #cfe9dc;
      line-height: 1.35;
    }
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
      <h1>makamujo 現状の設計</h1>
      <p class="lead">ソースコードから生成した、配信システム「馬可無序（まかむじょ）」の現状の設計ドキュメントです。</p>
      <p class="meta">
        <span class="pill">自動生成</span>
        生成日: <code>${esc(generatedAt)}</code>
        / 対象: <code>${esc(pkg.name ?? "makamujo")}</code> <code>${esc(pkg.version ?? "")}</code>
        / 生成元: <code>scripts/generate-architecture-doc.ts</code>
      </p>
    </div>
  </header>
  <main class="wrap">
    <section>
      <h2>1. システム概要</h2>
      <p>
        makamujo は、AI VTuber「馬可無序」が自らゲームをプレイし、マルコフ連鎖で生成したトークを
        音声合成で読み上げながらライブ配信するシステムです。Bun + Hono の単一プロセス（<code>index.ts</code>）が
        配信画面（OBS がキャプチャする UI）・コメント/メタ受信 API・SSE/WebSocket による状態配信・
        管理コンソールをまとめて提供します。
      </p>
      <ul>
        <li>ランタイム: Bun / TypeScript（strict, <code>noUncheckedIndexedAccess</code>）</li>
        <li>HTTP フレームワーク: Hono <code>${esc(depHono)}</code></li>
        <li>配信画面 UI: Hono JSX（<code>react</code> は <code>hono/jsx/dom</code> へリマップ。React ではない）</li>
        <li>ゲーム/エージェント連携: <code>automated-gameplay-transmitter</code> <code>${esc(depAgt)}</code></li>
        <li>ブラウザ操作/コメント・番組情報・統計読み取り: Playwright <code>${esc(depPlaywright)}</code>（Chromium）</li>
      </ul>
      <p class="note">
        このページの図は Mermaid で記述しています。描画用ライブラリは devDependency の
        <code>mermaid@${esc(mermaidAsset.version)}</code> からバージョンと SRI（integrity）を
        生成時に算出し、jsDelivr CDN からバージョン固定 + integrity 付きで読み込むことで
        サプライチェーンリスクを低減しています。バージョン更新は Dependabot が行います。
      </p>
    </section>

    <section>
      <h2>2. 全体構成</h2>
      <p>コメント取得（配信ページ / わんコメ）から配信画面描画・番組情報/統計の取り込みまでの全体の流れです。</p>
      <pre class="mermaid">${esc(diagramSystem)}</pre>
      <p class="note">
        コメントと番組情報は、放送者としてログインした配信ページを常駐ブラウザで読み取る経路が
        本番の主経路です（<code>NICONAMA_COMMENT_SOURCE_ENABLED=1</code>）。有効時は <code>${esc(commentRouteLabel.replace(" (取得無効時)", ""))}</code>
        からのコメント転送を止めて二重処理を防ぎ、無効時はわんコメ経路を使います。
      </p>
    </section>

    <section>
      <h2>3. モジュール構成（レイヤ）</h2>
      <p>
        入口（<code>index.ts</code>）が <code>composition/</code> で副作用を組み立て、
        アプリ層（<code>lib/application</code>）がドメインの純関数ポリシー（<code>lib/domain</code>）と
        エージェント/モデル/TTS を束ねます。依存の向きは「入口・配線 → アプリ層 → ドメイン/外部アダプタ」です。
      </p>
      <pre class="mermaid">${esc(diagramModules)}</pre>

      <h3>主要ディレクトリ（ソースコード上の実体）</h3>
      <table>
        <thead><tr><th>パス</th><th>役割</th></tr></thead>
        <tbody>
${moduleRowsHtml}
        </tbody>
      </table>
    </section>

    <section>
      <h2>4. コメントから発話・画面反映まで</h2>
      <p>コメント（本番は配信ページからの取得、無効時はわんコメからの <code>${esc(commentRouteLabel.replace(" (取得無効時)", ""))}</code>）が、エージェントの返答・音声合成・配信画面の字幕更新に反映される流れです。</p>
      <pre class="mermaid">${esc(diagramComment)}</pre>
      <ul>
        <li>配信ページからの取得: <code>composition/niconamaCommentSource.ts</code> が常駐ブラウザ（<code>composition/commentPageBrowser.ts</code> / <code>composition/chromiumCommentPageBrowser.ts</code>）でコメントと番組情報を読み直し、新着コメントを <code>index.ts</code> 経由で <code>CommentApplicationService.listen</code> へ渡す。カーソルを <code>var/</code> に永続化して再起動時の二重処理を防ぐ。</li>
        <li>HTTP 受信: <code>routes/index.ts</code> (<code>${esc(commentRouteLabel.replace(" (取得無効時)", ""))}</code> は取得無効時のみ) と <code>routes/api/speech-history.ts</code> (GET) など。</li>
        <li>状態の公開: <code>lib/domain/publication/assemblePublishedPayload.ts</code> が公開用ペイロードを組み立て、SSE/WS で配信画面へ送る。</li>
        <li>無音時の発話: <code>composition/idleSpeechTimer.ts</code> が沈黙ポリシーに従い自発発話を促す。</li>
      </ul>
    </section>

    <section>
      <h2>5. 配信ページからの情報読み取りと停止回復</h2>
      <p>
        視聴者数/コメント数/広告pt/ギフトpt は配信ページをブラウザで描画して読む（HTML には値が無く unama WebSocket で埋まるため）。
        取得値は公開ペイロードへマージされます。番組情報（タイトル / URL・ID / 開始時刻 / 放送中判定）も
        同じページの埋め込み JSON から読み、公開ペイロードの <code>niconama</code> へ反映します。
        また、配信映像の停止（合成出力のフリーズ）を検知した場合は純粋ポリシーの判定に従い段階的に回復します。
      </p>
      <pre class="mermaid">${esc(diagramStats)}</pre>
      <ul>
        <li>統計の純関数: <code>lib/domain/broadcasting/watchPageStatistics.ts</code> / <code>lib/domain/publication/assemblePublishedPayload.ts</code></li>
        <li>コメント/番組情報の純関数: <code>lib/domain/comments/watchPageComments.ts</code> / <code>lib/domain/broadcasting/watchPageProgram.ts</code></li>
        <li>ブラウザ実体: <code>composition/watchPageBrowser.ts</code>（契約） / <code>composition/chromiumWatchPageBrowser.ts</code>（Playwright 実装、必要時に動的 import）</li>
        <li>停止回復ポリシー: <code>lib/domain/broadcasting/CompositeFreezePolicy.ts</code>、実行: <code>composition/broadcastFreezeWatchdog.ts</code></li>
      </ul>
    </section>

    <section>
      <h2>6. ソースコードから読み取ったモジュール一覧（生成時点）</h2>
      <p>以下は生成スクリプトがソースツリーを走査して収集した、現時点の主要モジュールです（テストファイル除く）。</p>
      <h3>lib/domain/*（ドメイン）</h3>
      <ul>${li(libDomain)}</ul>
      <h3>lib/*（ドメイン以外の主要モジュール）</h3>
      <ul>${li(libTop)}</ul>
      <h3>composition/</h3>
      <ul>${li(compositionFiles)}</ul>
      <h3>routes/api/</h3>
      <ul>${li(routeFiles)}</ul>
      <h3>src/components/（配信画面）</h3>
      <ul>${li(srcComponents)}</ul>
      <h3>console/src/</h3>
      <ul>${li(consoleSrcFiles)}</ul>
      <h3>scripts/（${scripts.length} ファイル）</h3>
      <ul>${li(scripts)}</ul>
      <p class="note">bin/ 配下のスクリプト数: ${binScripts}（詳細はソース参照）。</p>
    </section>

    <section>
      <h2>7. 更新の仕組み</h2>
      <p>
        GitHub Actions の <code>pages.yml</code> が <code>main</code> への push を契機に実行され、
        OGP 画像生成に続けてこのページを <code>scripts/generate-architecture-doc.ts</code> で再生成し、
        <code>docs/</code> を GitHub Pages へデプロイします。つまり、main のソースコードが変わるたびに
        この設計ページも自動で更新されます。
      </p>
      <p class="note">
        <code>GITHUB_TOKEN</code> によるマージでは GitHub Actions の push イベントが発生しないため、
        その場合でも更新されるように <code>pages.yml</code> は <code>workflow_dispatch</code> でも
        起動できます。マージ後の <code>auto-merge.yml</code> が <code>pages.yml</code> を明示的に
        dispatch します（<code>cd.yml</code> は makamujo 本体のデプロイ専用です）。
      </p>
      <p>
        描画用 Mermaid のバージョンと SRI は、devDependency の <code>mermaid</code>（現在
        <code>${esc(mermaidAsset.version)}</code>）から生成時に算出します。Dependabot が
        <code>package.json</code> / <code>bun.lock</code> を更新すると、次回のデプロイで
        このページの参照バージョンと integrity も自動的に追従します。
      </p>
    </section>
  </main>
  <footer class="wrap">
    <p>Generated from source by <code>scripts/generate-architecture-doc.ts</code> on ${esc(generatedAt)}.</p>
  </footer>

  <!--
    Mermaid is loaded from jsDelivr pinned to an exact version with an SRI
    integrity hash and crossorigin attribute to mitigate supply-chain risk.
    The version and hash are derived from the installed mermaid devDependency,
    which Dependabot updates automatically. Do not edit them by hand.
  -->
  <script src="${esc(mermaidAsset.cdnUrl)}"
    integrity="${esc(mermaidAsset.integrity)}"
    crossorigin="anonymous"></script>
  <script>
    // Render only after the pinned library is available.
    if (window.mermaid) {
      // Mermaid 12 changed the default layout to ELK and the default look to
      // "neo". Pin the pre-12 defaults so upgrading Mermaid does not silently
      // relayout or recolour the published diagrams.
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

writeFileSync(outputPath, html, "utf-8");
console.log(`Architecture doc generated: ${outputPath}`);
