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

describe("shouldDeferStreamCheck", () => {
  it("defers while a freshly restarted stack is still warming up", () => {
    // 2026-12-18 01:50 JST (#1815): CD started the app units at 16:50:11 and
    // the check measured 9-14 fps ~50 s later.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 50_000),
      }),
    ).toBe(true);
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

  /**
   * The 06:21 JST measurement on 2026-12-31 (issue #1880). The in-process
   * watchdog had restarted the stack moments earlier, so every unit was inside
   * the 3-minute warm-up window, yet the delivered picture was a total 0/0.1
   * fps black screen.
   */
  const incident1880 = {
    audioPlaying: true,
    videoPlaying: false,
    gameScreenPlaying: false,
    videoCurrentTimeStart: 19.070808,
    videoCurrentTimeEnd: 30.241095,
    videoMinFps: 0,
    videoAvgFps: 0.1,
    gameMinFps: 0,
    gameAvgFps: 0.1,
    blackScreen: true,
  };

  it("does not defer a collapsed black screen during a watchdog restart loop (issue #1880)", () => {
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: incident1880,
      }),
    ).toBe(false);
  });

  it("does not defer an intermittent total collapse during a restart loop (issue #1886)", () => {
    // The 08:53 JST measurement on 2026-12-31 (issue #1886): audio/clock alive,
    // but the whole picture dropped to 0 changed frames for a bucket while
    // averaging 12.7/15.9 fps in both regions. The confirmer refuses to defer
    // this signature; the restart gate must not hide it just because a
    // watchdog restart happened moments earlier.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: {
          audioPlaying: true,
          videoPlaying: false,
          gameScreenPlaying: false,
          videoCurrentTimeStart: 23.740084,
          videoCurrentTimeEnd: 33.759461,
          videoMinFps: 0,
          videoAvgFps: 12.7,
          gameMinFps: 0,
          gameAvgFps: 15.9,
          blackScreen: true,
        },
      }),
    ).toBe(false);
  });

  it("does not defer a low-but-alive intermittent collapse during a restart loop (issue #1924)", () => {
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: {
          audioPlaying: true,
          videoPlaying: false,
          gameScreenPlaying: false,
          videoCurrentTimeStart: 23.740084,
          videoCurrentTimeEnd: 33.759461,
          videoMinFps: 0,
          videoAvgFps: 3.5,
          gameMinFps: 0,
          gameAvgFps: 4.0,
          blackScreen: true,
        },
      }),
    ).toBe(false);
  });

  it("does not defer a mid-range intermittent collapse during a restart loop (issue #1892)", () => {
    // The 15:20 JST confirmation on 2026-12-31: both regions had an empty
    // one-second bucket while averaging 6.8 / 7.2 fps. It must agree with the
    // confirmer and stay reportable/recoverable even right after a restart.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: {
          audioPlaying: true,
          videoPlaying: false,
          gameScreenPlaying: false,
          videoCurrentTimeStart: 20.886767,
          videoCurrentTimeEnd: 30.919008,
          videoMinFps: 0,
          videoAvgFps: 6.8,
          gameMinFps: 0,
          gameAvgFps: 7.2,
          blackScreen: true,
        },
      }),
    ).toBe(false);
  });

  it("does not defer silence, a stalled clock or unreadable picture evidence after a restart", () => {
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: { ...incident1880, audioPlaying: false },
      }),
    ).toBe(false);
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: { ...incident1880, videoCurrentTimeEnd: 19.5 },
      }),
    ).toBe(false);
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 10_000),
        checkEvidence: {},
      }),
    ).toBe(false);
  });

  it("still defers a warm-up picture right after a restart", () => {
    // #1815: 9-14 fps after CD restarted the units.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 50_000),
        checkEvidence: {
          ...incident1880,
          videoMinFps: 5,
          videoAvgFps: 6.6,
          gameMinFps: 5,
          gameAvgFps: 6.7,
          blackScreen: false,
        },
      }),
    ).toBe(true);
    // #1828: blackScreen flag from one empty bucket, but frames still changed.
    expect(
      shouldDeferStreamCheck({
        nowMs,
        units: activeStack(nowMs - 50_000),
        checkEvidence: {
          ...incident1880,
          videoAvgFps: 1.2,
          gameAvgFps: 0.9,
        },
      }),
    ).toBe(true);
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
