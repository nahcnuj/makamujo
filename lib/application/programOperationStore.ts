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
  APPROVAL_GATES,
  PROGRAM_TRANSITIONS,
  type ProgramHistoryEntry,
  type ProgramPhase,
  type ProgramRecord,
} from "../domain/program/lifecycle";
import type { ProgramReport } from "../domain/program/report";

export const PROGRAM_OPERATION_STATE_BASENAME = "program-operations.json";

export type ProgramOperationState = {
  programs: ProgramRecord[];
  /** スケジュールの行動を一度だけ処理するための key。 */
  completedScheduleActions: string[];
  reports: ProgramReport[];
};

export const createEmptyProgramOperationState = (): ProgramOperationState => ({
  programs: [],
  completedScheduleActions: [],
  reports: [],
});

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;

const asString = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 ? value : undefined;

const asNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const isProgramPhase = (value: unknown): value is ProgramPhase =>
  typeof value === "string" && value in PROGRAM_TRANSITIONS;

const parseHistory = (value: unknown): ProgramHistoryEntry[] => {
  if (!Array.isArray(value)) return [];
  const entries: ProgramHistoryEntry[] = [];
  for (const raw of value) {
    const record = asRecord(raw);
    const at = asNumber(record?.at);
    const to = record?.to;
    if (record === undefined || at === undefined || !isProgramPhase(to)) {
      continue;
    }
    const entry: ProgramHistoryEntry = { at, to, actor: "agent" };
    if (record.actor === "human") {
      entry.actor = "human";
    }
    const from = record.from;
    if (isProgramPhase(from)) {
      entry.from = from;
    }
    const note = asString(record.note);
    if (note !== undefined) {
      entry.note = note;
    }
    entries.push(entry);
  }
  return entries;
};

const parseProgram = (raw: unknown): ProgramRecord | undefined => {
  const record = asRecord(raw);
  const id = asString(record?.id);
  const title = asString(record?.title);
  const phase = record?.phase;
  if (
    record === undefined ||
    id === undefined ||
    title === undefined ||
    !isProgramPhase(phase)
  ) {
    return undefined;
  }
  const program: ProgramRecord = {
    id,
    title,
    description: asString(record.description) ?? "",
    phase,
    approvals: {},
    history: parseHistory(record.history),
  };
  const approvals = asRecord(record.approvals);
  for (const gate of APPROVAL_GATES) {
    const at = asNumber(approvals?.[gate]);
    if (at !== undefined) {
      program.approvals[gate] = at;
    }
  }
  const scheduleKey = asString(record.scheduleKey);
  if (scheduleKey !== undefined) program.scheduleKey = scheduleKey;
  const scheduledStartAt = asNumber(record.scheduledStartAt);
  if (scheduledStartAt !== undefined) {
    program.scheduledStartAt = scheduledStartAt;
  }
  const scheduledEndAt = asNumber(record.scheduledEndAt);
  if (scheduledEndAt !== undefined) program.scheduledEndAt = scheduledEndAt;
  const draft = asRecord(record.announcementDraft);
  const headline = asString(draft?.headline);
  const speech = asString(draft?.speech);
  if (draft !== undefined && headline !== undefined && speech !== undefined) {
    program.announcementDraft = { headline, speech };
  }
  return program;
};

const parseReport = (raw: unknown): ProgramReport | undefined => {
  const record = asRecord(raw);
  const id = asString(record?.id);
  const programId = asString(record?.programId);
  const title = asString(record?.title);
  const headline = asString(record?.headline);
  if (
    record === undefined ||
    id === undefined ||
    programId === undefined ||
    title === undefined ||
    headline === undefined
  ) {
    return undefined;
  }
  const anomalies = Array.isArray(record.anomalies)
    ? record.anomalies.filter(
        (value): value is string =>
          typeof value === "string" && value.length > 0,
      )
    : [];
  return {
    id,
    programId,
    title,
    outcome:
      record.outcome === "needsAttention" ? "needsAttention" : "completed",
    headline,
    details: asString(record.details) ?? "",
    anomalies,
    at: asNumber(record.at) ?? 0,
  };
};

/**
 * Coerce arbitrary (possibly corrupt) parsed JSON into a usable state.
 * Broken entries are dropped rather than crashing startup; the rest survives.
 */
export const parseProgramOperationState = (
  raw: unknown,
): ProgramOperationState => {
  const record = asRecord(raw);
  if (record === undefined) return createEmptyProgramOperationState();
  return {
    programs: Array.isArray(record.programs)
      ? record.programs
          .map(parseProgram)
          .filter((program): program is ProgramRecord => program !== undefined)
      : [],
    completedScheduleActions: Array.isArray(record.completedScheduleActions)
      ? record.completedScheduleActions.filter(
          (value): value is string => typeof value === "string",
        )
      : [],
    reports: Array.isArray(record.reports)
      ? record.reports
          .map(parseReport)
          .filter((report): report is ProgramReport => report !== undefined)
      : [],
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
      "[WARN] failed to read the program operation state, starting fresh:",
      err instanceof Error ? err.message : String(err),
    );
    return createEmptyProgramOperationState();
  }
};

/** Atomic replace: readers never see a partially written state. */
export const saveProgramOperationState = (
  filePath: string,
  state: ProgramOperationState,
): void => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // The temp file may never have been created; cleanup is best-effort.
    }
    console.warn(
      "[WARN] failed to persist the program operation state:",
      err instanceof Error ? err.message : String(err),
    );
  }
};

/** 外部依存（ファイル）をテストで差し替えるための port。 */
export type ProgramOperationStore = {
  load: () => ProgramOperationState;
  save: (state: ProgramOperationState) => void;
};

export const createFileProgramOperationStore = (
  filePath: string,
): ProgramOperationStore => ({
  load: () => loadProgramOperationState(filePath),
  save: (state) => saveProgramOperationState(filePath, state),
});

export const createInMemoryProgramOperationStore = (
  initial: ProgramOperationState = createEmptyProgramOperationState(),
): ProgramOperationStore => {
  let state = initial;
  return {
    load: () => state,
    save: (next) => {
      state = next;
    },
  };
};
