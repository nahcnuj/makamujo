import {
  createProgramAnnouncement,
  isProgramAnnouncementVisible,
  type ProgramAnnouncement,
} from "../domain/program/announcement";
import {
  APPROVAL_GATE_TARGET,
  type ApprovalGate,
  advanceProgram,
  createProgramRecord,
  findProgramByScheduleKey,
  PROGRAM_PHASE_LABEL,
  type ProgramPhase,
  type ProgramRecord,
  pendingApprovalGate,
  withAnnouncementDraft,
} from "../domain/program/lifecycle";
import {
  createPendingApprovalReport,
  createProgramReport,
  type ProgramReport,
} from "../domain/program/report";
import {
  type DueProgramScheduleAction,
  findDueProgramScheduleActions,
  type ProgramScheduleRule,
} from "../domain/program/schedule";
import {
  appendProgramReport,
  createEmptyProgramOperationState,
  type ProgramOperationState,
  type ProgramOperationStore,
} from "../domain/program/state";

export type ProgramOperationsPolicy = {
  /** MakaMujo asks this when deciding whether to run. Enabled by default. */
  enabled?: () => boolean;
  /** Yearly rules owned by the feature (#1792); this PR ships no rules. */
  rules: readonly ProgramScheduleRule[];
  now?: () => number;
  store?: ProgramOperationStore;
  publish?: (announcement: ProgramAnnouncement | undefined) => void;
  report?: (report: ProgramReport) => void | Promise<void>;
};

export type PendingProgramApproval = {
  programId: string;
  title: string;
  gate: ApprovalGate;
  targetPhase: ProgramPhase;
  headline: string;
  announcementDraft?: { headline: string; speech: string };
};

export type ProgramOperationSnapshot = {
  programs: ProgramRecord[];
  pendingApprovals: PendingProgramApproval[];
  reports: ProgramReport[];
  announcement?: ProgramAnnouncement;
};

const scheduleKeyFor = (action: DueProgramScheduleAction): string =>
  `${action.ruleId}:${action.startAt}`;

const announceDraftFor = (title: string, description: string) => ({
  headline: `まもなく「${title}」が始まります`,
  speech: `まもなく「${title}」を始めます。${description}`,
});

/**
 * Program-operation state owned by MakaMujo.
 *
 * The lifecycle/schedule/report decisions live in `lib/domain/program/` as pure
 * functions; this class owns the mutable record/history and applies those
 * decisions. It is not an application service and is never constructed outside
 * the Agent module.
 */
export class ProgramOperations {
  #policy: ProgramOperationsPolicy | undefined;
  #state: ProgramOperationState = createEmptyProgramOperationState();
  #announcement: ProgramAnnouncement | undefined;
  #ticking = false;
  #speak: (text: string) => Promise<void>;

  constructor(
    policy: ProgramOperationsPolicy | undefined,
    speak: (text: string) => Promise<void>,
  ) {
    this.#policy = policy;
    this.#speak = speak;
    const store = this.#policy?.store;
    if (store !== undefined) {
      try {
        this.#state = store.load();
      } catch {
        // A broken store must not stop the agent; start with an empty state.
      }
    }
  }

  get enabled(): boolean {
    const policy = this.#policy;
    return policy !== undefined && (policy.enabled?.() ?? true);
  }

  async tick(now?: number): Promise<void> {
    const policy = this.#policy;
    if (!this.enabled || policy === undefined) return;
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const at = now ?? this.#now();
      const due = findDueProgramScheduleActions(
        policy.rules,
        at,
        this.#state.completedScheduleActions,
      );
      for (const action of due) {
        await this.#handleScheduleAction(action, at);
        if (!this.#state.completedScheduleActions.includes(action.key)) {
          this.#state = {
            ...this.#state,
            completedScheduleActions: [
              ...this.#state.completedScheduleActions,
              action.key,
            ],
          };
          this.#save();
        }
      }
      this.#notifyPendingApprovals(at);
    } finally {
      this.#ticking = false;
    }
  }

  async approve(programId: string, gate: ApprovalGate): Promise<boolean> {
    if (!this.enabled) return false;
    const program = this.#state.programs.find(
      (candidate) => candidate.id === programId,
    );
    if (program === undefined || pendingApprovalGate(program) !== gate) {
      return false;
    }
    const at = this.#now();
    const result = advanceProgram(program, {
      target: APPROVAL_GATE_TARGET[gate],
      actor: "human",
      at,
      approvalAt: at,
    });
    if (result.kind !== "advanced") return false;
    this.#replaceProgram(program, result.record);
    if (gate === "report") {
      this.#showAnnouncement(undefined);
    }
    this.#save();
    return true;
  }

  async cancel(programId: string, note = "human cancelled"): Promise<boolean> {
    if (!this.enabled) return false;
    const program = this.#state.programs.find(
      (candidate) => candidate.id === programId,
    );
    if (program === undefined || program.phase === "cancelled") return false;
    const result = advanceProgram(program, {
      target: "cancelled",
      actor: "human",
      at: this.#now(),
      note,
    });
    if (result.kind !== "advanced") return false;
    this.#replaceProgram(program, result.record);
    this.#showAnnouncement(undefined);
    this.#save();
    return true;
  }

  getSnapshot(now: number = this.#now()): ProgramOperationSnapshot {
    const pendingApprovals: PendingProgramApproval[] = [];
    for (const program of this.#state.programs) {
      const gate = pendingApprovalGate(program);
      if (gate === undefined) continue;
      const targetPhase = APPROVAL_GATE_TARGET[gate];
      const approval: PendingProgramApproval = {
        programId: program.id,
        title: program.title,
        gate,
        targetPhase,
        headline: `${program.title}：${PROGRAM_PHASE_LABEL[targetPhase]}の承認をお願いします`,
      };
      if (program.announcementDraft !== undefined) {
        approval.announcementDraft = program.announcementDraft;
      }
      pendingApprovals.push(approval);
    }
    const snapshot: ProgramOperationSnapshot = {
      programs: [...this.#state.programs],
      pendingApprovals,
      reports: [...this.#state.reports],
    };
    if (
      this.#announcement !== undefined &&
      isProgramAnnouncementVisible(this.#announcement, now)
    ) {
      snapshot.announcement = this.#announcement;
    }
    return snapshot;
  }

  #notifyPendingApprovals(at: number): void {
    for (const program of this.#state.programs) {
      const gate = pendingApprovalGate(program);
      if (gate === undefined) continue;
      const report = createPendingApprovalReport(program, gate, at);
      if (this.#state.reports.some((entry) => entry.id === report.id)) {
        continue;
      }
      void this.#sendReport(report);
    }
  }

  async #handleScheduleAction(
    action: DueProgramScheduleAction,
    at: number,
  ): Promise<void> {
    const policy = this.#policy;
    const rule = policy?.rules.find(
      (candidate) => candidate.id === action.ruleId,
    );
    if (policy === undefined || rule === undefined) return;
    const scheduleKey = scheduleKeyFor(action);

    if (action.action === "plan") {
      if (findProgramByScheduleKey(this.#state.programs, scheduleKey)) {
        return;
      }
      const record = createProgramRecord({
        id: scheduleKey,
        title: rule.title,
        description: rule.description,
        at,
        scheduleKey,
        scheduledStartAt: action.startAt,
        scheduledEndAt: action.endAt,
      });
      this.#state = {
        ...this.#state,
        programs: [...this.#state.programs, record],
      };
      this.#save();
      return;
    }

    const program = findProgramByScheduleKey(this.#state.programs, scheduleKey);
    if (program === undefined) {
      await this.#sendReport(
        createProgramReport(
          {
            ...createProgramRecord({
              id: scheduleKey,
              title: rule.title,
              description: rule.description,
              at,
            }),
            phase: "cancelled",
          },
          {
            at,
            anomalies: [
              `${action.action} の期限が来ましたが企画が見つかりません`,
            ],
          },
        ),
      );
      return;
    }

    if (program.phase === "completed" || program.phase === "cancelled") {
      return;
    }

    if (action.action === "announce") {
      if (program.approvals.announcement !== undefined) return;
      if (program.phase !== "preparing") {
        await this.#sendReport(
          createProgramReport(program, {
            at,
            anomalies: [
              `告知の下書きを作れませんでした（状態: ${PROGRAM_PHASE_LABEL[program.phase]}）`,
            ],
          }),
        );
        return;
      }
      this.#replaceProgram(
        program,
        withAnnouncementDraft(
          program,
          announceDraftFor(program.title, program.description),
        ),
      );
      this.#save();
      return;
    }

    if (action.action === "start") {
      if (program.phase !== "announced") {
        await this.#sendReport(
          createProgramReport(program, {
            at,
            anomalies: [
              `告知の承認が間に合わず開始できませんでした（状態: ${PROGRAM_PHASE_LABEL[program.phase]}）`,
            ],
          }),
        );
        return;
      }
      const result = advanceProgram(program, {
        target: "running",
        actor: "agent",
        at,
      });
      if (result.kind !== "advanced") {
        await this.#sendReport(
          createProgramReport(program, {
            at,
            anomalies: ["番組の開始に失敗しました"],
          }),
        );
        return;
      }
      this.#replaceProgram(program, result.record);
      this.#save();
      const announcement = createProgramAnnouncement(
        result.record,
        "running",
        at,
      );
      this.#showAnnouncement(announcement);
      if (announcement !== undefined) {
        await this.#speak(announcement.speech);
      }
      return;
    }

    if (program.phase !== "running") {
      await this.#sendReport(
        createProgramReport(program, {
          at,
          anomalies: [
            `終了の期限が来ましたが実施中ではありません（状態: ${PROGRAM_PHASE_LABEL[program.phase]}）`,
          ],
        }),
      );
      return;
    }
    const result = advanceProgram(program, {
      target: "retrospective",
      actor: "agent",
      at,
    });
    if (result.kind !== "advanced") {
      await this.#sendReport(
        createProgramReport(program, {
          at,
          anomalies: ["番組の終了処理に失敗しました"],
        }),
      );
      return;
    }
    this.#replaceProgram(program, result.record);
    this.#save();
    const report = createProgramReport(result.record, { at });
    const announcement = createProgramAnnouncement(
      result.record,
      "retrospective",
      at,
      report.headline,
    );
    this.#showAnnouncement(announcement);
    await this.#sendReport(report);
    if (announcement !== undefined) {
      await this.#speak(announcement.speech);
    }
  }

  #showAnnouncement(announcement: ProgramAnnouncement | undefined): void {
    this.#announcement = announcement;
    const policy = this.#policy;
    if (policy?.publish === undefined) return;
    try {
      policy.publish(announcement);
    } catch {
      // A broken publisher must not stop the agent.
    }
  }

  async #sendReport(report: ProgramReport): Promise<void> {
    this.#state = appendProgramReport(this.#state, report);
    this.#save();
    const policy = this.#policy;
    if (policy?.report === undefined) return;
    try {
      await policy.report(report);
    } catch {
      // Report delivery failures are surfaced by the notifier's own logs.
    }
  }

  #replaceProgram(before: ProgramRecord, after: ProgramRecord): void {
    this.#state = {
      ...this.#state,
      programs: this.#state.programs.map((program) =>
        program.id === before.id ? after : program,
      ),
    };
  }

  #save(): void {
    const policy = this.#policy;
    if (policy?.store === undefined) return;
    try {
      policy.store.save(this.#state);
    } catch {
      // Persistence failure must not stop program progress.
    }
  }

  #now(): number {
    return this.#policy?.now?.() ?? Date.now();
  }
}
