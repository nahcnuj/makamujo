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
