import { afterAll, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { GAME_SCREEN_ZOOM_FACTOR } from "../../lib/Agent/games/work.nahcnuj.www/vigilant-fiesta/server";
import {
  applyGameScreenZoom,
  create,
  GAME_SCREEN_AREA_HEIGHT,
  GAME_SCREEN_AREA_WIDTH,
} from "../../lib/Browser/chromium";
import {
  readVigilantFiestaLayoutMockHtml,
  startVigilantFiestaLayoutMockServer,
} from "../fixtures/vigilant-fiesta-layout-mock";
import { startVigilantFiestaProgramMockServer } from "../fixtures/vigilant-fiesta-program-mock";

const GAME_SCREEN_ZOOM = GAME_SCREEN_ZOOM_FACTOR;
const GAME_CENTER = GAME_SCREEN_AREA_WIDTH / 2;
// The play-start frame is the one that contains game content: the generic
// RTMPS capture intentionally stays on the title screen.
const VRT_BASELINE_PATH = resolve(
  import.meta.dir,
  "../vrt-rtmps/baseline/vigilant-fiesta-start.png",
);
const VRT_BASELINE_DATA_URL = `data:image/png;base64,${readFileSync(VRT_BASELINE_PATH).toString("base64")}`;

// Local mock of the vigilant-fiesta #160 layout. Using it instead of the live
// program page keeps geometry assertions deterministic across game updates.
const GAME_PAGE = readVigilantFiestaLayoutMockHtml();

type Rect = {
  left: number;
  right: number;
  top: number;
  bottom: number;
  center: number;
  display: string;
};

type Geometry = {
  hud: Rect;
  overlay: Rect;
  nextPanel: Rect;
  game: Rect;
  canvas: Rect;
  ad: Rect;
};

type PixelKind = "hud" | "board";
type PixelCenters = {
  hud: number;
  board: number;
  hudBounds: number;
  boardBounds: number;
};

let browser: import("playwright").Browser | undefined;

try {
  const { chromium } = await import("playwright");
  const executablePath = process.env.CHROMIUM_EXECUTABLE_PATH?.trim();
  browser = await Promise.race([
    chromium.launch({
      headless: true,
      executablePath: executablePath || undefined,
      args: ["--no-sandbox", "--disable-dev-shm-usage"],
    }),
    delay(15_000).then(() => {
      throw new Error("chromium.launch timed out after 15s");
    }),
  ]);
} catch (error) {
  console.warn(
    "[WARN] skip broadcast layout:",
    error instanceof Error ? error.message : String(error),
  );
  browser = undefined;
}

const itWithChromium = browser ? it : it.skip;

afterAll(async () => {
  await browser?.close().catch(() => {});
});

const measurePixelCenters = async (
  context: import("playwright").BrowserContext,
  png: Uint8Array,
): Promise<PixelCenters> => {
  const page = await context.newPage();
  try {
    await page.goto(
      `data:image/png;base64,${Buffer.from(png).toString("base64")}`,
    );
    return await page.evaluate((areaWidth: number) => {
      const image = document.querySelector("img");
      if (!(image instanceof HTMLImageElement)) {
        throw new Error("missing screenshot image");
      }
      const canvas = document.createElement("canvas");
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const context2d = canvas.getContext("2d");
      if (!context2d) throw new Error("missing 2d context");
      context2d.drawImage(image, 0, 0);
      const pixels = context2d.getImageData(
        0,
        0,
        canvas.width,
        canvas.height,
      ).data;
      const measure = (kind: PixelKind) => {
        let total = 0;
        let weighted = 0;
        let left = areaWidth;
        let right = -1;
        for (let y = 0; y < canvas.height; y++) {
          for (let x = 0; x < areaWidth; x++) {
            const offset = (y * canvas.width + x) * 4;
            const red = pixels[offset] ?? 0;
            const green = pixels[offset + 1] ?? 0;
            const blue = pixels[offset + 2] ?? 0;
            const matches =
              kind === "hud"
                ? red > 200 && green < 80 && blue < 80
                : blue > 200 && red < 80 && green < 80;
            if (!matches) continue;
            total += 1;
            weighted += x + 0.5;
            left = Math.min(left, x);
            right = Math.max(right, x);
          }
        }
        if (total === 0) throw new Error(`missing ${kind} pixels`);
        return { center: weighted / total, bounds: (left + right + 1) / 2 };
      };
      const hud = measure("hud");
      const board = measure("board");
      return {
        hud: hud.center,
        board: board.center,
        hudBounds: hud.bounds,
        boardBounds: board.bounds,
      };
    }, GAME_SCREEN_AREA_WIDTH);
  } finally {
    await page.close();
  }
};

itWithChromium(
  "keeps the HUD visible above a board centered at production zoom",
  async () => {
    const activeBrowser = browser;
    if (!activeBrowser) return;

    const context = await activeBrowser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    try {
      const page = await context.newPage();
      await page.setContent(GAME_PAGE, { waitUntil: "load" });
      await applyGameScreenZoom(
        { evaluate: (fn, options) => page.evaluate(fn, options) },
        GAME_SCREEN_ZOOM,
      );

      const title = await page.evaluate((): Rect => {
        const element = document.querySelector("#site-header");
        if (!element) throw new Error("missing #site-header");
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          center: (rect.left + rect.right) / 2,
          display: getComputedStyle(element).display,
        };
      });
      expect(title.display).not.toBe("none");
      expect(title.center).toBeCloseTo(GAME_CENTER, 1);

      await page.click("#btn-start");
      await applyGameScreenZoom(
        { evaluate: (fn, options) => page.evaluate(fn, options) },
        GAME_SCREEN_ZOOM,
      );
      await page.evaluate(
        () =>
          new Promise<void>((resolve) => {
            requestAnimationFrame(() => resolve());
          }),
      );

      const geometry = await page.evaluate((): Geometry => {
        const rectOf = (selector: string): Rect => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`missing ${selector}`);
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            center: (rect.left + rect.right) / 2,
            display: getComputedStyle(element).display,
          };
        };
        return {
          hud: rectOf("#hud-left"),
          overlay: rectOf("#overlay"),
          nextPanel: rectOf("#next-panel"),
          game: rectOf("#game-container"),
          canvas: rectOf("#game-board"),
          ad: rectOf("#ad-side-left"),
        };
      });

      expect(geometry.hud.display).not.toBe("none");
      expect(geometry.overlay.display).not.toBe("none");
      expect(geometry.nextPanel.display).not.toBe("none");
      expect(geometry.canvas.display).not.toBe("none");
      expect(geometry.ad.display).toBe("none");
      expect(geometry.hud.bottom).toBeLessThan(geometry.game.top);
      expect(geometry.overlay.bottom).toBeLessThan(geometry.game.top);
      expect(geometry.nextPanel.bottom).toBeLessThan(geometry.game.top);
      for (const rect of [geometry.hud, geometry.game, geometry.canvas]) {
        expect(rect.center).toBeCloseTo(GAME_CENTER, 1);
        expect(rect.right).toBeLessThanOrEqual(GAME_SCREEN_AREA_WIDTH);
        expect(rect.bottom).toBeLessThanOrEqual(GAME_SCREEN_AREA_HEIGHT);
      }
      for (const rect of [geometry.overlay, geometry.nextPanel]) {
        expect(rect.left).toBeGreaterThanOrEqual(0);
        expect(rect.right).toBeLessThanOrEqual(GAME_SCREEN_AREA_WIDTH);
      }
      expect(geometry.nextPanel.left).toBeGreaterThan(geometry.overlay.right);

      const centers = await measurePixelCenters(
        context,
        await page.screenshot(),
      );
      expect(Math.abs(centers.hud - GAME_CENTER)).toBeLessThan(5);
      expect(Math.abs(centers.board - GAME_CENTER)).toBeLessThan(5);
      expect(Math.abs(centers.hudBounds - GAME_CENTER)).toBeLessThan(5);
      expect(Math.abs(centers.boardBounds - GAME_CENTER)).toBeLessThan(5);
    } finally {
      await context.close();
    }
  },
);

itWithChromium(
  "keeps the committed VRT frame's game content centered in the game screen area",
  async () => {
    const activeBrowser = browser;
    if (!activeBrowser) return;

    const context = await activeBrowser.newContext({
      viewport: { width: 1280, height: 720 },
    });
    try {
      const page = await context.newPage();
      await page.goto(VRT_BASELINE_DATA_URL);
      const bounds = await page.evaluate(
        ({
          areaWidth,
          areaHeight,
        }: {
          areaWidth: number;
          areaHeight: number;
        }) => {
          const image = document.querySelector("img");
          if (!(image instanceof HTMLImageElement)) {
            throw new Error("missing baseline image");
          }
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth;
          canvas.height = image.naturalHeight;
          const context2d = canvas.getContext("2d");
          if (!context2d) throw new Error("missing 2d context");
          context2d.drawImage(image, 0, 0);
          const pixels = context2d.getImageData(
            0,
            0,
            canvas.width,
            canvas.height,
          ).data;
          const measure = (top: number, bottom: number) => {
            let count = 0;
            let weighted = 0;
            let left = areaWidth;
            let right = -1;
            for (let y = top; y < Math.min(canvas.height, bottom); y++) {
              for (let x = 0; x < areaWidth; x++) {
                const offset = (y * canvas.width + x) * 4;
                const red = pixels[offset] ?? 0;
                const green = pixels[offset + 1] ?? 0;
                const blue = pixels[offset + 2] ?? 0;
                if ((red + green + blue) / 3 < 45) continue;
                count += 1;
                weighted += x + 0.5;
                left = Math.min(left, x);
                right = Math.max(right, x);
              }
            }
            return {
              count,
              center: count === 0 ? 0 : weighted / count,
              bounds: (left + right + 1) / 2,
              right,
            };
          };
          // Bright game pieces move around inside the board, so their centroid
          // and extremes shift from frame to frame even when the layout is
          // unchanged. The solid board surface color is stable; measure its
          // bounding box to verify the board container's actual position.
          const surfaceCounts = new Map<string, number>();
          for (let y = 240; y < 400; y++) {
            for (let x = 250; x < 750; x++) {
              const offset = (y * canvas.width + x) * 4;
              const key = `${pixels[offset]},${pixels[offset + 1]},${pixels[offset + 2]}`;
              surfaceCounts.set(key, (surfaceCounts.get(key) ?? 0) + 1);
            }
          }
          let surfaceKey = "";
          let surfacePixels = 0;
          for (const [key, count] of surfaceCounts) {
            if (count > surfacePixels) {
              surfaceKey = key;
              surfacePixels = count;
            }
          }
          let surfaceLeft = areaWidth;
          let surfaceRight = -1;
          let surfaceBottom = -1;
          for (let y = 0; y < areaHeight; y++) {
            for (let x = 0; x < areaWidth; x++) {
              const offset = (y * canvas.width + x) * 4;
              if (
                `${pixels[offset]},${pixels[offset + 1]},${pixels[offset + 2]}` !==
                surfaceKey
              ) {
                continue;
              }
              surfaceLeft = Math.min(surfaceLeft, x);
              surfaceRight = Math.max(surfaceRight, x);
              surfaceBottom = Math.max(surfaceBottom, y);
            }
          }
          const boardSurface = {
            center: (surfaceLeft + surfaceRight + 1) / 2,
            right: surfaceRight,
            bottom: surfaceBottom,
          };

          let boardPixelsInStatsPanel = 0;
          for (let y = areaHeight + 10; y < 700; y++) {
            for (let x = 250; x < 750; x++) {
              const offset = (y * canvas.width + x) * 4;
              const red = pixels[offset] ?? 0;
              const green = pixels[offset + 1] ?? 0;
              const blue = pixels[offset + 2] ?? 0;
              if (blue > red + 10 && blue > green + 5 && red > 15 && red < 80) {
                boardPixelsInStatsPanel += 1;
              }
            }
          }
          return {
            content: measure(80, 400),
            board: measure(240, 400),
            hud: measure(100, 180),
            boardSurface,
            boardPixelsInStatsPanel,
          };
        },
        {
          areaWidth: GAME_SCREEN_AREA_WIDTH,
          areaHeight: GAME_SCREEN_AREA_HEIGHT,
        },
      );

      expect(bounds.content.count).toBeGreaterThan(6000);
      expect(bounds.content.right).toBeLessThan(GAME_SCREEN_AREA_WIDTH);
      expect(Math.abs(bounds.content.center - GAME_CENTER)).toBeLessThan(25);
      expect(Math.abs(bounds.content.bounds - GAME_CENTER)).toBeLessThan(16);
      expect(bounds.board.count).toBeGreaterThan(2000);
      expect(bounds.board.right).toBeLessThan(GAME_SCREEN_AREA_WIDTH);
      expect(bounds.boardSurface.center).toBeCloseTo(GAME_CENTER, 1);
      expect(bounds.boardSurface.right).toBeLessThan(GAME_SCREEN_AREA_WIDTH);
      expect(bounds.boardSurface.bottom).toBeLessThan(GAME_SCREEN_AREA_HEIGHT);
      expect(bounds.hud.count).toBeGreaterThan(1000);
      expect(Math.abs(bounds.hud.bounds - GAME_CENTER)).toBeLessThan(24);
      expect(bounds.boardPixelsInStatsPanel).toBeLessThan(100);
    } finally {
      await context.close();
    }
  },
);

itWithChromium(
  "centers the broadcast browser's rendered HUD and board after starting the game",
  async () => {
    const server = await startVigilantFiestaLayoutMockServer();
    const originalHomeUrl = process.env.GAME_HOME_URL;
    const originalHeadless = process.env.CHROMIUM_HEADLESS;
    process.env.GAME_HOME_URL = server.url;
    process.env.CHROMIUM_HEADLESS = "1";
    let gameBrowser: Awaited<ReturnType<typeof create>> | undefined;
    try {
      gameBrowser = await create(
        undefined,
        { width: 1280, height: 720 },
        { gameScreenZoom: GAME_SCREEN_ZOOM_FACTOR },
      );
      const measuredTitle = await gameBrowser.evaluate((): Rect => {
        const element = document.querySelector("#site-header");
        if (!element) throw new Error("missing #site-header");
        const rect = element.getBoundingClientRect();
        return {
          left: rect.left,
          right: rect.right,
          top: rect.top,
          bottom: rect.bottom,
          center: (rect.left + rect.right) / 2,
          display: getComputedStyle(element).display,
        };
      });
      if (!measuredTitle) throw new Error("missing title geometry");
      const title: Rect = measuredTitle;
      expect(title.display).not.toBe("none");
      expect(title.center).toBeCloseTo(GAME_CENTER, 1);

      await gameBrowser.clickByElementId("btn-start");
      await delay(200);
      const measuredGeometry = await gameBrowser.evaluate((): Geometry => {
        const rectOf = (selector: string): Rect => {
          const element = document.querySelector(selector);
          if (!element) throw new Error(`missing ${selector}`);
          const rect = element.getBoundingClientRect();
          return {
            left: rect.left,
            right: rect.right,
            top: rect.top,
            bottom: rect.bottom,
            center: (rect.left + rect.right) / 2,
            display: getComputedStyle(element).display,
          };
        };
        return {
          hud: rectOf("#hud-left"),
          overlay: rectOf("#overlay"),
          nextPanel: rectOf("#next-panel"),
          game: rectOf("#game-container"),
          canvas: rectOf("#game-board"),
          ad: rectOf("#ad-side-left"),
        };
      });
      if (!measuredGeometry) throw new Error("missing gameplay geometry");
      const geometry: Geometry = measuredGeometry;

      expect(geometry.hud.display).not.toBe("none");
      expect(geometry.overlay.display).not.toBe("none");
      expect(geometry.nextPanel.display).not.toBe("none");
      expect(geometry.canvas.display).not.toBe("none");
      expect(geometry.ad.display).toBe("none");
      expect(geometry.hud.bottom).toBeLessThan(geometry.game.top);
      for (const rect of [geometry.hud, geometry.game, geometry.canvas]) {
        expect(rect.center).toBeCloseTo(GAME_CENTER, 1);
        expect(rect.right).toBeLessThanOrEqual(GAME_SCREEN_AREA_WIDTH);
        expect(rect.bottom).toBeLessThanOrEqual(GAME_SCREEN_AREA_HEIGHT);
      }
    } finally {
      await gameBrowser?.close().catch(() => {});
      await server.close();
      if (originalHomeUrl === undefined) {
        delete process.env.GAME_HOME_URL;
      } else {
        process.env.GAME_HOME_URL = originalHomeUrl;
      }
      if (originalHeadless === undefined) {
        delete process.env.CHROMIUM_HEADLESS;
      } else {
        process.env.CHROMIUM_HEADLESS = originalHeadless;
      }
    }
  },
);

type UnifiedContentLayout = {
  inlineTransform: string;
  transform: string;
  titleCenter: number;
  hudCenter: number;
  boardCenter: number;
};

itWithChromium(
  "neutralizes the #160 #game-content self-scaling on the frozen program page",
  async () => {
    const activeBrowser = browser;
    if (!activeBrowser) return;

    const server = await startVigilantFiestaProgramMockServer();
    const originalHomeUrl = process.env.GAME_HOME_URL;
    const originalHeadless = process.env.CHROMIUM_HEADLESS;
    process.env.GAME_HOME_URL = `${server.url}?e2e=1`;
    process.env.CHROMIUM_HEADLESS = "1";
    let gameBrowser: Awaited<ReturnType<typeof create>> | undefined;
    try {
      gameBrowser = await create(
        undefined,
        { width: 1280, height: 720 },
        { gameScreenZoom: GAME_SCREEN_ZOOM_FACTOR },
      );
      const readLayout = async (): Promise<UnifiedContentLayout> => {
        const measured = await gameBrowser?.evaluate(
          (): UnifiedContentLayout => {
            const centerOf = (selector: string): number => {
              const element = document.querySelector(selector);
              if (!element) throw new Error(`missing ${selector}`);
              const rect = element.getBoundingClientRect();
              return (rect.left + rect.right) / 2;
            };
            const content = document.querySelector("#game-content");
            if (!(content instanceof HTMLElement)) {
              throw new Error("missing #game-content");
            }
            return {
              inlineTransform: content.style.transform,
              transform: getComputedStyle(content).transform,
              titleCenter: centerOf("#site-header"),
              hudCenter: centerOf("#hud-left"),
              boardCenter: centerOf("#game-container"),
            };
          },
        );
        if (!measured) throw new Error("missing #game-content geometry");
        return measured;
      };

      await gameBrowser.clickByElementId("consent-decline");
      await delay(300);
      const titleLayout = await readLayout();
      // The program page's fitGameToViewport() applies its own inline scale.
      expect(titleLayout.inlineTransform).toContain("scale(");
      expect(titleLayout.transform).toBe("none");
      expect(titleLayout.titleCenter).toBeCloseTo(GAME_CENTER, 1);

      await gameBrowser.clickByElementId("btn-start");
      await delay(300);
      const playingLayout = await readLayout();
      expect(playingLayout.inlineTransform).toContain("scale(");
      expect(playingLayout.transform).toBe("none");
      for (const center of [
        playingLayout.titleCenter,
        playingLayout.hudCenter,
        playingLayout.boardCenter,
      ]) {
        expect(center).toBeCloseTo(GAME_CENTER, 1);
      }
    } finally {
      await gameBrowser?.close().catch(() => {});
      await server.close();
      if (originalHomeUrl === undefined) {
        delete process.env.GAME_HOME_URL;
      } else {
        process.env.GAME_HOME_URL = originalHomeUrl;
      }
      if (originalHeadless === undefined) {
        delete process.env.CHROMIUM_HEADLESS;
      } else {
        process.env.CHROMIUM_HEADLESS = originalHeadless;
      }
    }
  },
);
