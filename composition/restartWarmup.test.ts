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
