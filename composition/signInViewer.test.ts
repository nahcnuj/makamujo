import { describe, expect, it } from "bun:test";
import { createSignInViewer } from "./signInViewer";

const silentLog = { log: () => {}, warn: () => {} };

describe("createSignInViewer", () => {
  it("starts noVNC while signed out and stops it after signing in again", async () => {
    const calls: string[] = [];
    let current = 0;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      log: silentLog,
      now: () => current,
    });

    await viewer.onSignedOut();
    expect(calls).toEqual(["start"]);

    current = 120_000;
    // Signed out again: restart attempt is throttled-idempotent but we reissue
    // start so an externally-stopped viewer comes back.
    await viewer.onSignedOut();
    expect(calls).toEqual(["start", "start"]);

    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "start", "stop"]);

    // No viewer was running, so a second sign-in must not stop anything.
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "start", "stop"]);
  });

  it("does not stop noVNC that this viewer never started", async () => {
    const calls: string[] = [];
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      log: silentLog,
    });

    // reserve.ts may own a viewer independently; never stop one this module
    // did not start.
    await viewer.onSignedIn();
    expect(calls).toEqual([]);
  });

  it("recovers an orphaned viewer on signed-in when this viewer never started it", async () => {
    const calls: string[] = [];
    let current = 0;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      stopIfUnowned: async () => {
        calls.push("stopIfUnowned");
        return true;
      },
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedIn();
    expect(calls).toEqual(["stopIfUnowned"]);

    current = 60_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["stopIfUnowned"]);
  });

  it("retries orphaned-viewer recovery when stop fails or ownership blocks it", async () => {
    const calls: string[] = [];
    let current = 0;
    let reserveOwns = false;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      stopIfUnowned: async () => {
        calls.push("stopIfUnowned");
        if (reserveOwns) return false;
        if (calls.filter((c) => c === "stopIfUnowned").length === 1) {
          throw new Error("stop failed");
        }
        return true;
      },
      isOwnedByOther: () => reserveOwns,
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedIn();
    expect(calls).toEqual(["stopIfUnowned"]);

    // Reserve owns it now: coarse ownership check prevents stopping and marks seen.
    current = 60_000;
    reserveOwns = true;
    await viewer.onSignedIn();
    expect(calls).toEqual(["stopIfUnowned"]);

    // Ownership released: normal signed-in path stops the viewer.
    reserveOwns = false;
    current = 120_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["stopIfUnowned", "stopIfUnowned"]);
  });

  it("logs the signed-out warning only once while signed out", async () => {
    const logs: string[] = [];
    let current = 0;
    const viewer = createSignInViewer({
      start: async () => {},
      stop: async () => {},
      log: {
        log: (message: string) => {
          logs.push(message);
        },
        warn: (message: string) => {
          logs.push(message);
        },
      },
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    current = 60_000;
    await viewer.onSignedOut();
    current = 120_000;
    await viewer.onSignedOut();

    const warnings = logs.filter((entry) => entry.includes("signed out; open"));
    expect(warnings).toHaveLength(1);
  });

  it("throttles start attempts while staying signed out", async () => {
    const calls: string[] = [];
    let current = 0;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
        throw new Error("systemctl failed");
      },
      stop: async () => {
        calls.push("stop");
      },
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    await viewer.onSignedOut();
    expect(calls).toEqual(["start"]);

    current = 60_000;
    await viewer.onSignedOut();
    expect(calls).toEqual(["start", "start"]);

    // A failed start did not establish a running viewer, so sign-in is a no-op.
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "start"]);
  });

  it("restarts after reserve stopped the viewer while still signed out", async () => {
    const calls: string[] = [];
    let current = 0;
    let reserveOwns = false;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      isOwnedByOther: () => reserveOwns,
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    expect(calls).toEqual(["start"]);

    // reserve.ts runs and stops the viewer on exit while sign-out persists.
    reserveOwns = true;
    current = 60_000;
    await viewer.onSignedOut(); // owned by reserve now: do not fight it
    expect(calls).toEqual(["start"]);

    reserveOwns = false;
    current = 120_000;
    await viewer.onSignedOut(); // reserve released: bring the viewer back
    expect(calls).toEqual(["start", "start"]);
  });

  it("does not stop the viewer while reserve owns it, then stops after release", async () => {
    const calls: string[] = [];
    let current = 0;
    let reserveOwns = false;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      isOwnedByOther: () => reserveOwns,
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    expect(calls).toEqual(["start"]);

    // Human signs in while reserve is using the viewer.
    reserveOwns = true;
    await viewer.onSignedIn();
    expect(calls).toEqual(["start"]);

    // reserve exits; next signed-in poll may stop the viewer.
    reserveOwns = false;
    current = 60_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);
  });

  it("retries stopping the viewer after a stop failure while signed in", async () => {
    const calls: string[] = [];
    let current = 0;
    let failStop = true;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
        if (failStop) throw new Error("stop failed");
      },
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);

    // Throttled.
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);

    failStop = false;
    current = 60_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop", "stop"]);

    // Stopped successfully: no more retries.
    current = 120_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop", "stop"]);
  });

  it("rechecks ownership before non-atomic stop fallback", async () => {
    const calls: string[] = [];
    const current = 0;
    let checks = 0;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      isOwnedByOther: () => {
        checks++;
        // first check (coarse): false, second (pre-stop recheck): true
        return checks >= 2;
      },
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    await viewer.onSignedIn();
    expect(calls).toEqual(["start"]);
  });

  it("does not stop when reserve takes ownership after the coarse check", async () => {
    const calls: string[] = [];
    let current = 0;
    let reserveOwns = false;
    let reserveTakesOverOnAtomicCheck = true;
    const viewer = createSignInViewer({
      start: async () => {
        calls.push("start");
      },
      stop: async () => {
        calls.push("stop");
      },
      stopIfUnowned: async () => {
        if (reserveTakesOverOnAtomicCheck) {
          // Reserve marks the viewer in the gap between onSignedIn's coarse
          // ownership check and the atomic check-and-stop.
          reserveTakesOverOnAtomicCheck = false;
          reserveOwns = true;
        }
        if (reserveOwns) return false;
        calls.push("stop");
        return true;
      },
      isOwnedByOther: () => reserveOwns,
      log: silentLog,
      now: () => current,
      retryIntervalMs: 60_000,
    });

    await viewer.onSignedOut();
    await viewer.onSignedIn();
    // The atomic check saw reserve's marker, so the viewer stayed up.
    expect(calls).toEqual(["start"]);
    expect(reserveOwns).toBe(true);

    // Once reserve exits and clears its marker, a later signed-in poll stops it.
    reserveOwns = false;
    current = 60_000;
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);
  });
});
