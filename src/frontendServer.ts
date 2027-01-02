import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { compileTailwindCss } from "../lib/tailwind";

const MAIN_BUILD_PATH = resolve(process.cwd(), "var/main/build");
const MAIN_SOURCE_HTML_PATH = resolve(process.cwd(), "src/index.html");

/** Browser bundle へ差し込むビルド時設定（未設定なら Live2D 外部接続/モーションは無効） */
export function frontendDefine(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return {
    "process.env.LIVE2D_VTS_WS_URL": JSON.stringify(
      env.LIVE2D_VTS_WS_URL ?? "",
    ),
    "process.env.LIVE2D_MOTION_ENABLED": JSON.stringify(
      env.LIVE2D_MOTION_ENABLED ?? "",
    ),
  };
}

let mainBuildPromise: Promise<void> | null = null;
let builtMainHtml: string | null = null;

function getContentType(filePath: string): string | undefined {
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  return undefined;
}

function normalizeMainHtml(source: string, compiledCss?: string): string {
  const rewrittenHtml = source.replace(
    /src=(['"])\.\/frontend\.tsx\1/,
    "src=$1./frontend.js$1",
  );
  let result = rewrittenHtml;
  if (compiledCss) {
    result = result.replace(
      /<\/head>/i,
      `  <style>${compiledCss}</style>\n</head>`,
    );
  }
  if (!result.match(/<link[^>]+href=(['"])\.\/frontend\.css\1/)) {
    result = result.replace(
      /<\/head>/i,
      '  <link rel="stylesheet" href="./frontend.css" />\n</head>',
    );
  }
  return result;
}

async function buildMainFrontend() {
  mkdirSync(MAIN_BUILD_PATH, { recursive: true });
  const result = await Bun.build({
    entrypoints: [resolve(process.cwd(), "src/frontend.tsx")],
    outdir: MAIN_BUILD_PATH,
    publicPath: "/",
    splitting: true,
    target: "browser",
    minify: process.env.NODE_ENV === "production",
    define: frontendDefine(),
    // @ts-expect-error: alias is a valid Bun.build option but not yet typed in bun-types
    alias: {
      react: "hono/jsx/dom",
      "react/jsx-runtime": "hono/jsx/dom/jsx-runtime",
      "react/jsx-dev-runtime": "hono/jsx/dom/jsx-dev-runtime",
      "hono/jsx": "hono/jsx/dom",
      "hono/jsx/jsx-runtime": "hono/jsx/dom/jsx-runtime",
      "hono/jsx/jsx-dev-runtime": "hono/jsx/dom/jsx-dev-runtime",
    },
  });
  if (!result.success) {
    throw new Error("Main frontend build failed");
  }

  const compiledCss = await compileTailwindCss("src/index.css");
  builtMainHtml = normalizeMainHtml(
    readFileSync(MAIN_SOURCE_HTML_PATH, "utf-8"),
    compiledCss,
  );
}

function ensureMainFrontendBuilt(): Promise<void> {
  if (!mainBuildPromise) {
    mainBuildPromise = (async () => {
      try {
        await buildMainFrontend();
      } catch (error) {
        mainBuildPromise = null;
        console.error("[ERROR] main frontend build failed", error);
        throw error;
      }
    })();
  }
  return mainBuildPromise;
}

function getMainFrontendAssetPath(pathname: string): string | null {
  if (!pathname.includes(".") || pathname.endsWith("/")) return null;

  const resolved = resolve(MAIN_BUILD_PATH, pathname.slice(1));
  const normalizedBuildPath = resolve(MAIN_BUILD_PATH);
  const normalizedResolved = resolve(resolved);
  const relativePath = relative(normalizedBuildPath, normalizedResolved);
  if (relativePath.startsWith("..")) return null;
  if (!existsSync(normalizedResolved)) return null;
  return normalizedResolved;
}

export async function handleCatchAll(req: Request): Promise<Response> {
  await ensureMainFrontendBuilt();
  const url = new URL(req.url);

  const assetPath = getMainFrontendAssetPath(url.pathname);
  if (assetPath) {
    const headers: Record<string, string> = {};
    const contentType = getContentType(assetPath);
    if (contentType) headers["Content-Type"] = contentType;
    return new Response(Bun.file(assetPath), { headers });
  }

  if (!builtMainHtml) {
    return new Response("Frontend build incomplete", { status: 503 });
  }

  return new Response(builtMainHtml, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}
