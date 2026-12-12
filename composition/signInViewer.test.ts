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
    // Signed out again: it is already running, so do not restart it.
    await viewer.onSignedOut();
    expect(calls).toEqual(["start"]);

    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);

    // No viewer was running, so a second sign-in must not stop anything.
    await viewer.onSignedIn();
    expect(calls).toEqual(["start", "stop"]);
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
});
