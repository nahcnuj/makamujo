import { describe, expect, it } from "bun:test";
import {
  type AnnualAwardResult,
  type AwardAnnouncement,
  type AwardHistory,
  EMPTY_AWARD_HISTORY,
} from "../lib/domain/buzzword/annualAward";
import type { TokenStat } from "../lib/domain/buzzword/candidates";
import {
  type AnnualAwardPorts,
  type AnnualAwardScheduler,
  type AnnualAwardTimer,
  createAnnualAwardRunner,
  DEFAULT_ANNUAL_AWARD_INTERVAL_MS,
  startAnnualAward,
} from "./annualBuzzwordAward";

const stats: TokenStat[] = [
  { token: "流行語", asToWeight: 12, asFrom: 3 },
  { token: "は", asToWeight: 999, asFrom: 50 },
];

type Harness = {
  ports: AnnualAwardPorts;
  announcements: AwardAnnouncement[];
  saved: AwardHistory[];
  loadCalls: number;
  errors: unknown[];
};

const harness = (
  now: Date,
  initial: AwardHistory = { ...EMPTY_AWARD_HISTORY, years: [] },
): Harness => {
  let history = initial;
  const announcements: AwardAnnouncement[] = [];
  const saved: AwardHistory[] = [];
  const errors: unknown[] = [];
  let loadCalls = 0;
  return {
    announcements,
    saved,
    errors,
    get loadCalls() {
      return loadCalls;
    },
    ports: {
      clock: () => now,
      readTokenStats: () => stats,
      loadHistory: () => {
        loadCalls += 1;
        return history;
      },
      saveHistory: (next) => {
        history = next;
        saved.push(next);
      },
      announce: (announcement) => {
        announcements.push(announcement);
      },
      onError: (error) => {
        errors.push(error);
      },
    },
  };
};

const december = (year: number) => new Date(year, 11, 15);
const january = (year: number) => new Date(year, 0, 15);

describe("createAnnualAwardRunner", () => {
  it("does not read or write anything outside December", async () => {
    const h = harness(january(2026));
    const result = await createAnnualAwardRunner(h.ports).tick();
    expect(result?.changed).toBe(false);
    expect(result?.year).toBeUndefined();
    expect(h.loadCalls).toBe(1);
    expect(h.saved).toEqual([]);
    expect(h.announcements).toEqual([]);
  });

  it("records and announces the December run once", async () => {
    const h = harness(december(2026));
    const runner = createAnnualAwardRunner(h.ports);
    const first: AnnualAwardResult | undefined = await runner.tick();
    expect(first?.changed).toBe(true);
    expect(h.saved).toHaveLength(1);
    expect(h.announcements.map((item) => item.kind)).toEqual([
      "nominees",
      "winner",
    ]);
    expect(h.saved[0]?.years[0]?.winner?.word).toBe("流行語");

    const second = await runner.tick();
    expect(second?.changed).toBe(false);
    expect(h.saved).toHaveLength(1);
    expect(h.announcements).toHaveLength(2);
  });

  it("re-runs for a new year with a different clock while keeping history", async () => {
    let now = december(2026);
    const h = harness(now);
    const ports: AnnualAwardPorts = { ...h.ports, clock: () => now };
    const runner = createAnnualAwardRunner(ports);
    await runner.tick();
    now = december(2027);
    await runner.tick();
    now = december(2028);
    await runner.tick();
    expect(h.saved.map((item) => item.years.map((year) => year.year))).toEqual([
      [2026],
      [2026, 2027],
      [2026, 2027, 2028],
    ]);
    expect(h.announcements).toHaveLength(6);
  });

  it("reports failures through onError without announcing", async () => {
    const h = harness(december(2026));
    const failure = new Error("store unavailable");
    const ports: AnnualAwardPorts = {
      ...h.ports,
      loadHistory: () => {
        throw failure;
      },
    };
    const result = await createAnnualAwardRunner(ports).tick();
    expect(result).toBeUndefined();
    expect(h.errors[0]).toBe(failure);
    expect(h.saved).toEqual([]);
    expect(h.announcements).toEqual([]);
  });

  it("announces in order and awaits async announcements", async () => {
    const h = harness(december(2026));
    const events: string[] = [];
    const ports: AnnualAwardPorts = {
      ...h.ports,
      announce: async (announcement) => {
        await Promise.resolve();
        events.push(`start:${announcement.kind}`);
        events.push(`end:${announcement.kind}`);
      },
    };
    await createAnnualAwardRunner(ports).tick();
    expect(events).toEqual([
      "start:nominees",
      "end:nominees",
      "start:winner",
      "end:winner",
    ]);
  });

  it("does not re-announce a year whose speech failed after saving", async () => {
    const h = harness(december(2026));
    const failure = new Error("tts failed");
    let attempts = 0;
    const ports: AnnualAwardPorts = {
      ...h.ports,
      announce: () => {
        attempts += 1;
        if (attempts === 1) throw failure;
      },
    };
    const runner = createAnnualAwardRunner(ports);
    await runner.tick();
    expect(h.errors[0]).toBe(failure);
    const next = await runner.tick();
    expect(next?.changed).toBe(false);
    expect(attempts).toBe(1);
  });

  it("skips a concurrent tick while one is running", async () => {
    const h = harness(december(2026));
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const ports: AnnualAwardPorts = {
      ...h.ports,
      announce: async () => {
        await gate;
      },
    };
    const runner = createAnnualAwardRunner(ports);
    const first = runner.tick();
    const second = runner.tick();
    expect(await second).toBeUndefined();
    release?.();
    expect((await first)?.changed).toBe(true);
    expect(h.saved).toHaveLength(1);
  });
});

describe("startAnnualAward", () => {
  it("runs once at startup and uses the injected scheduler for later ticks", async () => {
    let tick: (() => void) | undefined;
    let interval = 0;
    let cancelled = false;
    const scheduler: AnnualAwardScheduler = (callback, ms) => {
      tick = callback;
      interval = ms;
      const timer: AnnualAwardTimer = {
        cancel: () => {
          cancelled = true;
        },
      };
      return timer;
    };

    const h = harness(december(2026));
    const started = startAnnualAward(h.ports, { scheduler });
    expect(interval).toBe(DEFAULT_ANNUAL_AWARD_INTERVAL_MS);
    // 起動直後の tick は非同期なので完了を待つ。
    await started.runner.tick();
    expect(h.saved).toHaveLength(1);

    tick?.();
    await started.runner.tick();
    expect(h.announcements).toHaveLength(2);
    started.timer.cancel();
    expect(cancelled).toBe(true);
  });

  it("can skip the immediate run", () => {
    const h = harness(december(2026));
    const started = startAnnualAward(h.ports, {
      scheduler: () => ({ cancel: () => {} }),
      runImmediately: false,
    });
    expect(started.runner).toBeDefined();
    expect(h.saved).toEqual([]);
  });
});
