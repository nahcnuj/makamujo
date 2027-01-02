import { afterEach, describe, expect, it } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createEmptyProgramOperationState,
  type ProgramOperationState,
} from "../domain/program/state";
import {
  createProgramOperationFileStore,
  loadProgramOperationState,
  parseProgramOperationState,
  saveProgramOperationState,
} from "./programOperationStore";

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

describe("program operation state persistence", () => {
  it("parses missing or malformed state into an empty state", () => {
    expect(parseProgramOperationState(undefined)).toEqual(
      createEmptyProgramOperationState(),
    );
    expect(parseProgramOperationState("invalid")).toEqual(
      createEmptyProgramOperationState(),
    );
    expect(
      parseProgramOperationState({
        programs: "ignored",
        completedScheduleActions: ["ok", 42, null, "done"],
        reports: "ignored",
      }),
    ).toEqual({
      programs: [],
      completedScheduleActions: ["ok", "done"],
      reports: [],
    });
  });

  it("loads a missing file or corrupt JSON as an empty state", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "nested", "program-operations.json");
    expect(loadProgramOperationState(filePath)).toEqual(
      createEmptyProgramOperationState(),
    );
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, "{broken");
    expect(loadProgramOperationState(filePath)).toEqual(
      createEmptyProgramOperationState(),
    );
  });

  it("round-trips state through the file store atomically", () => {
    const dir = makeTempDir();
    const filePath = join(dir, "nested", "program-operations.json");
    const store = createProgramOperationFileStore(filePath);
    const state: ProgramOperationState = {
      ...createEmptyProgramOperationState(),
      completedScheduleActions: ["annual-test:2026-12-31T12:00:00Z"],
    };

    expect(store.load()).toEqual(createEmptyProgramOperationState());
    saveProgramOperationState(filePath, state);
    expect(store.load()).toEqual(state);
    expect(JSON.parse(readFileSync(filePath, "utf8"))).toEqual(state);
    expect(readdirSync(dir)).toEqual(["nested"]);
    expect(readdirSync(join(dir, "nested"))).toEqual([
      "program-operations.json",
    ]);
  });
});
