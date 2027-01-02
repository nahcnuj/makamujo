/**
 * エージェントが主体となって進める番組企画のライフサイクル。
 *
 * 立案 → 準備 → 告知 → 実施 → 振り返り → 完了。人間の確認が必要な場所だけを
 * ゲートにし、それ以外はエージェントが自律して進める。状態遷移は純関数で、
 * 永続化・発話・画面表示・報告はアプリケーション層のポートへ委譲する。
 */

export type ProgramPhase =
  | "planning"
  | "preparing"
  | "announced"
  | "running"
  | "retrospective"
  | "completed"
  | "cancelled";

export type ProgramActor = "agent" | "human";

export const APPROVAL_GATES = ["plan", "announcement", "report"] as const;

export type ApprovalGate = (typeof APPROVAL_GATES)[number];

export type ProgramHistoryEntry = {
  at: number;
  from?: ProgramPhase;
  to: ProgramPhase;
  actor: ProgramActor;
  note?: string;
};

export type ProgramAnnouncementDraft = {
  headline: string;
  speech: string;
};

export type ProgramRecord = {
  id: string;
  title: string;
  description: string;
  phase: ProgramPhase;
  /** スケジュールから作られた企画だけが持つ（例: `yearly:2026-12-31T12:00:00.000Z`）。 */
  scheduleKey?: string;
  scheduledStartAt?: number;
  scheduledEndAt?: number;
  /** 告知ゲートの承認前にエージェントが下書きを作る。 */
  announcementDraft?: ProgramAnnouncementDraft;
  approvals: Partial<Record<ApprovalGate, number>>;
  history: ProgramHistoryEntry[];
};

export type CreateProgramInput = {
  id: string;
  title: string;
  description: string;
  at: number;
  scheduleKey?: string;
  scheduledStartAt?: number;
  scheduledEndAt?: number;
};

/** 各状態から進めることのできる状態。端末状態からは出られない。 */
export const PROGRAM_TRANSITIONS: Record<
  ProgramPhase,
  readonly ProgramPhase[]
> = {
  planning: ["preparing", "cancelled"],
  preparing: ["announced", "cancelled"],
  announced: ["running", "cancelled"],
  running: ["retrospective"],
  retrospective: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

/** ゲートを通過した時刻を記録する。承認は人間の操作でのみ入る。 */
export const APPROVAL_GATE_TARGET: Record<ApprovalGate, ProgramPhase> = {
  plan: "preparing",
  announcement: "announced",
  report: "completed",
};

/** 遷移先のフェーズを開けるために必要なゲート。 */
export const TARGET_PHASE_APPROVAL_GATE: Partial<
  Record<ProgramPhase, ApprovalGate>
> = {
  preparing: "plan",
  announced: "announcement",
  completed: "report",
};

/** 現在のフェーズから次へ進むために開ける必要のあるゲート。 */
export const PENDING_APPROVAL_GATE: Partial<
  Record<ProgramPhase, ApprovalGate>
> = {
  planning: "plan",
  preparing: "announcement",
  retrospective: "report",
};

export const PROGRAM_PHASE_LABEL: Record<ProgramPhase, string> = {
  planning: "立案",
  preparing: "準備",
  announced: "告知済み",
  running: "実施中",
  retrospective: "振り返り",
  completed: "完了",
  cancelled: "中止",
};

export const createProgramRecord = (
  input: CreateProgramInput,
): ProgramRecord => {
  const record: ProgramRecord = {
    id: input.id,
    title: input.title.trim(),
    description: input.description.trim(),
    phase: "planning",
    approvals: {},
    history: [{ at: input.at, to: "planning", actor: "agent" }],
  };
  if (input.scheduleKey !== undefined) {
    record.scheduleKey = input.scheduleKey;
  }
  if (input.scheduledStartAt !== undefined) {
    record.scheduledStartAt = input.scheduledStartAt;
  }
  if (input.scheduledEndAt !== undefined) {
    record.scheduledEndAt = input.scheduledEndAt;
  }
  return record;
};

export const isTerminalProgramPhase = (phase: ProgramPhase): boolean =>
  PROGRAM_TRANSITIONS[phase].length === 0;

/** 今、人間が確認すべきゲート。フェーズから導出する（別途の pending 状態は持たない）。 */
export const pendingApprovalGate = (
  record: ProgramRecord,
): ApprovalGate | undefined => {
  const gate = PENDING_APPROVAL_GATE[record.phase];
  return gate !== undefined && record.approvals[gate] === undefined
    ? gate
    : undefined;
};

export type AdvanceProgramInput = {
  target: ProgramPhase;
  actor: ProgramActor;
  at: number;
  /** 人間がゲートを通過した時刻。actor=`human` のゲート遷移では必須。 */
  approvalAt?: number;
  note?: string;
};

export type AdvanceProgramResult =
  | { kind: "advanced"; record: ProgramRecord }
  | { kind: "approvalRequired"; gate: ApprovalGate }
  | {
      kind: "invalid";
      reason: "samePhase" | "forbiddenTransition" | "approvalMissing";
    };

/**
 * 状態を進める。エージェントはゲートを通過できない。人間のみが
 * `approvalAt` を添えてゲートを開ける。受理したときだけ時刻と履歴を残す。
 */
export const advanceProgram = (
  record: ProgramRecord,
  input: AdvanceProgramInput,
): AdvanceProgramResult => {
  if (record.phase === input.target) {
    return { kind: "invalid", reason: "samePhase" };
  }
  if (!PROGRAM_TRANSITIONS[record.phase].includes(input.target)) {
    return { kind: "invalid", reason: "forbiddenTransition" };
  }

  const gate = TARGET_PHASE_APPROVAL_GATE[input.target];
  if (gate !== undefined && input.actor === "agent") {
    return { kind: "approvalRequired", gate };
  }
  if (
    gate !== undefined &&
    (input.actor !== "human" ||
      input.approvalAt === undefined ||
      !Number.isFinite(input.approvalAt))
  ) {
    return { kind: "invalid", reason: "approvalMissing" };
  }

  const historyEntry: ProgramHistoryEntry = {
    at: input.at,
    from: record.phase,
    to: input.target,
    actor: input.actor,
  };
  if (input.note !== undefined) {
    historyEntry.note = input.note;
  }

  const approvals = { ...record.approvals };
  if (gate !== undefined && input.approvalAt !== undefined) {
    approvals[gate] = input.approvalAt;
  }
  const next: ProgramRecord = {
    ...record,
    phase: input.target,
    approvals,
    history: [...record.history, historyEntry],
  };
  if (input.target === "completed" || input.target === "cancelled") {
    delete next.announcementDraft;
  }
  return { kind: "advanced", record: next };
};

/** 告知ゲート用の下書きを記録する。下書きは承認されるまで配信画面へ出さない。 */
export const withAnnouncementDraft = (
  record: ProgramRecord,
  draft: ProgramAnnouncementDraft,
): ProgramRecord => ({ ...record, announcementDraft: draft });

/** 指定スケジュールの企画を探す（新しいものを優先）。 */
export const findProgramByScheduleKey = (
  programs: readonly ProgramRecord[],
  scheduleKey: string,
): ProgramRecord | undefined =>
  programs.filter((program) => program.scheduleKey === scheduleKey).at(-1);
