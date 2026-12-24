import { describe, expect, it } from "bun:test";
import {
  buildRestartStateScript,
  createRemoteUnitRestartReader,
  parseUnitRestartStates,
  RESTART_WARMUP_WINDOW_MS,
  shouldDeferStreamCheck,
  WARMUP_SERVICE_UNITS,
} from "./restartWarmup";

const nowMs = 1_765_990_280_000;

const activeAt = (activeEnterMs: number, unit = "makamujo-obs.service") => ({
  unit,
  active: true,
  activeEnterMs,
});

const activeStack = (restartedAtMs: number) =>
  WARMUP_SERVICE_UNITS.map((unit, index) => ({
    unit,
    active: true,
    // Earlier units restarted before the newest one.
    activeEnterMs:
      restartedAtMs - (WARMUP_SERVICE_UNITS.length - 1 - index) * 1_000,
  }));

/** A measured 5 fps warm-up failure: audio and clock advancing, frames drawn. */
const warmupFailure = {
  audioPlaying: true,
  videoPlaying: false,
  gameScreenPlaying: false,
  videoCurrentTimeStart: 21.836314,
  videoCurrentTimeEnd: 31.86425,
  videoMinFps: 5,
  gameMinFps: 5,
  videoAvgFps: 6.6,
  gameAvgFps: 6.7,
  blackScreen: false,
};

/**
 * The 12:11 collapsed black screen from issue #1836: audio and clock advanced
 * but no frames changed at all.
 */
const collapsedBlackScreenFailure = {
  audioPlaying: true,
  videoPlaying: false,
  gameScreenPlaying: false,
  videoCurrentTimeStart: 24.108427,
  videoCurrentTimeEnd: 34.140403,
  videoMinFps: 0,
  gameMinFps: 0,
  videoAvgFps: 0,
  gameAvgFps: 0,
  blackScreen: true,
};

describe("shouldDeferStreamCheck", () => {
  it("defers while a freshly restarted stack is still warming up", () => {
    // 2026-12-18 01:50 JST (#1815): CD started the app units at 16:50:11 and
    // the check measured 9-14 fps ~50 s later.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 50_000),
        failure: warmupFailure,
      }),
    ).toBe(true);
  });

  it("does not defer a collapsed 0-fps black screen even after a fresh restart (issue #1836)", () => {
    // Repeated watchdog restarts kept the unit timestamps fresh while the
    // delivered picture stayed black; deferring here hid a real outage.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        failure: collapsedBlackScreenFailure,
      }),
    ).toBe(false);
  });

  it("does not defer silence or a stalled media clock after a fresh restart", () => {
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        failure: { ...warmupFailure, audioPlaying: false },
      }),
    ).toBe(false);
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        failure: {
          ...warmupFailure,
          videoCurrentTimeEnd: warmupFailure.videoCurrentTimeStart,
        },
      }),
    ).toBe(false);
  });

  it("does not defer once the warm-up window has elapsed", () => {
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - RESTART_WARMUP_WINDOW_MS),
      }),
    ).toBe(false);
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - RESTART_WARMUP_WINDOW_MS - 1),
      }),
    ).toBe(false);
  });

  it("does not defer when any unit is inactive", () => {
    const units = activeStack(nowMs - 10_000).map((unit, index) =>
      index === 0 ? { ...unit, active: false } : unit,
    );
    expect(shouldDeferStreamCheck({ nowMs, units })).toBe(false);
  });

  it("does not defer when a unit's activation time is unknown", () => {
    const units = [
      activeAt(nowMs - 10_000, "makamujo-obs.service"),
      {
        unit: "makamujo-browser.service",
        active: true,
        activeEnterMs: undefined,
      },
    ];
    expect(shouldDeferStreamCheck({ nowMs, units })).toBe(false);
  });

  it("does not defer without unit evidence or with a future timestamp", () => {
    expect(shouldDeferStreamCheck({ nowMs, units: [] })).toBe(false);
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs + 5_000),
      }),
    ).toBe(false);
  });
});

describe("parseUnitRestartStates", () => {
  it("reads active state and unix activation timestamps", () => {
    // Real `systemctl --timestamp=unix` output prefixes the epoch with `@`.
    const stdout = [
      "makamujo-xvfb.service active @1765990200",
      "makamujo-browser.service active @1765990201",
      "makamujo-obs.service activating @1765990202",
      "makamujo-screen.service active @0",
      "unrelated.service active @1765990203",
    ].join("\n");
    expect(parseUnitRestartStates(stdout)).toEqual([
      {
        unit: "makamujo-xvfb.service",
        active: true,
        activeEnterMs: 1_765_990_200_000,
      },
      {
        unit: "makamujo-browser.service",
        active: true,
        activeEnterMs: 1_765_990_201_000,
      },
      {
        unit: "makamujo-obs.service",
        active: false,
        activeEnterMs: 1_765_990_202_000,
      },
      {
        unit: "makamujo-screen.service",
        active: true,
        activeEnterMs: undefined,
      },
    ]);
  });

  it("treats missing units and blank timestamps as inactive", () => {
    expect(parseUnitRestartStates("makamujo-obs.service active \n")).toEqual(
      WARMUP_SERVICE_UNITS.map((unit) =>
        unit === "makamujo-obs.service"
          ? { unit, active: true, activeEnterMs: undefined }
          : { unit, active: false, activeEnterMs: undefined },
      ),
    );
  });
});

describe("createRemoteUnitRestartReader", () => {
  it("uses the deploy key and reads every stack unit in one SSH call", async () => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const reader = createRemoteUnitRestartReader({
      host: "vps.example",
      user: "deploy",
      keyPath: "/home/runner/.ssh/id_deploy",
      command: async (command, args) => {
        calls.push({ command, args });
        return {
          // Real `systemctl --timestamp=unix` output prefixes the epoch with `@`.
          stdout: `${WARMUP_SERVICE_UNITS.map((unit) => `${unit} active @1765990080`).join("\n")}\n`,
          stderr: "",
        };
      },
    });

    calls.length = 0;
    const units = await reader();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.command).toBe("ssh");
    expect(calls[0]?.args).toContain("-i");
    expect(calls[0]?.args).toContain("/home/runner/.ssh/id_deploy");
    expect(calls[0]?.args).toContain("deploy@vps.example");
    const script = calls[0]?.args.at(-1) ?? "";
    expect(script).toContain(buildRestartStateScript());
    expect(script).toContain("--timestamp=unix");
    expect(script).toContain("ActiveEnterTimestamp");
    expect(units).toEqual(
      WARMUP_SERVICE_UNITS.map((unit) => ({
        unit,
        active: true,
        activeEnterMs: 1_765_990_080_000,
      })),
    );
  });

  it("propagates an SSH failure so the caller can fail open", async () => {
    const reader = createRemoteUnitRestartReader({
      host: "vps.example",
      command: async () => {
        throw new Error("ssh: connect timed out");
      },
    });
    await expect(reader()).rejects.toThrow("ssh: connect timed out");
  });
});
