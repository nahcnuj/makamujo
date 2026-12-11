import { afterAll, beforeAll, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  allocateFreePort,
  killProcessTree,
  makamujoIpcPath,
  resolveBunExecutable,
  type SpawnedServer,
  waitForPortRelease,
} from "../helpers/integrationServer";

/**
 * 番組配信ページの**描画された統計行**から公開ペイロードへ反映する経路の統合テスト。
 *
 * 配信ページの代わりにローカル HTTP サーバを立て、統計行の表示を再現したページを返す。
 * ページは実際のニコニコ配信ページと同じく、JS が定期取得して値を描き換える
 * （初期表示の `-` から数字に変わる様子も再現する）。実サーバの
 * `/api/meta` まで届くことを確認する。
 *
 * Chromium が起動できない環境ではブラウザ依存の検証ができないため skip する。
 *
 * CI の `test` ジョブは `timeout-minutes: 3` のため、Chromium 導入と
 * サーバー起動に時間を取られた後でも収まるよう、準備は 1 回だけ
 * `beforeAll` で有界待ちし、各テストは準備済み状態を前提に短く断言する。
 */

const SERVER_STARTUP_TIMEOUT_MS = 20_000;
const READ_INTERVAL_MS = 1_000;
/** ブラウザが最初の値を公開するまでの上限。超過したら准备的失敗として即エラーにする。 */
const FIRST_SAMPLE_TIMEOUT_MS = 45_000;
/** 準備後の各テストは状態だけ見るので短くてよい。 */
const TEST_TIMEOUT_MS = 30_000;

const METRIC_CLASS_NAMES = [
  "watch-count-item",
  "comment-count-item",
  "nicoad-count-item",
  "gift-count-item",
] as const;
type MetricKey = (typeof METRIC_CLASS_NAMES)[number];

let statistics: Record<MetricKey, string> = {
  "watch-count-item": "111",
  "comment-count-item": "222",
  "nicoad-count-item": "333",
  "gift-count-item": "444",
};

const countItem = (className: MetricKey, title: string, value: string) => `
  <li class="___${className}___x ga-ns-${className} ___item___y" title="${title}">
    <button class="___count___z count" data-blank="${
      value === "-" ? "true" : "false"
    }" type="button">
      <span class="___symbol-mark___s symbol-mark"></span>
      <span class="___inner-content___i inner-content">${value}</span>
    </button>
  </li>`;

/** 実際のページと同じ「JS が取得して描画し直す」挙動を再現する。 */
const watchPageHtml = (): string => `<!DOCTYPE html><html><body>
<ul class="___program-statistics-list___q">
  ${countItem("watch-count-item", "視聴者数", statistics["watch-count-item"])}
  ${countItem("comment-count-item", "コメント数", statistics["comment-count-item"])}
  ${countItem("nicoad-count-item", "ニコニコ広告ポイント", statistics["nicoad-count-item"])}
  ${countItem("gift-count-item", "ギフトポイント", statistics["gift-count-item"])}
</ul>
<script>
  const classNames = ${JSON.stringify(METRIC_CLASS_NAMES)};
  const apply = (values) => {
    for (const className of classNames) {
      const item = document.querySelector('[class*="' + className + '"]');
      if (!item) continue;
      const inner = item.querySelector("[class*='inner-content']");
      const button = item.querySelector("button");
      if (inner) inner.textContent = values[className];
      if (button) button.setAttribute("data-blank", values[className] === "-" ? "true" : "false");
    }
  };
  const refresh = async () => {
    const response = await fetch("/stats");
    apply(await response.json());
  };
  setInterval(refresh, 100);
  refresh();
</script>
</body></html>`;

let watchPageServer: ReturnType<typeof createServer> | undefined;
let server: SpawnedServer | null = null;
let broadcastingBaseUrl = "";
let mainServerPort = 0;
/** 準備失敗時に原因を CI ログへ出すためのサーバー出力 Keepsake。 */
let serverOutput = "";
/** サーバーの起動完了を示すログが出たか。 */
let startupMarkerSeen = false;

// biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
const fetchMeta = async (): Promise<any> =>
  (await fetch(`${broadcastingBaseUrl}/api/meta`)).json();

const waitForMeta = async (
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  predicate: (meta: any) => boolean,
  timeoutMs: number,
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
): Promise<any> => {
  const deadline = Date.now() + timeoutMs;
  // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
  let latest: any;
  while (Date.now() < deadline) {
    latest = await fetchMeta();
    if (predicate(latest)) {
      return latest;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `timed out waiting for /api/meta; last payload: ${JSON.stringify(latest)}`,
  );
};

/** ページから読んだ統計が公開されている状態か。 */
// biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
const hasPageStatistics = (meta: any): boolean =>
  meta?.niconama?.meta?.total?.listeners === 111;

/** Chromium がこの環境で起動できるか（skip 判定）。 */
const chromiumAvailable = await (async (): Promise<boolean> => {
  try {
    const { chromium } = await import("playwright-extra");
    const browser = await chromium.launch({
      headless: true,
      timeout: 15_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    });
    await browser.close();
    return true;
  } catch (error) {
    console.warn(
      "[TEST DIAG] chromium unavailable; watch page integration tests will be skipped:",
      error instanceof Error ? error.message.split("\n")[0] : String(error),
    );
    return false;
  }
})();

beforeAll(async () => {
  // Chromium が使えない環境では検証しないので、サーバーも起こさない。
  if (!chromiumAvailable) {
    return;
  }

  // `existsSync` で存在確認してから書き込むのは TOCTOU（CodeQL js/file-system-race）になる。
  // `appendFileSync` は無いときに作り、既にあるとき内容を消さないので 1 発で足りる。
  try {
    mkdirSync("./var", { recursive: true });
  } catch {
    /* ignore */
  }
  try {
    appendFileSync("./var/cookieclicker.txt", "");
  } catch {
    /* ignore */
  }
  try {
    rmSync("./var/stream-baseline.json", { force: true });
  } catch {
    /* ignore */
  }

  watchPageServer = createServer((req, res) => {
    if (req.url?.startsWith("/stats")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(statistics));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(watchPageHtml());
  });
  await new Promise<void>((resolve) => {
    watchPageServer?.listen(0, "127.0.0.1", resolve);
  });
  const address = watchPageServer.address() as AddressInfo;

  mainServerPort = await allocateFreePort();
  broadcastingBaseUrl = `http://127.0.0.1:${mainServerPort}`;

  server = spawn(
    resolveBunExecutable(),
    ["index.ts", "--port", String(mainServerPort)],
    {
      env: {
        ...process.env,
        NODE_ENV: "production",
        CONSOLE_LOOPBACK_ONLY: "1",
        NICONAMA_WATCH_PAGE_DISABLED: "0",
        NICONAMA_WATCH_PAGE_URL: `http://127.0.0.1:${address.port}/watch/user/1`,
        NICONAMA_WATCH_PAGE_READ_INTERVAL_MS: String(READ_INTERVAL_MS),
        // このテストは統計のページ読み取りを検証するだけなので、
        // コメント取得（別実体ブラウザ）も無効化する。
        NICONAMA_COMMENT_SOURCE_DISABLED: "1",
        MAKAMUJO_IPC_PATH: makamujoIpcPath(`watch-page-${mainServerPort}`),
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  ) as unknown as SpawnedServer;

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(`Server startup timed out. Output:\n${serverOutput}`));
    }, SERVER_STARTUP_TIMEOUT_MS);

    function checkReady() {
      if (startupMarkerSeen) {
        clearTimeout(timeout);
        resolve();
      }
    }

    // stdout / stderr はテストが終わるまで読み続ける。起動待ちが終わったのを
    // 理由にリスナーを外すと、それ以降のログ（統計 source の起動ログなど）が
    // 誰も読まずに落ちてしまい、原因を追えなくなる。
    function onData(chunk: Buffer | string) {
      const text = String(chunk);
      serverOutput = (serverOutput + text).slice(-8000);
      if (
        !startupMarkerSeen &&
        (text.includes("Server running") || text.includes("🚀 Server"))
      ) {
        startupMarkerSeen = true;
      }
      checkReady();
    }

    function onExit(code: number | null) {
      clearTimeout(timeout);
      try {
        server?.off("exit", onExit);
      } catch {
        /* ignore */
      }
      reject(
        new Error(
          `Server exited early with code ${code}. Output:\n${serverOutput}`,
        ),
      );
    }

    try {
      server?.stdout?.on("data", onData);
      server?.stderr?.on("data", onData);
      server?.on("exit", onExit);
    } catch (error) {
      reject(error);
    }
  });

  // ページから取らない項目（タイトル / URL / 放送状態）はわんcommeの
  // POST /api/meta が供給する。先に 1 度だけ入れておく。
  await fetch(`${broadcastingBaseUrl}/api/meta`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "niconama",
      data: {
        isLive: true,
        title: "わんコメ側の配信",
        startTime: 1,
        total: 999,
        points: { gift: 9, ad: 9 },
        url: "https://onecomme.example/lv999",
      },
    }),
  });
});

/**
 * 最初の値が公開されるまでの待ちは hook ではなくテスト側で行う。
 * Bun の 5 秒既定は `beforeAll` にも効くので、hook 内で待たせると
 * 「(unnamed) timed out after 5000ms」になるだけ。
 * 同じ Promise を共有するので、待ちは最初の 1 テストだけ負担し、
 * 失敗時は残りが即座に同じ原因で落ちる。
 */
let firstSample: Promise<void> | undefined;
const ensureFirstSample = (): Promise<void> => {
  firstSample ??= waitForMeta(hasPageStatistics, FIRST_SAMPLE_TIMEOUT_MS).then(
    () => undefined,
    (error: unknown) => {
      console.error(
        "[TEST DIAG] the watch page statistics source never published the statistics.",
      );
      console.error(`[TEST DIAG] server output tail:\n${serverOutput}`);
      throw error;
    },
  );
  return firstSample;
};

afterAll(async () => {
  killProcessTree(server);
  server = null;
  // Chromium が keep-alive 接続を掴んだままなので、close() を待たせない。
  watchPageServer?.closeAllConnections?.();
  watchPageServer?.close();
  watchPageServer = undefined;
  await waitForPortRelease();
}, 30_000);

test.skipIf(!chromiumAvailable)(
  "publishes the numbers rendered on the watch page statistics row",
  async () => {
    await ensureFirstSample();
    const meta = await waitForMeta(hasPageStatistics, TEST_TIMEOUT_MS);

    expect(meta.niconama.meta.total).toEqual({
      listeners: 111,
      gift: 444,
      ad: 333,
    });
    expect(meta.commentCount).toBe(222);
  },
  // 他のテストは 30 秒予算。ここは最初の値の待ち（最大 45 秒）を含める。
  FIRST_SAMPLE_TIMEOUT_MS + 20_000,
);

test.skipIf(!chromiumAvailable)(
  "wancole POST /api/meta no longer overrides the watch page numbers",
  async () => {
    await ensureFirstSample();
    await fetch(`${broadcastingBaseUrl}/api/meta`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "niconama",
        data: {
          isLive: true,
          title: "更新されたわんコメ側の配信",
          startTime: 2,
          total: 888,
          points: { gift: 7, ad: 7 },
          url: "https://onecomme.example/lv888",
        },
      }),
    });

    const meta = await waitForMeta(
      (m) => m?.niconama?.meta?.title === "更新されたわんコメ側の配信",
      TEST_TIMEOUT_MS,
    );

    // ページから取らない項目だけ POST /api/meta が供給し、統計はページが勝つ。
    expect(meta.niconama.meta.url).toBe("https://onecomme.example/lv888");
    expect(meta.niconama.meta.total).toEqual({
      listeners: 111,
      gift: 444,
      ad: 333,
    });
    expect(meta.commentCount).toBe(222);
  },
  TEST_TIMEOUT_MS,
);

test.skipIf(!chromiumAvailable)(
  "keeps replyTargetComment from POST /api/meta",
  async () => {
    await ensureFirstSample();
    await fetch(`${broadcastingBaseUrl}/api/meta`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        replyTargetComment: { text: "返信対象のコメント", pickedTopic: "返信" },
      }),
    });

    const meta = await waitForMeta(
      (m) =>
        m?.replyTargetComment?.text === "返信対象のコメント" &&
        m?.niconama?.meta?.total?.listeners === 111,
      TEST_TIMEOUT_MS,
    );

    expect(meta.replyTargetComment).toEqual({
      text: "返信対象のコメント",
      pickedTopic: "返信",
    });
    expect(meta.niconama.meta.total.listeners).toBe(111);
  },
  TEST_TIMEOUT_MS,
);

test.skipIf(!chromiumAvailable)(
  "keeps PUT metrics when the page shows a placeholder",
  async () => {
    await ensureFirstSample();
    await fetch(`${broadcastingBaseUrl}/api/meta`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        type: "niconama",
        data: {
          isLive: true,
          title: "プレースホルダでも残す配信",
          startTime: 3,
          total: 5,
          points: { gift: 7, ad: 7 },
          url: "https://onecomme.example/lv7",
        },
      }),
    });
    statistics = {
      ...statistics,
      "nicoad-count-item": "-",
      "gift-count-item": "-",
    };

    const meta = await waitForMeta(
      (m) =>
        m?.niconama?.meta?.total?.listeners === 111 &&
        m?.niconama?.meta?.total?.gift === 7 &&
        m?.niconama?.meta?.total?.ad === 7,
      TEST_TIMEOUT_MS,
    );

    expect(meta.niconama.meta.total.gift).toBe(7);
    expect(meta.niconama.meta.total.ad).toBe(7);
    expect(meta.niconama.meta.total.listeners).toBe(111);
  },
  TEST_TIMEOUT_MS,
);
