import { describe, expect, it } from "bun:test";
import {
  type ObsInstanceSignal,
  type ObsSingleInstanceGuardPorts,
  parseObsInstances,
  resolveObsSingleInstanceGuardEnv,
  waitForExclusiveObsInstance,
} from "./obsSingleInstanceGuard";

const silentLog = { log: () => {}, warn: () => {}, error: () => {} };

interface FakeWorldState {
  /** `/proc/net/unix` に並ぶ PID。プロセスの生死とは独立にしておく。 */
  listed: number[];
  /** 生きている PID。 */
  alive: Set<number>;
  signals: Array<{ pid: number; signal: ObsInstanceSignal }>;
  sleeps: number[];
  clock: number;
}

/**
 * `/proc/net/unix`・PID の生死・シグナル・時間をすべてメモリ上に置いた
 * テストダブル。実プロセスは一切触らない。
 */
const createWorld = (
  listed: readonly number[],
  alive: readonly number[],
  onSignal?: (
    pid: number,
    signal: ObsInstanceSignal,
    state: FakeWorldState,
  ) => void,
): { state: FakeWorldState; ports: ObsSingleInstanceGuardPorts } => {
  const state: FakeWorldState = {
    listed: [...listed],
    alive: new Set(alive),
    signals: [],
    sleeps: [],
    clock: 0,
  };
  const ports: ObsSingleInstanceGuardPorts = {
    readInstances: () =>
      state.listed.map((pid) => ({ pid, version: "32.0.0" })),
    isProcessAlive: (pid) => state.alive.has(pid),
    signalProcess: (pid, signal) => {
      state.signals.push({ pid, signal });
      onSignal?.(pid, signal, state);
    },
    sleep: async (ms) => {
      state.sleeps.push(ms);
      state.clock += ms;
    },
    now: () => state.clock,
  };
  return { state, ports };
};

const waitOptions = {
  waitBudgetMs: 1_000,
  pollIntervalMs: 500,
  reclaimGraceMs: 500,
  log: silentLog,
};

describe("parseObsInstances", () => {
  it("finds every OBS abstract socket and ignores unrelated sockets", () => {
    const procNetUnix = [
      "Num       RefCount Protocol Flags    Type St Inode Path",
      "0000: 00000002 00000000 00010000 0001 01 11111 @/com/obsproject 1234 32.0.0",
      "0000: 00000002 00000000 00010000 0001 01 22222 @/tmp/.X11-unix/X10",
      "0000: 00000002 00000000 00010000 0001 01 33333 @/com/obsproject 9876 31.1.2",
      "0000: 00000002 00000000 00010000 0001 01 44444 @/com/obsprojector 555 1.0.0",
    ].join("\n");

    expect(parseObsInstances(procNetUnix)).toEqual([
      { pid: 1234, version: "32.0.0" },
      { pid: 9876, version: "31.1.2" },
    ]);
  });

  it("returns nothing for an empty table", () => {
    expect(parseObsInstances("")).toEqual([]);
  });
});

describe("waitForExclusiveObsInstance", () => {
  it("launches immediately when no OBS instance is running", async () => {
    const { state, ports } = createWorld([], []);

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
    });

    expect(decision).toEqual({ action: "launch", waitedMs: 0, reclaimed: [] });
    expect(state.sleeps).toEqual([]);
    expect(state.signals).toEqual([]);
  });

  it("ignores a listed PID that is no longer alive", async () => {
    // abstract socket の行が残っていても、その PID が死んでいれば OBS 自身の
    // 判定には引っかからない。待たずに起動する。
    const { state, ports } = createWorld([4242], []);

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
    });

    expect(decision.action).toBe("launch");
    expect(state.sleeps).toEqual([]);
  });

  it("ignores excluded PIDs (its own process tree)", async () => {
    const { state, ports } = createWorld([100], [100]);

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
      excludePids: [100],
    });

    expect(decision.action).toBe("launch");
    expect(state.sleeps).toEqual([]);
  });

  it("waits for a leaving instance before launching", async () => {
    const { state, ports } = createWorld([100], [100]);
    let poll = 0;
    const exitingPorts: ObsSingleInstanceGuardPorts = {
      ...ports,
      sleep: async (ms) => {
        state.sleeps.push(ms);
        state.clock += ms;
        poll += 1;
        if (poll === 2) state.alive.delete(100);
      },
    };

    const decision = await waitForExclusiveObsInstance({
      ...exitingPorts,
      ...waitOptions,
    });

    // 2 回の待機 (500ms x 2) のあと socket が消えて起動できる。
    expect(decision).toEqual({
      action: "launch",
      waitedMs: 1_000,
      reclaimed: [],
    });
    expect(state.signals).toEqual([]);
  });

  it("defers instead of launching a second instance when the first will not exit", async () => {
    // 手動起動の門番は既存の配信を勝手に落とさない。起動を見送る。
    const { state, ports } = createWorld([100], [100]);

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
      reclaim: false,
    });

    expect(decision).toEqual({
      action: "deferred",
      waitedMs: 1_000,
      instances: [{ pid: 100, version: "32.0.0" }],
    });
    expect(state.signals).toEqual([]);
  });

  it("reclaims a stale instance that exits on SIGTERM", async () => {
    const { state, ports } = createWorld([100], [100], (pid, signal, world) => {
      if (signal === "TERM") world.alive.delete(pid);
    });

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
      reclaim: true,
    });

    expect(decision).toMatchObject({
      action: "launch",
      reclaimed: [{ pid: 100, version: "32.0.0" }],
    });
    expect(state.signals).toEqual([{ pid: 100, signal: "TERM" }]);
  });

  it("escalates to SIGKILL when the stale instance ignores SIGTERM", async () => {
    const { state, ports } = createWorld([100], [100], (pid, signal, world) => {
      if (signal === "KILL") world.alive.delete(pid);
    });

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
      reclaim: true,
    });

    expect(decision.action).toBe("launch");
    expect(state.signals).toEqual([
      { pid: 100, signal: "TERM" },
      { pid: 100, signal: "KILL" },
    ]);
  });

  it("keeps deferring when even SIGKILL leaves the socket in place", async () => {
    const { ports } = createWorld([100], [100]);

    const decision = await waitForExclusiveObsInstance({
      ...ports,
      ...waitOptions,
      reclaim: true,
    });

    expect(decision).toMatchObject({
      action: "deferred",
      instances: [{ pid: 100, version: "32.0.0" }],
    });
  });

  it("launches anyway when the socket table cannot be read", async () => {
    // 門番の故障で配信が永久に始まらないより、従来どおり起動する方がまし。
    const { ports } = createWorld([], []);
    const failingPorts: ObsSingleInstanceGuardPorts = {
      ...ports,
      readInstances: () => {
        throw new Error("proc is unavailable");
      },
    };

    const decision = await waitForExclusiveObsInstance({
      ...failingPorts,
      ...waitOptions,
    });

    expect(decision.action).toBe("launch");
  });
});

describe("resolveObsSingleInstanceGuardEnv", () => {
  it("keeps the documented defaults", () => {
    expect(resolveObsSingleInstanceGuardEnv({})).toEqual({
      waitBudgetMs: 10_000,
      reclaimGraceMs: 5_000,
      reclaim: false,
    });
  });

  it("honors the environment overrides", () => {
    expect(
      resolveObsSingleInstanceGuardEnv({
        OBS_SINGLE_INSTANCE_WAIT_MS: "2000",
        OBS_SINGLE_INSTANCE_RECLAIM_GRACE_MS: "750",
        OBS_RECLAIM_STALE_INSTANCE: "1",
      }),
    ).toEqual({
      waitBudgetMs: 2_000,
      reclaimGraceMs: 750,
      reclaim: true,
    });
  });

  it("only treats the exact value 1 as reclaim", () => {
    expect(
      resolveObsSingleInstanceGuardEnv({ OBS_RECLAIM_STALE_INSTANCE: "true" })
        .reclaim,
    ).toBe(false);
  });
});
