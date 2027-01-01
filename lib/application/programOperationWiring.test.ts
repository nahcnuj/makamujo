import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgramRecord } from "../domain/program/lifecycle";
import { createProgramReport } from "../domain/program/report";
import {
  createEmptyProgramOperationState,
  type ProgramOperationStore,
} from "../domain/program/state";
import { createProgramOperationWiring } from "./programOperationWiring";

const tempDirs: string[] = [];
const makeTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "program-operations-"));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("createProgramOperationWiring", () => {
  it("wires injected test doubles without touching real infrastructure", async () => {
    const storeState = { current: createEmptyProgramOperationState() };
    const store: ProgramOperationStore = {
      load: () => storeState.current,
      save: (next) => {
        storeState.current = next;
      },
    };
    const notices: Array<{
      kind: string;
      summary: string;
      detail: string;
      detectedAtMs: number;
    }> = [];
    const infoLogs: unknown[][] = [];
    const published: Array<unknown> = [];
    const wiring = createProgramOperationWiring({
      store,
      now: () => 1_700_000_000_000,
      log: {
        info: (...args) => {
          infoLogs.push(args);
        },
      },
      notify: async (alert) => {
        notices.push(alert);
      },
    });

    expect(wiring.policy.store).toBe(store);
    expect(wiring.policy.now?.()).toBe(1_700_000_000_000);
    expect(wiring.policy.rules).toEqual([]);

    wiring.policy.publish?.(undefined);
    expect(published).toHaveLength(0);
    wiring.bindPublish(() => {
      published.push("published");
    });
    wiring.policy.publish?.(undefined);
    expect(published).toEqual(["published"]);

    const record = {
      ...createProgramRecord({
        id: "program-1",
        title: "年末企画",
        description: "みんなで振り返る",
        at: 1,
      }),
      phase: "retrospective" as const,
    };
    const report = createProgramReport(record, {
      at: 1_700_000_000_000,
      anomalies: ["開始が遅れました"],
    });
    await wiring.policy.report?.(report);
    expect(infoLogs).toHaveLength(1);
    expect(notices).toHaveLength(1);
    expect(notices[0]?.kind).toBe("program-operation");
    expect(notices[0]?.summary).toBe(report.headline);
    expect(notices[0]?.detail).toContain("開始が遅れました");
    expect(notices[0]?.detectedAtMs).toBe(1_700_000_000_000);
  });

  it("uses the var/ state file under cwd by default", () => {
    const cwd = makeTempDir();
    const wiring = createProgramOperationWiring({ cwd });
    const filePath = join(cwd, "var", "program-operations.json");
    expect(existsSync(filePath)).toBe(false);
    wiring.policy.store?.save(createEmptyProgramOperationState());
    expect(existsSync(filePath)).toBe(true);
  });
});
