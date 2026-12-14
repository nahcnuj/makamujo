#!/usr/bin/env bun

import { statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { chromium, type Page } from "playwright";
import { launchPersistentContext } from "../../lib/Browser/chromium";
import {
  defaultCommentBrowserCdpEndpointPath,
  inspectCommentBrowserCdpEndpoint,
} from "../../lib/Browser/commentBrowserEndpoint";
import {
  clearNoVncReserveOwner,
  hasNiconicoSession,
  markNoVncReserveOwner,
  NOVNC_URL,
  runSystemctl,
  setLoginDisplay,
  setNoVncRunning,
  waitForNiconicoSession,
} from "../../lib/Browser/niconicoSession";
import { openReservationSession } from "../../lib/Browser/reservationSession";
import { registerReserveOwnerCleanup } from "../../lib/Browser/reserveOwnerCleanup";
import { findLatestProgramEndAt } from "../../lib/domain/broadcasting/broadcastHistory";

const {
  values: {
    "user-data-dir": userDataDir,
    "exec-path": executablePath,
    headless,
  },
} = parseArgs({
  options: {
    "user-data-dir": {
      type: "string",
      default: "./playwright/.auth/",
    },
    "exec-path": {
      type: "string",
    },
    headless: {
      short: "y",
      type: "boolean",
      default: false,
    },
  },
});

if (!statSync(userDataDir).isDirectory()) {
  throw new Error("--user-data-dir must be a directory path");
}

// noVNC has no authentication, so it is exposed only for this run and only for
// the sign-in display; the streaming display :10 stays untouched. The owner
// marker tells the resident comment source not to stop the viewer while this
// run is using it (and a stale marker is ignored if this process crashes).
let noVncStarted = false;
const startNoVnc = async (): Promise<void> => {
  try {
    await markNoVncReserveOwner();
    await setNoVncRunning(true, runSystemctl);
    noVncStarted = true;
    console.debug(`noVNC started. Open ${NOVNC_URL} through an SSH tunnel.`);
  } catch (err) {
    clearNoVncReserveOwner();
    console.warn(
      "[WARN] failed to start noVNC; interactive sign-in is unavailable:",
      err instanceof Error ? err.message : String(err),
    );
  }
};
const stopNoVnc = async (): Promise<void> => {
  if (!noVncStarted) {
    clearNoVncReserveOwner();
    return;
  }
  try {
    await setNoVncRunning(false, runSystemctl);
    noVncStarted = false;
    console.debug("noVNC stopped.");
  } catch (err) {
    console.warn(
      "[WARN] failed to stop noVNC; stop it manually:",
      err instanceof Error ? err.message : String(err),
    );
  }
  clearNoVncReserveOwner();
};

// `exit` alone does not fire on SIGINT/SIGTERM, so an interrupted run would
// otherwise leave the unauthenticated sign-in display reachable. It also has to
// close the page this run opened: an attached run must not leave tabs behind in
// the resident browser.
let releaseReservationPage = async (): Promise<void> => {};
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    void releaseReservationPage()
      .catch(() => undefined)
      .finally(() => stopNoVnc())
      .finally(() => process.exit(0));
  });
}

registerReserveOwnerCleanup({
  clearOwner: () => clearNoVncReserveOwner(),
  shouldStopUnit: () => noVncStarted,
  spawn: (cmd) => {
    void Bun.spawn({ cmd: [...cmd] });
  },
  onExit: (handler) => process.on("exit", handler),
});

// The sign-in display has to exist before Chromium connects to it, and starting
// makamujo-novnc is what pulls makamujo-login-xvfb up via Requires=.
setLoginDisplay(headless);
await startNoVnc();

const launchOptions = {
  ...(executablePath ? { executablePath } : {}),
  args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
};

type ReservationSession = {
  context: Awaited<ReturnType<typeof launchPersistentContext>>;
  page: Page;
  /**
   * True when the page lives in the resident comment browser. That browser owns
   * the profile and process, so this run closes only its own page.
   */
  attached: boolean;
  /** Close only the page (attached) or context (standalone) this run opened. */
  release: () => Promise<void>;
};

const launchStandaloneSession = async (
  visible: boolean,
): Promise<ReservationSession> => {
  const context = await launchPersistentContext(userDataDir, {
    headless: !visible,
    ...launchOptions,
  });
  const page = context.pages()[0] ?? (await context.newPage());
  return {
    context,
    page,
    attached: false,
    release: () => context.close(),
  };
};

const profileDir = resolve(userDataDir);
const endpointPresence = inspectCommentBrowserCdpEndpoint(
  defaultCommentBrowserCdpEndpointPath(),
  profileDir,
);

/**
 * Prefer the resident comment browser: it owns the profile, so opening the
 * profile here would either be blocked or starve the comment tab. Attaching
 * over CDP keeps comments flowing while the reservation runs, and this run
 * closes only the page it opened.
 *
 * When no live resident browser owns this profile (feature disabled or a dev
 * shell), fall back to the standalone launch so `reserve.ts` still works on
 * its own. A live endpoint that cannot be attached to is an error: launching a
 * standalone browser would collide with the profile the resident process owns.
 */
const session = await openReservationSession({
  endpoint: endpointPresence.live ? endpointPresence.endpoint : undefined,
  connectOverCDP: (url) => chromium.connectOverCDP(url),
  launchStandalone: async () => {
    setLoginDisplay(!headless);
    return await launchStandaloneSession(!headless);
  },
});
// Signal handlers exit before the `finally` below runs, so record how to let go
// of the page this run owns as soon as the session exists.
releaseReservationPage = () => session.release();
const readCookies = () => session.context.cookies("https://www.nicovideo.jp");

// The garage live history needs a session, so an unauthenticated visit lands on
// the Niconico sign-in form; visiting it is what puts a login form on the
// sign-in display for a human.
const SIGN_IN_PROMPT_URL =
  "https://garage.nicovideo.jp/niconico-garage/live/history";

// The garage live history lost its iframe, so the 番組 tab of the user page
// takes its place. That page shows the same programs without signing in.
const LIVE_PROGRAMS_URL =
  "https://www.nicovideo.jp/user/14171889/live_programs";

// The 番組 tab renders with React and puts no datetime into the DOM (only the
// start time and the duration), so the end time comes from the JSON endpoint
// the embedded nicolive history app reads.
const BROADCAST_HISTORY_URL =
  "https://live.nicovideo.jp/front/api/v2/user-broadcast-history" +
  "?providerId=14171889&providerType=user" +
  "&isIncludeNonPublic=true&offset=0&limit=1&withTotalCount=false";

const firstDate = new Date("2025-08-03T10:48:00+09:00");
const day = new Date().getDay();

let cont = true;

try {
  if (!hasNiconicoSession(await readCookies())) {
    if (!session.attached && headless) {
      // A headless browser shows nobody a sign-in form, so sign in visibly.
      console.debug("Signed out; relaunching headful on the sign-in display.");
      await session.context.close();
      setLoginDisplay(false);
      Object.assign(session, await launchStandaloneSession(true));
    }

    // When attached, this opens a page next to the comment tab in the resident
    // browser; the human signs in there and the comment tab starts working on
    // its next read (the login state comes from cookies).
    await session.page.goto(SIGN_IN_PROMPT_URL);
    console.debug(
      `Not signed in to Niconico. Sign in on ${NOVNC_URL} (display :11), up to 15 minutes...`,
    );
    const signedIn = await waitForNiconicoSession(readCookies, {
      timeoutMs: 15 * 60_000,
      intervalMs: 3_000,
      onPoll: (elapsedMs) =>
        console.debug(
          `Waiting for the Niconico sign-in... ${Math.round(elapsedMs / 1000)}s`,
        ),
    });
    if (!signedIn) {
      throw new Error("timed out waiting for the Niconico sign-in");
    }
    console.debug("Signed in.");
  }

  do {
    console.debug(`Getting the date of the latest live...`);
    const next = await (async () => {
      await session.page.goto(LIVE_PROGRAMS_URL, {
        waitUntil: "domcontentloaded",
      });
      const response = await session.page.request.get(BROADCAST_HISTORY_URL, {
        headers: { Accept: "application/json" },
      });
      if (!response.ok()) {
        throw new Error(
          `failed to read the broadcast history: ${response.status()}`,
        );
      }
      const endAt = findLatestProgramEndAt(await response.json());
      if (!endAt) {
        throw new Error("the broadcast history has no live to read");
      }
      return endAt;
    })();
    console.debug(next.toLocaleString("ja-JP"));

    await session.page.goto("https://live.nicovideo.jp/create", {
      waitUntil: "domcontentloaded",
    });
    console.debug(`Creating a reservation...`);

    try {
      const btn = session.page.getByRole("button", { name: "閉じる" });
      await btn.waitFor({ state: "visible", timeout: 1_000 });
      await btn.click({ timeout: 100 });
    } catch {
      // do nothing
    }

    {
      const detailButton = session.page.getByRole("button", {
        name: "詳細設定を開く",
      });
      await detailButton.click();
      await detailButton.waitFor({ state: "hidden" });
      console.debug(`Opened the detail configuration.`);
    }

    {
      const titleInput = session.page.getByLabel("番組タイトル", {
        exact: true,
      });
      const _day = Math.ceil(
        (next.getTime() - firstDate.getTime()) / 1000 / 60 / 60 / 24,
      );
      const title = "【Mathch-Three】滅茶苦茶なゲーム実況【自作ゲーム】"; //`滅茶苦茶なクッキークリッカー実況 ${day}日目`;
      await titleInput.fill(title);
      console.debug(`Filled title: "${title}"`);
    }
    await session.page
      .getByRole("button", { name: "予約放送を利用する" })
      .click();
    console.debug(`Reservating...`);

    {
      console.debug(`Selecting date...`);
      const selects = session.page
        .getByText("放送開始日時")
        .locator("xpath=../..")
        .locator("select");

      {
        const date = new Intl.DateTimeFormat("ja-JP", {
          year: "numeric",
          month: "numeric",
          day: "numeric",
        }).format(next);
        console.debug(`Next date: ${date}`);

        const reserveDate = selects.nth(0);
        await reserveDate.click();
        const selected = await reserveDate.selectOption({ value: date });
        console.debug(`Selected date: ${selected}`);
      }

      {
        const reserveHours = selects.nth(1);
        await reserveHours.click();
        const selected = await reserveHours.selectOption({
          label: next.getHours().toString(),
        });
        console.debug(`Selected hours: ${selected}`);
      }

      {
        const reserveMinutes = selects.nth(2);
        await reserveMinutes.click();
        const selected = await reserveMinutes.selectOption({
          value: next.getMinutes().toString(),
        });
        console.debug(`Selected minutes: ${selected}`);
      }
    }

    {
      console.debug(`Selecting duration...`);

      const selects = session.page
        .getByText("放送時間")
        .locator("xpath=../..")
        .locator("select");

      const [durationHours, durationMinutes] = await selects.all();
      if (!durationHours || !durationMinutes) {
        throw new Error("failed to select duration");
      }

      {
        const hours = await durationHours
          .locator(":not([disabled])")
          .last()
          .textContent();
        if (!hours) {
          throw new Error("failed to select duration hours");
        }

        await durationHours.click();
        const selected = await durationHours.selectOption({ label: hours });
        console.debug(`Selected duration hours: ${selected}`);
      }

      {
        await durationMinutes.click();
        const selected = await durationMinutes.selectOption({ value: "0" });
        console.debug(`Selected duration minutes: ${selected}`);
      }
    }

    {
      const selected = await session.page
        .getByLabel("強度", { exact: true })
        .selectOption({ label: "強" });
      console.debug(`Selected comment filtering strength: ${selected}`);
    }

    {
      const submit = session.page.getByRole("button", { name: "予約する" });
      if (headless) {
        await submit.click();
      } else {
        await submit.focus();
        console.debug(`Waiting for submitting by human...`);
      }
      await submit.waitFor({ state: "detached", timeout: 600_000 });
      console.debug(`Reserved!`);
    }

    // until the same day of the next week
    cont = next.getDay() !== day;
  } while (cont);
} finally {
  await stopNoVnc();
  // Only this run's page goes away when attached. The resident browser and the
  // comment tab it keeps open survive, so comment acquisition resumes
  // immediately. A standalone run closes the context it opened itself.
  await session.release().catch((err) => {
    console.warn(
      "[WARN] failed to close the reservation page:",
      err instanceof Error ? err.message : String(err),
    );
  });
}
