import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInMemoryProgramOperationStore } from "../lib/application/programOperationStore";
import {
  DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS,
  isProgramOperationsEnabled,
  resolveProgramOperationsIntervalMs,
  startProgramOperationsFromEnvironment,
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

  it("stays off without starting a timer when disabled", () => {
    const infos: string[] = [];
    const runtime = startProgramOperationsFromEnvironment({
      env: {},
      speak: async () => {},
      publish: () => {},
      log: {
        info: (...args) => infos.push(args.join(" ")),
        log: () => {},
        warn: () => {},
        error: () => {},
      },
    });
    expect(runtime).toBeUndefined();
    expect(infos.join("\n")).toContain("PROGRAM_OPERATIONS_ENABLED=1");
  });

  it("wires the file store when enabled and stops cleanly", () => {
    const dir = mkdtempSync(join(tmpdir(), "program-operations-wiring-"));
    try {
      const runtime = startProgramOperationsFromEnvironment({
        env: { PROGRAM_OPERATIONS_ENABLED: "1" },
        cwd: dir,
        now: () => 1000,
        speak: async () => {},
        publish: () => {},
        intervalMs: 60_000,
        log: {
          info: () => {},
          log: () => {},
          warn: () => {},
          error: () => {},
        },
      });
      expect(runtime).toBeDefined();
      expect(runtime?.service.getState().programs).toEqual([]);
      expect(() => runtime?.stop()).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
