import { describe, expect, it } from "bun:test";
import { createInMemoryProgramOperationStore } from "../lib/application/programOperationStore";
import {
  DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS,
  isProgramOperationsEnabled,
  resolveProgramOperationsIntervalMs,
  startProgramOperationsRuntime,
  YEARLY_BUZZWORD_AWARD_RULE,
} from "./programOperationsRuntime";

describe("programOperationsRuntime", () => {
  it("is opt-in and keeps a sane default interval", () => {
    expect(isProgramOperationsEnabled({})).toBe(false);
    expect(
      isProgramOperationsEnabled({ PROGRAM_OPERATIONS_ENABLED: "1" }),
    ).toBe(true);
    expect(resolveProgramOperationsIntervalMs({})).toBe(
      DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS,
    );
    expect(
      resolveProgramOperationsIntervalMs({
        PROGRAM_OPERATIONS_CHECK_INTERVAL_MS: "1500",
      }),
    ).toBe(1500);
    expect(
      resolveProgramOperationsIntervalMs({
        PROGRAM_OPERATIONS_CHECK_INTERVAL_MS: "0",
      }),
    ).toBe(DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS);
  });

  it("defines the year-end recurring plan in JST", () => {
    expect(YEARLY_BUZZWORD_AWARD_RULE).toMatchObject({
      id: "yearly-buzzword-award",
      month: 12,
      day: 31,
      hour: 21,
      minute: 0,
      durationMinutes: 30,
    });
  });

  it("ticks immediately and stops cleanly without a real browser or filesystem", () => {
    const runtime = startProgramOperationsRuntime(
      {
        rules: [],
        now: () => 0,
        store: createInMemoryProgramOperationStore(),
        speak: async () => {},
        publish: () => {},
        report: () => {},
        log: { log: () => {}, warn: () => {} },
      },
      60_000,
    );
    expect(runtime.service.getState().programs).toEqual([]);
    expect(() => runtime.stop()).not.toThrow();
  });
});
