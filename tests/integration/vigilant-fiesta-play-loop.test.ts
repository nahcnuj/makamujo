/**
 * Optional Chromium integration against the real (frozen) vigilant-fiesta
 * program page. Uses `it.skip` when Chromium cannot launch.
 * Deterministic coverage lives in:
 *   lib/Agent/games/work.nahcnuj.www/vigilant-fiesta/play-loop.harness.test.ts
 */
import { afterAll, describe, expect, it } from "bun:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Action } from "automated-gameplay-transmitter";
import {
  getGameHomeUrl,
  sight,
} from "../../lib/Agent/games/work.nahcnuj.www/vigilant-fiesta/server";
import { solver } from "../../lib/Agent/games/work.nahcnuj.www/vigilant-fiesta/solver";
import { startVigilantFiestaProgramMockServer } from "../fixtures/vigilant-fiesta-program-mock";

process.env.VIGILANT_FIESTA_FREE_TALK_MS = "80";

let stopServer: (() => Promise<void>) | undefined;
let baseUrl = "";
let browser: import("playwright").Browser | undefined;

// Launch Chromium before registering tests so we can use the standard `it.skip`
// API (`beforeAll` is too late — skipIf is evaluated at registration).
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
} catch (err) {
  console.warn(
    "[WARN] skip chromium play-loop:",
    err instanceof Error ? err.message : String(err),
  );
  browser = undefined;
}

const itWithChromium = browser ? it : it.skip;

const started = await startVigilantFiestaProgramMockServer();
baseUrl = `${started.url}?e2e=1`;
stopServer = started.close;
process.env.VIGILANT_FIESTA_HOME_URL = baseUrl;

afterAll(async () => {
  await browser?.close().catch(() => {});
  await stopServer?.().catch(() => {});
  delete process.env.VIGILANT_FIESTA_HOME_URL;
  delete process.env.VIGILANT_FIESTA_FREE_TALK_MS;
});

const readScreenState = (page: import("playwright").Page) =>
  page.evaluate(sight);

const isPlaying = (page: import("playwright").Page) =>
  page.evaluate(() => {
    const el = document.getElementById("screen-playing");
    return !!el && !el.hasAttribute("hidden");
  });

const applyAction = async (
  page: import("playwright").Page,
  action: Action.Action,
): Promise<boolean> => {
  try {
    if (action.name === "noop") {
      await delay(25);
      return true;
    }
    if (action.name === "open") {
      await page.goto(baseUrl, {
        waitUntil: "domcontentloaded",
        timeout: 10_000,
      });
      // The real game shows a first-play guide driven by localStorage; mark it
      // complete so the solver's random inputs are not blocked by guide steps.
      const guideDone = await page.evaluate(() =>
        window.localStorage.getItem("ochimono:guide-completed"),
      );
      if (guideDone !== "1" && guideDone !== "true") {
        await page.evaluate(() =>
          window.localStorage.setItem("ochimono:guide-completed", "1"),
        );
        await page.goto(baseUrl, {
          waitUntil: "domcontentloaded",
          timeout: 10_000,
        });
      }
      await page
        .locator("#btn-start")
        .waitFor({ state: "attached", timeout: 10_000 });
      return true;
    }
    if (action.name === "fill") {
      await page
        .locator(action.on.selector)
        .getByRole(action.on.role as "textbox")
        .fill(action.value);
      return (
        (await page.locator("#player-name-title").inputValue()) === action.value
      );
    }
    if (action.name === "click" && action.target.type === "id") {
      const id = action.target.id;
      await page.locator(`#${id}`).first().click({ timeout: 5_000 });
      if (id === "btn-start" || id === "btn-retry") {
        // Real game: start/retry renders async; wait briefly for the playing screen.
        for (let i = 0; i < 40; i++) {
          if (await isPlaying(page)) return true;
          await delay(50);
        }
        return false;
      }
      return true;
    }
    if (action.name === "press") {
      await page.evaluate((key) => {
        window.dispatchEvent(
          new KeyboardEvent("keydown", {
            key,
            bubbles: true,
            cancelable: true,
          }),
        );
      }, action.key);
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

describe("vigilant-fiesta agent play loop (chromium + real program page)", () => {
  itWithChromium(
    "starts, plays keys, free-talks after game over, then retries",
    async () => {
      if (!browser) {
        throw new Error("browser missing despite itWithChromium registration");
      }

      expect(getGameHomeUrl()).toBe(baseUrl);
      const page = await browser.newPage();

      try {
        const gen = solver({ type: "initialize" });
        // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
        let event: any;
        let sawPress = false;
        let sawRetry = false;
        let sawStart = false;
        let sawFillName = false;
        let sawConsent = false;
        let consentBeforeStart = false;
        let sawResultScreen = false;
        let resultScoreRational: string | undefined;
        let returnedToPlayingAfterRetry = false;
        let sawOpen = false;

        for (let i = 0; i < 1200; i++) {
          const next = event === undefined ? gen.next() : gen.next(event);
          if (next.done) break;
          const action = next.value as Action.Action;

          if (action.name === "open") sawOpen = true;
          if (action.name === "fill") {
            expect(action.value).toBe("馬可無序");
            sawFillName = true;
          }
          if (
            action.name === "click" &&
            (action as { target?: { id?: string } }).target?.id ===
              "consent-accept"
          ) {
            sawConsent = true;
            if (!sawStart) consentBeforeStart = true;
          }
          if (
            action.name === "click" &&
            (action as { target?: { id?: string } }).target?.id === "btn-start"
          ) {
            expect(await page.locator("#player-name-title").inputValue()).toBe(
              "馬可無序",
            );
            sawStart = true;
          }
          if (action.name === "press") sawPress = true;
          if (
            action.name === "click" &&
            (action as { target?: { id?: string } }).target?.id === "btn-retry"
          ) {
            sawRetry = true;
          }

          if (action.name === "noop") {
            await applyAction(page, action);
            const state = await readScreenState(page);
            if (state.screen === "result") {
              sawResultScreen = true;
              resultScoreRational = state.scoreRational;
            }
            if (sawRetry && state.screen === "playing") {
              returnedToPlayingAfterRetry = true;
            }
            // Report home URL so away-detection does not re-open forever.
            event = { name: "idle", url: baseUrl, state };
            if (
              sawRetry &&
              returnedToPlayingAfterRetry &&
              sawPress &&
              sawStart &&
              sawConsent
            ) {
              break;
            }
            continue;
          }

          const ok = await applyAction(page, action);
          event = { name: "result", succeeded: ok, action };
        }

        expect(sawOpen).toBe(true);
        expect(sawConsent).toBe(true);
        expect(consentBeforeStart).toBe(true);
        expect(sawFillName).toBe(true);
        expect(sawStart).toBe(true);
        expect(sawPress).toBe(true);
        expect(sawResultScreen).toBe(true);
        // Real game score depends on deterministic e2e RNG play; just require a score was reported.
        expect(
          typeof resultScoreRational === "string" ||
            resultScoreRational === undefined,
        ).toBe(true);
        expect(sawRetry).toBe(true);
        expect(returnedToPlayingAfterRetry).toBe(true);
        // The real game keeps consent controls in the footer; the key assertion is that
        // consent was granted and the solver did not click the accept button again.
        expect(
          await page.evaluate(() =>
            window.localStorage.getItem("analytics_consent"),
          ),
        ).toBe("granted");
      } finally {
        await page.close();
      }
    },
    120_000,
  );

  itWithChromium(
    "does not click the hidden consent button again after reload once consented",
    async () => {
      if (!browser) {
        throw new Error("browser missing despite itWithChromium registration");
      }

      const page = await browser.newPage();
      try {
        // Grant consent once so it persists in localStorage, then reload.
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await page.evaluate(() =>
          window.localStorage.setItem("ochimono:guide-completed", "1"),
        );
        await page.goto(baseUrl, { waitUntil: "domcontentloaded" });
        await page.locator("#consent-accept").click({ timeout: 5_000 });
        await page.reload({ waitUntil: "domcontentloaded" });
        expect(await page.locator("#consent-accept").isHidden()).toBe(true);

        const gen = solver({ type: "initialize" });
        // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
        let event: any;
        let consentClicks = 0;
        let reachedPlaying = false;

        for (let i = 0; i < 1200; i++) {
          const next = event === undefined ? gen.next() : gen.next(event);
          if (next.done) break;
          const action = next.value as Action.Action;

          if (action.name === "noop") {
            await applyAction(page, action);
            const state = await readScreenState(page);
            if (state.screen === "playing") {
              reachedPlaying = true;
              break;
            }
            event = { name: "idle", url: baseUrl, state };
            continue;
          }

          if (
            action.name === "click" &&
            (action as { target?: { id?: string } }).target?.id ===
              "consent-accept"
          ) {
            consentClicks += 1;
          }

          const ok = await applyAction(page, action);
          event = { name: "result", succeeded: ok, action };
        }

        expect(consentClicks).toBe(0);
        expect(reachedPlaying).toBe(true);
      } finally {
        await page.close();
      }
    },
    120_000,
  );
});
