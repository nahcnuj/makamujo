import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgramRecord } from "../domain/program/lifecycle";
import {
  createEmptyProgramOperationState,
  createFileProgramOperationStore,
  loadProgramOperationState,
  PROGRAM_OPERATION_STATE_BASENAME,
  parseProgramOperationState,
  saveProgramOperationState,
} from "./programOperationStore";

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "program-operations-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("programOperationStore", () => {
  it("names the persisted state", () => {
    expect(PROGRAM_OPERATION_STATE_BASENAME).toBe("program-operations.json");
  });

  it("starts fresh when the file is missing", () => {
    expect(loadProgramOperationState(join(dir, "missing.json"))).toEqual(
      createEmptyProgramOperationState(),
    );
  });

  it("round-trips programs, completed actions and reports", () => {
    const path = join(dir, "nested", PROGRAM_OPERATION_STATE_BASENAME);
    const program = createProgramRecord({
      id: "program-1",
      title: "年末流行語大賞",
      description: "定例",
      at: 1_000,
      scheduleKey: "yearly:1",
    });
    const state = {
      programs: [program],
      completedScheduleActions: ["plan:yearly-buzzword:1"],
      reports: [
        {
          id: "report-1",
          programId: program.id,
          title: program.title,
          outcome: "completed" as const,
          headline: "完了",
          details: "経過: ...",
          anomalies: [],
          at: 2_000,
        },
      ],
    };
    saveProgramOperationState(path, state);
    expect(loadProgramOperationState(path)).toEqual(state);
    expect(readdirSync(join(dir, "nested"))).toEqual([
      PROGRAM_OPERATION_STATE_BASENAME,
    ]);
  });

  it("drops only the broken entries of a corrupt state", () => {
    const parsed = parseProgramOperationState({
      programs: [
        { id: "valid", title: "企画", phase: "running", history: [] },
        { id: "broken", title: "企画", phase: "unknown" },
        null,
      ],
      completedScheduleActions: ["plan:1", 12],
      reports: [
        { id: "r", programId: "valid", title: "企画", headline: "結果" },
      ],
    });
    expect(parsed.programs.map((program) => program.id)).toEqual(["valid"]);
    expect(parsed.completedScheduleActions).toEqual(["plan:1"]);
    expect(parsed.reports).toHaveLength(1);
  });

  it("warns and starts fresh when JSON cannot be parsed", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = join(dir, PROGRAM_OPERATION_STATE_BASENAME);
      writeFileSync(path, "{not json");
      expect(loadProgramOperationState(path)).toEqual(
        createEmptyProgramOperationState(),
      );
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("exposes an in-memory store for test doubles", () => {
    const store = createFileProgramOperationStore(
      join(dir, PROGRAM_OPERATION_STATE_BASENAME),
    );
    const state = createEmptyProgramOperationState();
    state.programs.push(
      createProgramRecord({ id: "p", title: "t", description: "", at: 1 }),
    );
    store.save(state);
    expect(store.load().programs[0]?.id).toBe("p");
    expect(
      readFileSync(join(dir, PROGRAM_OPERATION_STATE_BASENAME), "utf8"),
    ).toContain('"id": "p"');
  });
});
