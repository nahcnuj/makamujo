import { describe, expect, it } from "bun:test";
import { createInMemoryProgramOperationStore } from "../lib/application/programOperationStore";
import {
  DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS,
  isProgramOperationsEnabled,
  resolveProgramOperationsIntervalMs,
  startProgramOperationsRuntime,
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
