import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  createEmptyProgramOperationState,
  type ProgramOperationState,
  type ProgramOperationStore,
} from "../domain/program/state";

export const PROGRAM_OPERATION_STATE_BASENAME = "program-operations.json";

export const parseProgramOperationState = (
  raw: unknown,
): ProgramOperationState => {
  const record =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : undefined;
  if (record === undefined) return createEmptyProgramOperationState();
  const programs = Array.isArray(record.programs) ? record.programs : [];
  const completedScheduleActions = Array.isArray(
    record.completedScheduleActions,
  )
    ? record.completedScheduleActions.filter(
        (value): value is string => typeof value === "string",
      )
    : [];
  const reports = Array.isArray(record.reports) ? record.reports : [];
  return {
    programs: programs as ProgramOperationState["programs"],
    completedScheduleActions,
    reports: reports as ProgramOperationState["reports"],
  };
};

export const loadProgramOperationState = (
  filePath: string,
): ProgramOperationState => {
  if (!existsSync(filePath)) return createEmptyProgramOperationState();
  try {
    return parseProgramOperationState(
      JSON.parse(readFileSync(filePath, "utf8")),
    );
  } catch (err) {
    console.warn(
      "[WARN] failed to read program operation state, starting fresh:",
      err instanceof Error ? err.message : String(err),
    );
    return createEmptyProgramOperationState();
  }
};

export const saveProgramOperationState = (
  filePath: string,
  state: ProgramOperationState,
): void => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, JSON.stringify(state), "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath);
    } catch {}
    throw err;
  }
};

export const createProgramOperationFileStore = (
  filePath: string,
): ProgramOperationStore => ({
  load: () => loadProgramOperationState(filePath),
  save: (state) => saveProgramOperationState(filePath, state),
});
