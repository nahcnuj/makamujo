import { describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { removeTemporaryDirectory } from "../temporaryDirectory";
import {
  applyGameScreenZoom,
  type BroadcastLayoutOptions,
  buildBroadcastLayoutCss,
  buildGameBrowserLaunchArgs,
  chromiumProfileOwnerPid,
  cleanupChromiumLockFiles,
  createClickByElementId,
  createPopupPageHandler,
  createRedirectToHomeHandler,
  DEFAULT_EVALUATE_TIMEOUT_MS,
  EvaluateTimeoutError,
  GAME_SCREEN_AREA_WIDTH,
  GAME_SCREEN_ZOOM_FACTOR,
  isChromiumProfileInUse,
  isProcessAlive,
  isVigilantFiestaGameUrl,
  readDevToolsActivePort,
  resolveEvaluateTimeoutMs,
  withTimeout,
} from "./chromium";

const HOME_URL = "https://www.nahcnuj.work/vigilant-fiesta/";

describe("cleanupChromiumLockFiles", () => {
  it("removes SingletonLock and SingletonSocket when present", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-lock-"));
    try {
      writeFileSync(join(dir, "SingletonLock"), "x");
      writeFileSync(join(dir, "SingletonSocket"), "y");
      writeFileSync(join(dir, "keep-me"), "z");
      cleanupChromiumLockFiles(dir);
      expect(existsSync(join(dir, "SingletonLock"))).toBe(false);
      expect(existsSync(join(dir, "SingletonSocket"))).toBe(false);
      expect(existsSync(join(dir, "keep-me"))).toBe(true);
    } finally {
      removeTemporaryDirectory(dir);
    }
  });

  it("is a no-op when the directory does not exist", () => {
    expect(() =>
      cleanupChromiumLockFiles(join(tmpdir(), "missing-chromium-profile")),
    ).not.toThrow();
  });

  it("keeps a lock owned by a live process", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-lock-live-"));
    try {
      writeFileSync(join(dir, "SingletonLock"), `${hostname()}-${process.pid}`);
      cleanupChromiumLockFiles(dir);
      expect(existsSync(join(dir, "SingletonLock"))).toBe(true);
    } finally {
      removeTemporaryDirectory(dir);
    }
  });

  it("removes a lock whose owner is gone", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-lock-stale-"));
    try {
      // A PID that cannot be alive on Linux (above pid_max).
      writeFileSync(join(dir, "SingletonLock"), `${hostname()}-2147483647`);
      cleanupChromiumLockFiles(dir);
      expect(existsSync(join(dir, "SingletonLock"))).toBe(false);
    } finally {
      removeTemporaryDirectory(dir);
    }
  });
});

describe("chromium profile ownership", () => {
  it("recognises live and dead pids", () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(2147483647)).toBe(false);
  });

  it("reads the live owner from the SingletonLock", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-owner-"));
    try {
      writeFileSync(join(dir, "SingletonLock"), `${hostname()}-${process.pid}`);
      expect(chromiumProfileOwnerPid(dir)).toBe(process.pid);
      expect(isChromiumProfileInUse(dir)).toBe(true);
    } finally {
      removeTemporaryDirectory(dir);
    }
  });

  it("ignores a lock owned by a dead process", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-dead-owner-"));
    try {
      writeFileSync(join(dir, "SingletonLock"), `${hostname()}-2147483647`);
      expect(chromiumProfileOwnerPid(dir)).toBeUndefined();
      expect(isChromiumProfileInUse(dir)).toBe(false);
    } finally {
      removeTemporaryDirectory(dir);
    }
  });
});

describe("readDevToolsActivePort", () => {
  it("reads the port and browser websocket path Chromium writes", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-cdp-"));
    try {
      writeFileSync(
        join(dir, "DevToolsActivePort"),
        "41234\n/devtools/browser/abc-123\n",
      );
      expect(readDevToolsActivePort(dir)).toEqual({
        port: 41_234,
        browserWSPath: "/devtools/browser/abc-123",
      });
    } finally {
      removeTemporaryDirectory(dir);
    }
  });

  it("rejects a missing or malformed endpoint", () => {
    const dir = mkdtempSync(join(tmpdir(), "chromium-cdp-invalid-"));
    try {
      expect(readDevToolsActivePort(dir)).toBeUndefined();

      writeFileSync(join(dir, "DevToolsActivePort"), "not-a-port\n");
      expect(readDevToolsActivePort(dir)).toBeUndefined();

      writeFileSync(
        join(dir, "DevToolsActivePort"),
        "70000\n/devtools/browser/abc\n",
      );
      expect(readDevToolsActivePort(dir)).toBeUndefined();

      writeFileSync(join(dir, "DevToolsActivePort"), "41234\n/not-devtools\n");
      expect(readDevToolsActivePort(dir)).toBeUndefined();
    } finally {
      removeTemporaryDirectory(dir);
    }
  });
});

describe("createPopupPageHandler", () => {
  const makePageLike = (url: string) => {
    let closed = false;
    return {
      url: () => url,
      close: async () => {
        closed = true;
      },
      get closed() {
        return closed;
      },
    };
  };

  it("should close a new tab that is not the main page", async () => {
    const mainPage = makePageLike(HOME_URL);
    const popupPage = makePageLike("https://example.com/ad");
    const handler = createPopupPageHandler(mainPage);

    await handler(popupPage);

    expect(popupPage.closed).toBeTrue();
  });

  it("should not close the main page itself", async () => {
    const mainPage = makePageLike(HOME_URL);
    const handler = createPopupPageHandler(mainPage);

    await handler(mainPage);

    expect(mainPage.closed).toBeFalse();
  });
});

describe("createRedirectToHomeHandler", () => {
  const makeFrameLike = (url: string) => ({ url: () => url });

  it("should redirect when the main frame navigates away from home", async () => {
    const mainFrame = makeFrameLike("https://example.com/ad");
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(mainFrame);

    await Promise.resolve(); // flush microtasks
    expect(redirectedUrls).toEqual([HOME_URL]);
  });

  it("should not redirect when already at the home URL", () => {
    const mainFrame = makeFrameLike(HOME_URL);
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(mainFrame);

    expect(redirectedUrls).toBeEmpty();
  });

  it("should not redirect when already at a sub-path of the home URL", () => {
    const mainFrame = makeFrameLike(`${HOME_URL}?some=param`);
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(mainFrame);

    expect(redirectedUrls).toBeEmpty();
  });

  it("should not redirect for about:blank", () => {
    const mainFrame = makeFrameLike("about:blank");
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(mainFrame);

    expect(redirectedUrls).toBeEmpty();
  });

  it("should not redirect when a sub-frame navigates away", () => {
    const mainFrame = makeFrameLike(HOME_URL);
    const subFrame = makeFrameLike("https://example.com/ad");
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(subFrame);

    expect(redirectedUrls).toBeEmpty();
  });

  it("should not trigger a second redirect while one is already in progress", async () => {
    let resolveFirst!: () => void;
    const firstRedirectDone = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });

    const mainFrame = makeFrameLike("https://example.com/ad");
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
        await firstRedirectDone;
      },
    );

    handler(mainFrame); // first call starts the redirect
    handler(mainFrame); // second call should be ignored

    resolveFirst();
    await Promise.resolve();

    expect(redirectedUrls).toHaveLength(1);
  });

  it("should allow a redirect again after a failed redirect", async () => {
    const mainFrame = makeFrameLike("https://example.com/");
    let callCount = 0;
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async () => {
        callCount++;
        throw new Error("navigation failed");
      },
    );

    handler(mainFrame);
    await Promise.resolve(); // start first redirect
    await Promise.resolve(); // allow catch handler to reset the flag

    handler(mainFrame); // should be allowed since the first one failed
    await Promise.resolve();

    expect(callCount).toBe(2);
  });

  it("should reset the redirecting flag when the main frame reaches home", () => {
    const mainFrame = makeFrameLike("https://example.com/ad");
    const redirectedUrls: string[] = [];
    const handler = createRedirectToHomeHandler(
      mainFrame,
      HOME_URL,
      async (url) => {
        redirectedUrls.push(url);
      },
    );

    handler(mainFrame); // triggers redirect, sets isRedirecting = true

    // Simulate the main frame arriving at the home URL
    const _arrivedFrame = makeFrameLike(HOME_URL);
    // We need the handler to compare frame identity to mainFrame, so use mainFrame with a different url() impl
    const arrivedMainFrame = Object.assign(mainFrame, { url: () => HOME_URL });
    handler(arrivedMainFrame); // should reset isRedirecting = false

    // Now another navigation away should trigger a redirect again
    Object.assign(arrivedMainFrame, { url: () => "https://example.com/ad2" });
    handler(arrivedMainFrame);

    expect(redirectedUrls.length).toBeGreaterThanOrEqual(2);
  });
});

describe("createClickByElementId", () => {
  const makeLocatorLike = (onClick: (opts?: { timeout?: number }) => void) => {
    const locator = {
      first: () => locator,
      click: async (opts?: { timeout?: number }) => {
        onClick(opts);
      },
    };
    return locator;
  };

  it("should click the element matching the given ID", async () => {
    let clickedSelector = "";
    let clicked = false;
    let receivedTimeout: number | undefined;
    const page = {
      locator: (selector: string) => {
        clickedSelector = selector;
        return makeLocatorLike((opts) => {
          clicked = true;
          receivedTimeout = opts?.timeout;
        });
      },
    };

    await createClickByElementId(page)("bigCookie");

    expect(clickedSelector).toBe("#bigCookie");
    expect(clicked).toBeTrue();
    expect(receivedTimeout).toBe(10_000);
  });

  it("should use first() so that duplicate IDs do not cause a strict mode error", async () => {
    let firstCalled = false;
    const page = {
      locator: (_selector: string) => ({
        first: () => {
          firstCalled = true;
          return makeLocatorLike(() => {});
        },
        click: async (_opts?: { timeout?: number }) => {},
      }),
    };

    await createClickByElementId(page)("promptOption0");

    expect(firstCalled).toBeTrue();
  });
});

describe("withTimeout", () => {
  it("resolves with the underlying value when it settles in time", async () => {
    await expect(withTimeout(Promise.resolve("done"), 1_000)).resolves.toBe(
      "done",
    );
  });

  it("propagates the underlying rejection", async () => {
    await expect(
      withTimeout(Promise.reject(new Error("boom")), 1_000),
    ).rejects.toThrow("boom");
  });

  it("rejects with EvaluateTimeoutError when the promise never settles", async () => {
    await expect(
      withTimeout(new Promise<void>(() => {}), 10),
    ).rejects.toBeInstanceOf(EvaluateTimeoutError);
  });

  it("does not bound the promise when the timeout is non-positive", async () => {
    await expect(withTimeout(Promise.resolve("ok"), 0)).resolves.toBe("ok");
  });
});

describe("resolveEvaluateTimeoutMs", () => {
  it("falls back to the default when unset or blank", () => {
    expect(resolveEvaluateTimeoutMs({})).toBe(DEFAULT_EVALUATE_TIMEOUT_MS);
    expect(
      resolveEvaluateTimeoutMs({ BROWSER_EVALUATE_TIMEOUT_MS: "  " }),
    ).toBe(DEFAULT_EVALUATE_TIMEOUT_MS);
  });

  it("uses a positive override", () => {
    expect(
      resolveEvaluateTimeoutMs({ BROWSER_EVALUATE_TIMEOUT_MS: "2500" }),
    ).toBe(2_500);
  });

  it("ignores non-positive or non-numeric overrides", () => {
    expect(
      resolveEvaluateTimeoutMs({ BROWSER_EVALUATE_TIMEOUT_MS: "-1" }),
    ).toBe(DEFAULT_EVALUATE_TIMEOUT_MS);
    expect(
      resolveEvaluateTimeoutMs({ BROWSER_EVALUATE_TIMEOUT_MS: "abc" }),
    ).toBe(DEFAULT_EVALUATE_TIMEOUT_MS);
  });
});

describe("buildBroadcastLayoutCss", () => {
  it("scales the game's unified #game-content with the broadcast zoom", () => {
    const css = buildBroadcastLayoutCss(GAME_SCREEN_ZOOM_FACTOR);
    expect(css).toContain(`html{zoom:${GAME_SCREEN_ZOOM_FACTOR}!important}`);
    expect(css).toContain(
      `width:${GAME_SCREEN_AREA_WIDTH / GAME_SCREEN_ZOOM_FACTOR}px!important`,
    );
    // The game's #160 update scales title, HUD and board together via an
    // inline transform on #game-content; neutralize it so makamujo's zoom is
    // the single scaling factor for all of them.
    expect(css).toContain("#game-content{transform:none!important");
  });

  it("falls back to zoom 1 for non-finite or non-positive values", () => {
    expect(buildBroadcastLayoutCss(Number.NaN)).toContain(
      "html{zoom:1!important}",
    );
    expect(buildBroadcastLayoutCss(-2)).toContain("html{zoom:1!important}");
  });
});

describe("applyGameScreenZoom", () => {
  it("applies the Agent-provided magnification to the page", async () => {
    let received: BroadcastLayoutOptions | undefined;
    const page = {
      evaluate: async (
        _fn: (options: BroadcastLayoutOptions) => void,
        options: BroadcastLayoutOptions,
      ) => {
        received = options;
      },
    };
    await applyGameScreenZoom(page, 1.5);
    expect(received?.zoom).toBe(1.5);
  });

  it("skips page.evaluate for an invalid magnification", async () => {
    let called = false;
    const page = {
      evaluate: async () => {
        called = true;
      },
    };
    await applyGameScreenZoom(page, Number.NaN);
    expect(called).toBeFalse();
  });
});

describe("isVigilantFiestaGameUrl", () => {
  it("accepts the vigilant-fiesta home URL", () => {
    expect(isVigilantFiestaGameUrl(HOME_URL)).toBeTrue();
  });

  it("rejects the Cookie Clicker URL", () => {
    expect(
      isVigilantFiestaGameUrl("https://orteil.dashnet.org/cookieclicker/"),
    ).toBeFalse();
  });
});

describe("applyGameScreenZoom default", () => {
  it("applies the default magnification when none is given", async () => {
    let received: BroadcastLayoutOptions | undefined;
    const page = {
      evaluate: async (
        _fn: (options: BroadcastLayoutOptions) => void,
        options: BroadcastLayoutOptions,
      ) => {
        received = options;
      },
    };
    await applyGameScreenZoom(page);
    expect(received?.zoom).toBe(1);
  });
});

describe("buildGameBrowserLaunchArgs", () => {
  it("disables the software GPU process that competes with OBS on the GPU-less VPS", () => {
    // 2027-01-02 (#1953): the game browser was the only Chromium without
    // --disable-gpu, so its llvmpipe GPU process added load on top of OBS's
    // software rendering and starved the picture source.
    const args = buildGameBrowserLaunchArgs(
      { width: 1280, height: 720 },
      HOME_URL,
    );
    expect(args).toContain("--disable-gpu");
    expect(args).toContain("--window-size=1280,720");
    expect(args).toContain("--disable-background-timer-throttling");
    expect(args).toContain("--disable-backgrounding-occluded-windows");
    expect(args).toContain("--disable-renderer-backgrounding");
    expect(args).toContain(`--app=${HOME_URL}`);
  });
});
