import { describe, expect, mock, test } from "bun:test";
import type { ProgramReport } from "../lib/domain/program/report";
import {
  createProgramOperationWiring,
  PROGRAM_OPERATION_TICK_MS,
  startProgramOperationTick,
} from "./programOperationWiring";

const makeReport = (overrides: Partial<ProgramReport> = {}): ProgramReport => ({
  id: "r1",
  programId: "p1",
  title: "テスト企画",
  outcome: "completed",
  headline: "「テスト企画」が完了しました",
  details: "経過: 実施 → 振り返り → 完了",
  anomalies: [],
  at: 1,
  ...overrides,
});

describe("createProgramOperationWiring", () => {
  test("wires store and report notifier, publish is bindable", async () => {
    const calls: unknown[] = [];
    const notifierPost = mock(async () => ({ ok: true, status: 204 }));
    const store = {
      load: () => ({ programs: [], completedScheduleActions: [], reports: [] }),
      save: () => {},
    };
    const wiring = createProgramOperationWiring({
      store,
      webhookUrl: "https://discord.com/api/webhooks/1/token",
      log: { info: (...args: unknown[]) => calls.push(args) },
    });

    // publish before bind is a no-op
    wiring.policy.publish?.(undefined);

    let published = 0;
    wiring.bindPublish(() => {
      published += 1;
    });
    wiring.policy.publish?.(undefined);
    expect(published).toBe(1);

    // report logs and notifies
    const originalFetch = globalThis.fetch;
    globalThis.fetch = notifierPost as unknown as typeof fetch;
    try {
      await wiring.policy.report?.(makeReport());
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls.length).toBe(1);
    expect(notifierPost).toHaveBeenCalledTimes(1);
    const [url, init] = notifierPost.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://discord.com/api/webhooks/1/token");
    const body = JSON.parse(String(init.body)) as {
      text: string;
      kind: string;
      summary: string;
      detail: string;
    };
    expect(body.kind).toBe("program-operation");
    expect(body.summary).toContain("テスト企画");
    expect(body.text).toContain("テスト企画");
  });

  test("exposes empty yearly rules until #1792 supplies them", () => {
    const wiring = createProgramOperationWiring({
      store: {
        load: () => ({
          programs: [],
          completedScheduleActions: [],
          reports: [],
        }),
        save: () => {},
      },
    });
    expect(wiring.policy.rules).toEqual([]);
  });
});

describe("startProgramOperationTick", () => {
  test("ticks immediately, schedules interval, and unrefs", async () => {
    const ticks: number[] = [];
    let intervalFn: (() => void) | undefined;
    let intervalMs: number | undefined;
    let unrefCalled = false;
    const timer = {
      unref: () => {
        unrefCalled = true;
      },
    } as unknown as ReturnType<typeof setInterval>;

    const handle = startProgramOperationTick(
      {
        tickProgramOperations: async () => {
          ticks.push(Date.now());
        },
      },
      {
        setIntervalFn: ((fn: () => void, ms: number) => {
          intervalFn = fn;
          intervalMs = ms;
          return timer;
        }) as unknown as typeof setInterval,
        clearIntervalFn: (() => {}) as unknown as typeof clearInterval,
      },
    );

    expect(ticks.length).toBe(1);
    expect(intervalMs).toBe(PROGRAM_OPERATION_TICK_MS);
    expect(unrefCalled).toBe(true);
    expect(typeof intervalFn).toBe("function");

    intervalFn?.();
    // let the async tick settle
    await Promise.resolve();
    await Promise.resolve();
    expect(ticks.length).toBe(2);

    handle.stop();
  });

  test("swallows tick errors and logs warning", async () => {
    const warns: unknown[][] = [];
    await new Promise<void>((resolve) => {
      const handle = startProgramOperationTick(
        {
          tickProgramOperations: async () => {
            throw new Error("boom");
          },
        },
        {
          log: { warn: (...args: unknown[]) => warns.push(args) },
          setIntervalFn: ((fn: () => void) => {
            void fn;
            return 0 as unknown as ReturnType<typeof setInterval>;
          }) as unknown as typeof setInterval,
          clearIntervalFn: (() => {}) as unknown as typeof clearInterval,
        },
      );
      // tick() fires but is async; give it a moment
      setTimeout(() => {
        handle.stop();
        resolve();
      }, 0);
    });
    expect(warns.length).toBeGreaterThanOrEqual(1);
    expect(String(warns[0]?.[0])).toContain(
      "[WARN] program operation tick failed:",
    );
  });
});
