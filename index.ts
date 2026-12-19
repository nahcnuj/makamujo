// Dynamically import `automated-gameplay-transmitter` at runtime so that
// its internal IPC listeners do not run during module evaluation which
// can cause uncaught exceptions on CI (e.g., named-pipe collisions).
// We'll initialize a fallback agent first and replace it if the import
// and initialization succeed.

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
// Use the global `setInterval` timer instead of the Node
// `timers/promises` async iterator. The async iterator can behave
// inconsistently across runtimes; using a classic timer keeps the
// process alive reliably.
import { parseArgs } from "node:util";
import { serve } from "bun";
import { Hono } from "hono";
import {
  createFallbackAgent,
  persistTalkModel,
  tryCreateExternalAgentApi,
} from "./composition/agentWiring";
import {
  broadcastCurrentPayload,
  broadcastToWsClients,
  createSseStream as createSseStreamImpl,
  sseBroadcast,
  type WsLike,
} from "./composition/broadcast";
import {
  createSystemdRecovery,
  startBroadcastFreezeWatchdog,
} from "./composition/broadcastFreezeWatchdog";
import { startIdleSpeechTimer } from "./composition/idleSpeechTimer";
import {
  isNiconamaCommentSourceEnabled,
  startNiconamaCommentSource,
} from "./composition/niconamaCommentSource";
import { createSignInViewer } from "./composition/signInViewer";
import { startWatchPageStatisticsSource } from "./composition/watchPageStatisticsSource";
import { startConsoleServer } from "./console/index";
import {
  ANOMALY_ALERT_STATE_BASENAME,
  loadAnomalyAlertState,
  saveAnomalyAlertState,
} from "./lib/application/anomalyAlertStateStore";
import {
  COMMENT_CURSOR_BASENAME,
  loadCommentCursor,
  saveCommentCursor,
} from "./lib/application/commentCursorStore";
import {
  COMPOSITE_FREEZE_STATE_BASENAME,
  loadCompositeFreezeState,
  saveCompositeFreezeState,
} from "./lib/application/compositeFreezeStateStore";
import { createCookieClickerSaveStore } from "./lib/application/cookieClickerSaveStore";
import { createWebhookNotifier } from "./lib/application/healthNotification";
import {
  createProgramOperationStore,
  PROGRAM_OPERATION_STATE_BASENAME,
} from "./lib/application/programOperationStore";
import type { StreamBaseline } from "./lib/application/streamBaselineStore";
import {
  loadStreamBaselineWithRecovery,
  STREAM_BASELINE_BASENAME,
  saveStreamBaseline,
} from "./lib/application/streamBaselineStore";
import { createVigilantFiestaHighscoreStore } from "./lib/application/vigilantFiestaHighscoreStore";
import {
  isNoVncReserveOwned,
  runSystemctl,
  setNoVncRunning,
  stopNoVncUnlessReserveOwned,
} from "./lib/Browser/niconicoSession";
import type { WatchPageProgram } from "./lib/domain/broadcasting/watchPageProgram";
import {
  type DisplayedStatistics,
  retainDefinedStatistics,
} from "./lib/domain/broadcasting/watchPageStatistics";
import {
  assemblePublishedPayload,
  attachReplyTargetToPublished,
  extractMetaPostBody,
  GENERATED_SPEECH_HISTORY_SSE_SIZE,
  mergePublishedProgramInfo,
  mergeWatchPageProgramInfo,
} from "./lib/domain/publication/assemblePublishedPayload";
import { FallbackTTS, MakaMujo, MarkovChainModel, TTS } from "./lib/server";
import { normalizePublishedStreamState } from "./lib/streamState";
import { compileTailwindCss, createCssResponse } from "./lib/tailwind";
import type { SpeechHistoryEntry } from "./routes/api/speech-history";
import * as speechHistoryRoute from "./routes/api/speech-history";
import * as index from "./routes/index";
import { handleCatchAll } from "./src/frontendServer";

let runtimeCleanedUp = false;

process.on("exit", exitHandler.bind(null, { cleanup: true }));
process.on("SIGINT", signalHandler.bind(null, { exit: true }));
// systemd stops makamujo-screen.service with SIGTERM, and an unhandled signal
// kills the process without running the "exit" hook — which would leak the TTS
// scratch directory on every single stop. The VPS temp filesystem is 2 GB.
process.on("SIGTERM", signalHandler.bind(null, { exit: true }));
process.on("SIGHUP", signalHandler.bind(null, { exit: true }));
process.on("SIGUSR1", signalHandler.bind(null, { exit: true }));
process.on("SIGUSR2", signalHandler.bind(null, { exit: true }));
process.on("unhandledRejection", (reason) => {
  try {
    console.error(
      "[UNHANDLED_REJECTION]",
      reason instanceof Error
        ? (reason.stack ?? reason.message)
        : String(reason),
    );
  } catch {}
});
process.on("uncaughtException", (err) => {
  try {
    // Log the exception for diagnostics
    console.error(
      "[UNCAUGHT_EXCEPTION]",
      err instanceof Error ? (err.stack ?? err.message) : String(err),
    );
  } catch {}

  // Do not terminate the process for transient IPC listen failures
  // (e.g., EADDRINUSE on Windows named pipes) so tests can recover.
  const message = err instanceof Error ? (err.message ?? "") : String(err);
  if (
    message.includes("Failed to listen at") ||
    message.includes("EADDRINUSE")
  ) {
    console.warn(
      "[WARN] Ignoring transient IPC listen error to keep server running for tests:",
      message,
    );
    return;
  }

  // For other uncaught exceptions, perform the existing exit behavior.
  exitHandler({ exit: true }, 1);
});

const {
  values: { model: modelFile, port },
} = parseArgs({
  options: {
    model: {
      short: "m",
      type: "string",
      default: "./var/model.json",
    },
    data: {
      short: "d",
      type: "string",
      default: "./var/cookieclicker.txt",
    },
    port: {
      short: "p",
      // parseArgs only supports 'string' and 'boolean'; convert to Number when using
      type: "string",
      default: "7777",
    },
  },
});

// Rely on Bun's `--hot` and Bun.build watch mode in development.

const model = ((file) => {
  try {
    return MarkovChainModel.fromFile(file);
  } catch (_err) {
    console.warn("failed to open the file", file);
    return new MarkovChainModel();
  }
})(modelFile);

const tts =
  process.platform !== "win32"
    ? (() => {
        const htsvoiceFile =
          "/usr/share/hts-voice/nitech-jp-atr503-m001/nitech_jp_atr503_m001.htsvoice";
        const dictionaryDir = "/var/lib/mecab/dic/open-jtalk/naist-jdic";
        return new TTS({
          htsvoiceFile,
          dictionaryDir,
        });
      })()
    : new FallbackTTS();

const streamBaselinePath = resolve(
  process.cwd(),
  "var",
  STREAM_BASELINE_BASENAME,
);
const streamCommentRecordsDir = resolve(process.cwd(), "var", "comments");
const programOperationStatePath = resolve(
  process.cwd(),
  "var",
  PROGRAM_OPERATION_STATE_BASENAME,
);

const initialStreamBaseline = loadStreamBaselineWithRecovery(
  streamBaselinePath,
  streamCommentRecordsDir,
);
// Single source of truth for everything persisted to
// `var/stream-baseline.json`. Comment tracking (`onBaselineChange`) and
// retained statistics (`onStatistics`) update disjoint fields, so each write
// must persist the merged object: writing one field group alone used to drop
// the other's data and leave the file "half-baked".
let streamBaseline: StreamBaseline = initialStreamBaseline;
const persistStreamBaseline = (): void => {
  saveStreamBaseline(streamBaselinePath, streamBaseline);
};
const programOperationStore = createProgramOperationStore(
  programOperationStatePath,
);
let publishProgramAnnouncement: () => void = () => {};

let reportProgramOperation: (report: unknown) => Promise<void> = async () => {};

const streamer = MakaMujo.fromBaseline(initialStreamBaseline, model, tts, {
  onBaselineChange: (baseline) => {
    streamBaseline = {
      ...streamBaseline,
      previousStreamCommentCount: baseline.previousStreamCommentCount,
      currentProgramUrl: baseline.currentProgramUrl,
      currentProgramLatestCommentNo: baseline.currentProgramLatestCommentNo,
      lastCommentAt: baseline.lastCommentAt,
    };
    persistStreamBaseline();
  },
  vigilantFiestaStore: createVigilantFiestaHighscoreStore(),
  cookieClickerSave: createCookieClickerSaveStore(),
  programOperationsPolicy: {
    // 年次ルール（#1792）を差し込むまで、本番ルールは空。機構だけを有効にする。
    rules: [],
    store: programOperationStore,
    publish: () => {
      publishProgramAnnouncement();
    },
    report: async (report) => {
      await reportProgramOperation(report);
    },
  },
});

// Provide an in-memory fallback agent synchronously so the rest of the
// server initialization can reference `agent` without awaiting a dynamic
// import. We'll try to dynamically import and initialize the real
// `automated-gameplay-transmitter` agent later and replace this fallback
// when possible.
let lastPublishedStreamState: unknown;
// 配信ページから読んだ最新の番組情報。`getCurrentStreamPayload` で
// `niconama` にマージし、POST /api/meta が持たない項目だけを補う。
let watchPageProgramInfo: WatchPageProgram | undefined;
// 未取得なら undefined のまま。`POST /api/meta` へフォールバックする。
let watchPageDisplayedStatistics: DisplayedStatistics | undefined;
// ページが `-` でも、PUT / POST に無い統計は消さない。
// 前回プロセスの値を baseline から復元して、cron 再起動をまたいで保持する。
let retainedWatchPageStatistics: DisplayedStatistics | undefined =
  initialStreamBaseline.retainedStatistics;
let currentSpeechState = { speech: "", silent: false };
// WebSocket clients connected to the broadcasting server.
const wsClients = new Set<WsLike>();

// Server-Sent Events (SSE) clients: store controller objects so we can
// push `data: ...\n\n` frames to each connected client.
const sseClients = new Set<ReadableStreamDefaultController<string>>();

const createSseStream = (label: string) =>
  createSseStreamImpl(label, sseClients, getCurrentStreamPayload);

const broadcastCurrentPayloadLocal = (logContext: string) =>
  broadcastCurrentPayload(
    logContext,
    getCurrentStreamPayload,
    sseClients,
    wsClients,
  );

publishProgramAnnouncement = () => {
  broadcastCurrentPayloadLocal("onProgramOperation");
};
const programOperationNotifier = createWebhookNotifier({
  url: process.env.MAKAMUJO_HEALTH_WEBHOOK_URL,
});
reportProgramOperation = async (report) => {
  const r = report as { headline?: string; detail?: string };
  console.info("[PROGRAM-OPERATION]", JSON.stringify(report));
  await programOperationNotifier({
    kind: "program-operation",
    summary: typeof r.headline === "string" ? r.headline : "program operation",
    detail: typeof r.detail === "string" ? r.detail : JSON.stringify(report),
    detectedAtMs: Date.now(),
  });
};

const getCurrentStreamPayload = () => {
  return assemblePublishedPayload({
    lastPublished: mergeWatchPageProgramInfo(
      lastPublishedStreamState,
      watchPageProgramInfo,
    ),
    agentStreamState: mergeWatchPageProgramInfo(
      agent.getStreamState?.(),
      watchPageProgramInfo,
    ),
    displayedStatistics: watchPageDisplayedStatistics,
    retainedStatistics: retainedWatchPageStatistics,
    streamer: {
      canSpeak: streamer.canSpeak,
      currentGame: streamer.currentGame,
      currentNGramSize: streamer.currentNGramSize,
      currentNGramSizeRaw: streamer.currentNGramSizeRaw,
      commentCount: streamer.streamState?.meta?.total?.comments,
      previousStreamCommentCount: streamer.previousStreamCommentCount,
      supportAnnouncements: streamer.supportAnnouncements,
    },
    speechState: agent.getSpeech(),
    history: generatedSpeechHistory,
    historySseSize: GENERATED_SPEECH_HISTORY_SSE_SIZE,
    programOperation: streamer.getProgramOperationsSnapshot().announcement,
  });
};

const normalizeSpeechText = (speech: unknown): string | undefined => {
  if (typeof speech === "string") {
    return speech;
  }

  if (!speech || typeof speech !== "object") {
    return undefined;
  }

  if ("text" in speech && typeof speech.text === "string") {
    return speech.text;
  }

  if ("speech" in speech && typeof speech.speech === "string") {
    return speech.speech;
  }

  return undefined;
};

let agent = createFallbackAgent(
  () => lastPublishedStreamState,
  (data) => {
    lastPublishedStreamState = data;
  },
  () => currentSpeechState,
  (state) => {
    currentSpeechState = state;
  },
  // Keep comments flowing while AGT createAgentApi is loading (or if it fails).
  (comments) => {
    streamer.listen(comments as Parameters<typeof streamer.listen>[0]);
  },
);

// Attempt to dynamically load the external agent API. This avoids module
// evaluation side-effects at import time (such as binding to IPC paths)
// which can cause transient failures in CI and local test runs.
void tryCreateExternalAgentApi(streamer).then((external) => {
  if (external !== undefined) {
    agent = external;
  }
});
// Keep a larger buffer in memory for pagination while limiting the SSE payload size.
const GENERATED_SPEECH_HISTORY_BUFFER_SIZE = 200;
const generatedSpeechHistory: SpeechHistoryEntry[] = [];
let generatedSpeechHistorySequence = 0;

// Bind the in-memory array to the speech-history route handler.
speechHistoryRoute.setSpeechHistoryRef(generatedSpeechHistory);

let clearSpeechTimer: ReturnType<typeof setTimeout> | undefined;

streamer.onSpeech(async (event) => {
  const speechText = normalizeSpeechText(event) ?? "";
  const traceNodes =
    typeof event === "object" &&
    event !== null &&
    "nodes" in event &&
    Array.isArray(event.nodes)
      ? event.nodes.filter((node): node is string => typeof node === "string")
      : undefined;
  const nGram =
    typeof event === "object" &&
    event !== null &&
    "nGram" in event &&
    typeof event.nGram === "number"
      ? event.nGram
      : streamer.currentNGramSize;
  const nGramRaw =
    typeof event === "object" &&
    event !== null &&
    "nGramRaw" in event &&
    typeof event.nGramRaw === "number"
      ? event.nGramRaw
      : streamer.currentNGramSizeRaw;
  generatedSpeechHistorySequence += 1;
  generatedSpeechHistory.unshift({
    id: `speech-${generatedSpeechHistorySequence}`,
    speech: speechText,
    nGram,
    nGramRaw,
    nodes: traceNodes,
  });
  if (generatedSpeechHistory.length > GENERATED_SPEECH_HISTORY_BUFFER_SIZE) {
    generatedSpeechHistory.length = GENERATED_SPEECH_HISTORY_BUFFER_SIZE;
  }
  if (clearSpeechTimer) {
    clearTimeout(clearSpeechTimer);
    clearSpeechTimer = undefined;
  }
  agent.setSpeech(speechText);
  // Notify console clients immediately when a new utterance starts.
  broadcastCurrentPayloadLocal("onSpeech");
});

streamer.onSpeechComplete(async () => {
  if (clearSpeechTimer) {
    clearTimeout(clearSpeechTimer);
  }
  // Notify console clients that the utterance has finished.
  broadcastCurrentPayloadLocal("onSpeechComplete");
  clearSpeechTimer = setTimeout(() => {
    const speechState = agent.getSpeech();
    if (!speechState.silent) {
      agent.setSpeech("");
    }
    clearSpeechTimer = undefined;
    // Notify console clients that the displayed speech has been cleared.
    broadcastCurrentPayloadLocal("onSpeechClear");
  }, 1000);
});

// Notify console clients when game state changes via browser IPC.
streamer.onGameStateChange(() => {
  broadcastCurrentPayloadLocal("onGameStateChange");
});

// Defer starting the stream playback until after the HTTP servers are up.
// This reduces startup latency observed in CI where synchronous work here
// could delay the process becoming responsive to health checks.

const portNumber = parseInt(port ?? "7777", 10);
if (!Number.isFinite(portNumber) || portNumber < 1 || portNumber > 65535) {
  console.error(
    `Invalid port: ${port}. Must be an integer between 1 and 65535.`,
  );
  process.exit(1);
}

/**
 * コメント取得は `NICONAMA_COMMENT_SOURCE_ENABLED=1` のとき有効。本番は
 * systemd unit で有効化する（デプロイ後に実放送で確認）。無効時は既存の
 * PUT /（わんコメ）経路を使う。有効時は PUT 経路を止めて二重処理を防ぐ。
 */
const niconamaCommentSourceEnabled = isNiconamaCommentSourceEnabled();
let warnedPutCommentIngressDisabled = false;

// Hono app for API routes (delegated from the '/api/*' route below).
const apiApp = new Hono()
  .get("/api/speech", () => {
    const speechState = agent.getSpeech();
    // Overlay uses `silent` for 「（コメントしてね）」. Align with silence policy
    // (canSpeak / speechable), not only an optional field on the speech object.
    const canSpeak =
      typeof streamer.canSpeak === "boolean"
        ? streamer.canSpeak
        : typeof (agent as { canSpeak?: boolean }).canSpeak === "boolean"
          ? Boolean((agent as { canSpeak?: boolean }).canSpeak)
          : true;
    return Response.json({
      speech: normalizeSpeechText(speechState) ?? "",
      silent: !canSpeak,
    });
  })
  .get("/api/speech-history", (c) => speechHistoryRoute.GET(c.req.raw))
  .get("/api/game", () => {
    return Response.json(agent.getGame() ?? {});
  })
  .get("/api/meta", () => {
    return Response.json(getCurrentStreamPayload());
  })
  .post("/api/meta", async (c) => {
    try {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch (err) {
        console.warn(
          "[WARN] POST /api/meta failed to parse JSON body:",
          err instanceof Error ? err.message : String(err),
        );
        return Response.json({}, { status: 400 });
      }

      let { replyTargetComment, published } = extractMetaPostBody(body);
      const previousPublished = lastPublishedStreamState;

      try {
        agent.publishStreamState?.(published);
      } catch (err) {
        console.warn(
          "[WARN] failed to forward stream state to streamer:",
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        published = normalizePublishedStreamState(published);
        published = attachReplyTargetToPublished(published, replyTargetComment);
      } catch (err) {
        console.warn(
          "[WARN] failed to normalize published stream state:",
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        lastPublishedStreamState = mergePublishedProgramInfo(
          previousPublished,
          published,
        );
      } catch (err) {
        console.warn(
          "[WARN] failed to persist published stream state locally:",
          err instanceof Error ? err.message : String(err),
        );
      }

      try {
        broadcastToWsClients(wsClients, getCurrentStreamPayload());
      } catch (err) {
        console.warn(
          "[WARN] failed to broadcast to WebSocket clients:",
          err instanceof Error ? err.message : String(err),
        );
      }
      try {
        sseBroadcast(sseClients, getCurrentStreamPayload());
      } catch (err) {
        console.warn(
          "[WARN] failed to broadcast to SSE clients:",
          err instanceof Error ? err.message : String(err),
        );
      }

      return Response.json({});
    } catch (err) {
      console.error(
        "[ERROR] POST /api/meta handler crashed:",
        err instanceof Error ? (err.stack ?? err.message) : String(err),
      );
      return Response.json({}, { status: 500 });
    }
  })
  .get("/api/program-operations", () => {
    return Response.json(streamer.getProgramOperationsSnapshot());
  })
  .post("/api/program-operations/:id/approve", async (c) => {
    let body: unknown = {};
    try {
      body = await c.req.json();
    } catch {
      // no body is fine
    }
    const gate = (body as { gate?: unknown })?.gate;
    if (gate !== "plan" && gate !== "announcement" && gate !== "report") {
      return Response.json(
        { ok: false, error: "invalid gate" },
        { status: 400 },
      );
    }
    const ok = await streamer.approveProgramOperation(c.req.param("id"), gate);
    if (ok) {
      broadcastCurrentPayloadLocal("onProgramOperationApprove");
    }
    return Response.json({ ok });
  })
  .post("/api/program-operations/:id/cancel", async (c) => {
    let body: unknown = {};
    try {
      body = await c.req.json();
    } catch {
      // no body is fine
    }
    const note = (body as { note?: unknown })?.note;
    const ok = await streamer.cancelProgramOperation(
      c.req.param("id"),
      typeof note === "string" && note.length > 0 ? note : undefined,
    );
    if (ok) {
      broadcastCurrentPayloadLocal("onProgramOperationCancel");
    }
    return Response.json({ ok });
  });

type WsData = { label: string };

const MAIN_BUILD_PATH = resolve(process.cwd(), "var/main/build");
const MAIN_SOURCE_HTML_PATH = resolve(process.cwd(), "src/index.html");

let mainBuildPromise: Promise<void> | null = null;
let _builtMainHtml: string | null = null;

function normalizeMainHtml(source: string): string {
  // Replace the TypeScript entrypoint reference with the compiled output filename.
  const result = source.replace(
    /src=(["'])\.\/frontend\.tsx\1/,
    "src=$1./frontend.js$1",
  );
  if (result === source) {
    console.warn(
      '[WARN] normalizeMainHtml: expected <script src="./frontend.tsx"> was not found in HTML',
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
    // Redirect React imports to hono/jsx/dom so AGT components share the
    // same JSX runtime as the app's own hono/jsx/dom code.
    // This is safe because the AGT components used in this codebase (Box,
    // Container, Layout, HighlightOnChange, CharacterSprite) only rely on
    // the subset of React APIs (createElement, hooks) that hono/jsx/dom
    // also implements. AGT-specific React APIs (e.g. createRoot) are never
    // imported in src/; they remain available in console/src/ which has its
    // own separate build.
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
  _builtMainHtml = normalizeMainHtml(
    readFileSync(MAIN_SOURCE_HTML_PATH, "utf-8"),
  );
}

function _ensureMainFrontendBuilt(): Promise<void> {
  if (!mainBuildPromise) {
    mainBuildPromise = (async () => {
      try {
        await buildMainFrontend();
      } catch (error) {
        // Reset so the next request can retry the build.
        mainBuildPromise = null;
        console.error("[ERROR] main frontend build failed", error);
        throw error;
      }
    })();
  }
  return mainBuildPromise;
}

function _getMainFrontendAssetPath(pathname: string): string | null {
  // Only serve files (paths with an extension that aren't root-only)
  if (!pathname.includes(".") || pathname.endsWith("/")) return null;
  const resolved = resolve(MAIN_BUILD_PATH, pathname.slice(1));
  // Prevent path traversal: ensure the resolved path is within the build directory.
  // Normalize both paths before comparing to handle any OS-specific separator differences.
  const normalizedBuildPath = resolve(MAIN_BUILD_PATH);
  const normalizedResolved = resolve(resolved);
  if (!normalizedResolved.startsWith(`${normalizedBuildPath}/`)) return null;
  if (!existsSync(normalizedResolved)) return null;
  return normalizedResolved;
}

function _getMainAssetContentType(filePath: string): string | undefined {
  if (filePath.endsWith(".js")) return "application/javascript; charset=utf-8";
  if (filePath.endsWith(".css")) return "text/css; charset=utf-8";
  if (filePath.endsWith(".html")) return "text/html; charset=utf-8";
  return undefined;
}

/**
 * Build a stream (SSE/WebSocket) route handler for the given label.
 * Returns an SSE stream when `Accept: text/event-stream` is requested.
 * WebSocket upgrades are handled at the serve.fetch level before Hono.
 */
const makeStreamHandler =
  (label: string) =>
  (req: Request): Response => {
    const accept = req.headers.get("accept") ?? "";
    try {
      console.log(
        `[TRACE] ${label} handler invoked, accept=`,
        accept,
        "upgrade=",
        req.headers.get("upgrade"),
      );
    } catch {}
    if (accept.includes("text/event-stream")) {
      return new Response(createSseStream(label), {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Access-Control-Allow-Origin": "*",
        },
        status: 200,
      });
    }
    return new Response("websocket upgrade unavailable", { status: 501 });
  };

// mainServer is assigned synchronously right after serve(...) returns
// below. Route handlers only run when requests arrive (after the event-loop
// yields), so mainServer is always defined by the time a handler executes.
// The non-null assertion (!) is therefore safe; the runtime check below
// provides an extra guard for unexpected scenarios.
/** Initialized after serve(); optional so crash-path exitHandler avoids TDZ. */
let mainServer: Bun.Server<WsData> | undefined;
/** Hoisted for exitHandler safety if startup fails mid-module. */
let consoleServer: ReturnType<typeof startConsoleServer> | null = null;

const getMainServer = (): Bun.Server<WsData> => {
  if (!mainServer) throw new Error("Server not yet initialized");
  return mainServer;
};

const mainApp = new Hono()
  // Static assets from the public directory
  .get(
    "/nc433974.png",
    () => new Response(Bun.file("./src/public/nc433974.png")),
  )
  .get(
    "/favicon-32x32.png",
    () => new Response(Bun.file("./src/public/favicon-32x32.png")),
  )
  .get(
    "/vigilant-fiesta-qr.svg",
    () =>
      new Response(Bun.file("./src/public/vigilant-fiesta-qr.svg"), {
        headers: { "Content-Type": "image/svg+xml" },
      }),
  )

  // Root HTTP handlers (broadcast/comment ingestion)
  .post("/", (c) => index.POST(c.req.raw, getMainServer().requestIP(c.req.raw)))
  .put("/", async (c) => {
    const res = await index.PUT(
      c.req.raw,
      getMainServer().requestIP(c.req.raw),
    );
    if (!res.ok) {
      console.error("response is not ok", res);
      return res;
    }
    const comments = await res.json();
    if (!Array.isArray(comments)) {
      console.error("response data was unprocessed", comments);
      return Response.json({}, { status: 500 });
    }
    if (niconamaCommentSourceEnabled) {
      // The watch page is the sole comment source while it is enabled; feeding
      // the PUT payload too would learn / speak / record every comment twice.
      if (!warnedPutCommentIngressDisabled) {
        warnedPutCommentIngressDisabled = true;
        console.warn(
          "[WARN] ignoring PUT / comments because NICONAMA_COMMENT_SOURCE_ENABLED=1; the watch page is the comment source",
        );
      }
    } else {
      agent.postComments(comments);
      broadcastCurrentPayloadLocal("onComment");
    }

    persistTalkModel(modelFile, () => streamer.talkModel.toJSON());

    return Response.json({});
  })

  // WebSocket / SSE endpoints
  .get("/api/ws", (c) => makeStreamHandler("/api/ws")(c.req.raw))
  .get("/console/api/ws", (c) =>
    makeStreamHandler("/console/api/ws")(c.req.raw),
  )
  .get("/index.css", async (c) => {
    const css = await compileTailwindCss("src/index.css");
    return createCssResponse(css, c.req.raw);
  })

  // Delegate all /api/* routes to the existing Hono app
  .route("/", apiApp)

  // Serve the built frontend (HTML + JS/CSS assets)
  .all("*", async (c) => handleCatchAll(c.req.raw));

const server = serve<WsData>({
  port: portNumber,
  async fetch(req: Request, server: Bun.Server<WsData>) {
    const url = new URL(req.url);
    const isWsEndpoint =
      url.pathname === "/api/ws" || url.pathname === "/console/api/ws";
    const accept = req.headers.get("accept") ?? "";
    const forceDisableWs =
      process.env.FORCE_DISABLE_WS_UPGRADE === "1" ||
      process.env.FORCE_DISABLE_WS_UPGRADE === "true";

    if (
      isWsEndpoint &&
      !accept.includes("text/event-stream") &&
      !forceDisableWs
    ) {
      const label = url.pathname;
      try {
        console.log(
          `[TRACE] ${label} handler invoked, accept=`,
          accept,
          "upgrade=",
          req.headers.get("upgrade"),
        );
      } catch {}
      const upgraded = server.upgrade(req, {
        data: { label } satisfies WsData,
      });
      if (upgraded) {
        // undefined signals Bun that the connection was upgraded to WebSocket
        // and no HTTP response should be sent back.
        return undefined;
      }
      try {
        console.warn(`[WARN] WebSocket upgrade failed for ${label}`, {
          upgrade: req.headers.get("upgrade"),
          secWebSocketKey: req.headers.get("sec-websocket-key"),
        });
      } catch {}
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    return mainApp.fetch(req);
  },

  websocket: {
    open(ws) {
      const { label } = ws.data;
      try {
        console.log(`[INFO] WebSocket client connected (${label})`);
      } catch {}
      try {
        wsClients.add(ws);
      } catch {}
      try {
        ws.send(JSON.stringify(getCurrentStreamPayload()));
      } catch {}
    },
    message() {},
    close(ws) {
      try {
        wsClients.delete(ws);
      } catch {}
    },
  },
});
mainServer = server;

console.log(`🚀 Server running at ${server.url}`);

if (process.env.NODE_ENV === "production") {
  void (async () => {
    try {
      await Promise.all([
        compileTailwindCss("src/index.css"),
        compileTailwindCss("console/src/index.css"),
      ]);
      console.log("[INFO] Tailwind CSS cache primed");
    } catch (err) {
      console.warn("[WARN] failed to prime Tailwind CSS cache", err);
    }
  })();
}
try {
  consoleServer = startConsoleServer({
    broadcastingHost: process.env.BROADCASTING_HOST ?? "127.0.0.1",
    broadcastingPort: process.env.BROADCASTING_PORT ?? server.port,
  });
  console.log(`🚀 Console running at ${consoleServer.url}`);
} catch (err) {
  const consoleStartupError =
    err instanceof Error ? (err.stack ?? err.message) : String(err);
  console.error(
    `[ERROR] CONSOLE_STARTUP_FAILED ${JSON.stringify(consoleStartupError)}`,
  );
  process.exit(1);
}

// Start the stream playback after servers are listening so startup is
// responsive for health checks used by tests and CI.
try {
  // Default game: 落ち物パズルゲーム・蘇 (save data file is unused for this title).
  streamer.play("VigilantFiesta");
} catch (err) {
  console.warn(
    "[WARN] streamer.play failed during startup:",
    err instanceof Error ? err.message : String(err),
  );
}

// Use a classic repeating timer (composition/idleSpeechTimer) for idle speech.
startIdleSpeechTimer(streamer, 1_000);

// Agent-led program operation: schedule-driven tick. The agent owns the decisions;
// this timer only gives it a chance to act.
const programOperationTickTimer = setInterval(() => {
  void streamer.tickProgramOperations().catch((err) => {
    console.warn("[WARN] program operation tick failed:", err);
  });
}, 60_000);
(programOperationTickTimer as unknown as { unref?: () => void }).unref?.();
void streamer.tickProgramOperations().catch((err) => {
  console.warn("[WARN] program operation tick failed:", err);
});

// 統計（視聴者数 / コメント数 / ニコニコ広告ポイント / ギフトポイント）を配信ページの
// 描画済み画面から読む。配線は composition/watchPageStatisticsSource.ts にあり、
// `NICONAMA_WATCH_PAGE_DISABLED=1` のときだけ `POST /api/meta` へフォールバックする。
const watchPageStatisticsSource = startWatchPageStatisticsSource({
  onStatistics: (statistics) => {
    watchPageDisplayedStatistics = statistics;
    retainedWatchPageStatistics = retainDefinedStatistics(
      retainedWatchPageStatistics,
      statistics,
    );
    // Persist retained statistics to survive process restarts (e.g., cron every 11 min).
    // Merge into the shared baseline so comment-tracking fields are kept.
    streamBaseline = {
      ...streamBaseline,
      retainedStatistics: retainedWatchPageStatistics,
    };
    persistStreamBaseline();
    broadcastCurrentPayloadLocal("onWatchPageStatistics");
  },
});

// コメントと番組情報は、放送者としてログインした状態の配信ページから読む。
// 統計用ブラウザとは別実体にする（ログイン状態にすると広告の出方が変わり、
// freeze watchdog が測る映像の動きに影響しうるため）。カーソルは `var/` に
// 残し、再起動 / ページ再読み込みで過去コメントを二重処理しない。
// コードの既定は無効だが、本番の systemd unit が
// `NICONAMA_COMMENT_SOURCE_ENABLED=1` を設定するため、デプロイで有効になる。
// 統計と同じ `NICONAMA_WATCH_PAGE_DISABLED=1` でも無効。
const commentCursorPath = resolve(
  process.cwd(),
  "var",
  COMMENT_CURSOR_BASENAME,
);

// 常駐コメントブラウザは表示 :11 で headed のまま動く。サインアウトしたら、
// 人間がそのブラウザの新しいタブで再ログインできるよう noVNC を用意する。
// 読み取り周期ごとに呼ばれるので、起動/停止は分単位で間引く。reserve が
// 終了時に noVNC を止めても、まだサインアウトなら次の試行で戻す。signed-in 中に
// 止め損ねても再試行する。reserve が使っている間は止めない（所有者マーカー）。
// noVNC を止めても表示 :11 と常駐ブラウザは止まらない（両者は常駐側が所有）。
const signInViewer = createSignInViewer({
  start: () => setNoVncRunning(true, runSystemctl),
  stop: () => setNoVncRunning(false, runSystemctl),
  stopIfUnowned: () => stopNoVncUnlessReserveOwned(runSystemctl),
  isOwnedByOther: () => isNoVncReserveOwned(),
});

const niconamaCommentSource = startNiconamaCommentSource({
  loadCursor: () => loadCommentCursor(commentCursorPath),
  saveCursor: (cursor) => saveCommentCursor(commentCursorPath, cursor),
  onSignedOut: () => signInViewer.onSignedOut(),
  onSignedIn: () => signInViewer.onSignedIn(),
  onComments: (comments) => {
    agent.postComments(comments);
    broadcastCurrentPayloadLocal("onComment");
  },
  onProgram: (program) => {
    watchPageProgramInfo = program;
    try {
      streamer.applyProgramInfo(program);
    } catch (err) {
      console.warn(
        "[WARN] failed to apply the program info from the watch page:",
        err instanceof Error ? err.message : String(err),
      );
    }
    broadcastCurrentPayloadLocal("onProgramInfo");
  },
});

// 配信画面の合成出力（XSHM キャプチャを x264 に通したもの）が固まり続ける状態に
// なると、セッション内の監視では検知も回復もできないまま配信画面だけ静止する。
// 上の統計用ブラウザが開いたままの配信ページで映像の動きを機会良く測らせ、
// 複数周期にわたる静止を systemd 経由の再起動で回復する。回復の判断は
// composition/broadcastFreezeWatchdog.ts、判断の本体は
// lib/domain/broadcasting/CompositeFreezePolicy.ts にある。
//
// ラング（obs → xorgAndObs → …）とクールダウンはプロセスの寿命を超えて
// 続く。サーバーは cron に 11 分ごとに殺され start されるので、メモリだけ
// だと毎回 `obs` から始まり、OBS を繰り返し落とすだけになって合成出力が
// 回復しない（issue #889）。そこで var/ に状態を残して引き継ぐ。
const broadcastFreezeStatePath = resolve(
  process.cwd(),
  "var",
  COMPOSITE_FREEZE_STATE_BASENAME,
);
const anomalyAlertStatePath = resolve(
  process.cwd(),
  "var",
  ANOMALY_ALERT_STATE_BASENAME,
);
startBroadcastFreezeWatchdog({
  // 放映中かは配信ページの `<video>` の media clock の前進から導く
  // （`isOnAirFromClock`）。わんコメのセッション（streamState）を根拠にすると、
  // cron の再起動直後やわんコメ切断時に毎周期を放映外とみなし、本物の停止を
  // 放置する（issue #929/#933）。
  measurePictureMotion: () => watchPageStatisticsSource.measurePictureMotion(),
  stateStore: {
    load: () => loadCompositeFreezeState(broadcastFreezeStatePath),
    save: (state) => saveCompositeFreezeState(broadcastFreezeStatePath, state),
  },
  // systemd のある本番以外では dry run にして観測だけ残す（開発 / CI は
  // 統計の読み取り自体を無効化しているので、そもそも観測も測れない）。
  recover: createSystemdRecovery({
    dryRun: process.env.NODE_ENV !== "production",
  }),
  // 曖昧な静止は再起動しない代わりに、設定されていれば webhook で人間に届ける。
  // 未設定でも [HEALTH-ALERT] を journal に残す（既定の notifier）。
  notify: createWebhookNotifier({
    url: process.env.MAKAMUJO_HEALTH_WEBHOOK_URL,
  }),
  anomalyAlertStateStore: {
    load: () => loadAnomalyAlertState(anomalyAlertStatePath),
    save: (state) => saveAnomalyAlertState(anomalyAlertStatePath, state),
  },
});

/**
 * Upper bound on how long shutdown waits for the watch page browser to close.
 * systemd's `TimeoutStopSec` is 30s; a wedged Chromium must still exit well
 * before that so the profile can be removed and the unit restarts promptly.
 */
const WATCH_PAGE_SHUTDOWN_TIMEOUT_MS = 10_000;

let stoppingWatchPageStatistics: Promise<void> | undefined;
let stoppingNiconamaCommentSource: Promise<void> | undefined;

/**
 * Close the watch page statistics browser before the process exits.
 *
 * Playwright creates a `playwright_chromiumdev_profile-*` directory for
 * `chromium.launch()` and only removes it on a graceful `browser.close()`.
 * The server is restarted by cron/systemd with SIGTERM every few minutes, so
 * without this the profiles pile up in the OS temp dir until it fills and the
 * host runs short of memory. Idempotent: the signal and exit paths may both
 * call it.
 */
function stopWatchPageStatistics(): Promise<void> {
  stoppingWatchPageStatistics ??= (async () => {
    try {
      await watchPageStatisticsSource.stop();
    } catch (err) {
      console.warn(
        "[WARN] failed to stop the watch page statistics source:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stoppingWatchPageStatistics;
}

/**
 * Close the signed-in comment browser before the process exits. It owns the
 * persistent profile shared with `bin/x/reserve.ts`; a wedged Chromium would
 * keep the profile locked and prevent the next process from starting its
 * resident browser.
 */
function stopNiconamaCommentSource(): Promise<void> {
  stoppingNiconamaCommentSource ??= (async () => {
    try {
      await niconamaCommentSource.stop();
    } catch (err) {
      console.warn(
        "[WARN] failed to stop the niconama comment source:",
        err instanceof Error ? err.message : String(err),
      );
    }
  })();
  return stoppingNiconamaCommentSource;
}

/** Wait for both watch page browsers to close (or time out). */
async function stopWatchPageBrowsers(): Promise<void> {
  await Promise.all([stopWatchPageStatistics(), stopNiconamaCommentSource()]);
}

/**
 * @see {@link https://stackoverflow.com/questions/14031763/doing-a-cleanup-action-just-before-node-js-exits}
 */
function exitHandler(
  options: { cleanup: true; exit?: never } | { cleanup?: never; exit: true },
  exitCode?: number,
) {
  if ((options.cleanup || options.exit) && !runtimeCleanedUp) {
    runtimeCleanedUp = true;
    console.log("[INFO]", "server stopping...");
    // Use mainServer (let) rather than const `server` to avoid TDZ when serve() fails before assignment.
    try {
      if (mainServer) {
        mainServer.stop(options.exit);
      }
    } catch {
      /* ignore stop failures during crash paths */
    }
    try {
      if (consoleServer) {
        consoleServer.stop(options.exit);
      }
    } catch {
      /* ignore */
    }
    // The TTS engine owns a scratch directory under the OS temp dir; the server
    // never reaches the end of a stream on its own, so this is the only place
    // it gets released. `tts` is in TDZ if startup failed before it was built.
    try {
      tts.close?.();
    } catch {
      /* ignore cleanup failures during crash paths */
    }
    // Start the asynchronous browser close now; `process.exit()` below waits
    // for it. The `exit` event path cannot await, so this is best-effort there.
    void stopWatchPageBrowsers();
  }

  if (typeof exitCode === "number") {
    process.exitCode = exitCode;
  }

  if (options.exit) {
    // Wait for the browsers to close (and Playwright to remove its profile)
    // before exiting. A wedged browser must not hold shutdown forever.
    const forceExit = setTimeout(
      () => process.exit(),
      WATCH_PAGE_SHUTDOWN_TIMEOUT_MS,
    );
    forceExit.unref?.();
    void stopWatchPageBrowsers().finally(() => process.exit());
  }
}

function signalHandler(
  options: { cleanup: true; exit?: never } | { cleanup?: never; exit: true },
  _: string,
  exitCode?: number,
) {
  exitHandler(options, exitCode);
}
