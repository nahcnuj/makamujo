/**
 * 番組運営のアプリケーションサービス。スケジュールの期限を企画の状態へ落とし、
 * 承認ゲート・発話・配信画面・報告の各ポートを組み合わせる。
 * 時刻・永続化・発話・報告はすべて差し替え可能で、CI は実外部依存なしで検証する。
 */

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
  createEmptyProgramOperationState,
  type ProgramOperationState,
  type ProgramOperationStore,
} from "./programOperationStore";

/** 報告は直近だけを残す。長期運用で state が際限なく増えないようにする。 */
export const PROGRAM_REPORT_HISTORY_LIMIT = 100;

export type ProgramOperationPorts = {
  rules: readonly ProgramScheduleRule[];
  now: () => number;
  store: ProgramOperationStore;
  /** 既存の発話キュー（TTS + 字幕 + SSE）へつなぐ口。 */
  speak: (text: string) => Promise<void>;
  /** 配信画面の公開ペイロードへ発表を渡す口。undefined で非表示。 */
  publish: (announcement: ProgramAnnouncement | undefined) => void;
  /** 結果・異常の報告口（ログ / issue 作成など）。 */
  report: (report: ProgramReport) => void | Promise<void>;
  log?: Pick<Console, "log" | "warn">;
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

export class ProgramOperationsService {
  readonly #ports: ProgramOperationPorts;
  readonly #log: Pick<Console, "log" | "warn">;
  #state: ProgramOperationState;
  #announcement: ProgramAnnouncement | undefined;
  #ticking = false;

  constructor(ports: ProgramOperationPorts) {
    this.#ports = ports;
    this.#log = ports.log ?? console;
    this.#state = createEmptyProgramOperationState();
    try {
      this.#state = ports.store.load();
    } catch (err) {
      this.#log.warn(
        "[WARN] failed to load program operation state, starting fresh:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  getState(): ProgramOperationState {
    return this.#state;
  }

  getSnapshot(now: number = this.#ports.now()): ProgramOperationSnapshot {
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

  /** スケジュールを確認し、期限が来た行動を順に処理する。二重 tick は無視する。 */
  async tick(): Promise<void> {
    if (this.#ticking) return;
    this.#ticking = true;
    try {
      const due = findDueProgramScheduleActions(
        this.#ports.rules,
        this.#ports.now(),
        this.#state.completedScheduleActions,
      );
      for (const action of due) {
        await this.#handleScheduleAction(action);
        if (!this.#state.completedScheduleActions.includes(action.key)) {
          this.#state.completedScheduleActions.push(action.key);
          this.#ports.store.save(this.#state);
        }
      }
      // ゲートで止まっている企画は、次の周期でも同じ報告を出さないようにする。
      this.#notifyPendingApprovals();
    } finally {
      this.#ticking = false;
    }
  }

  async #handleScheduleAction(action: DueProgramScheduleAction): Promise<void> {
    const now = this.#ports.now();
    const rule = this.#ports.rules.find(
      (candidate) => candidate.id === action.ruleId,
    );
    if (rule === undefined) return;
    const scheduleKey = scheduleKeyFor(action);

    if (action.action === "plan") {
      const record = createProgramRecord({
        id: scheduleKey,
        title: rule.title,
        description: rule.description,
        at: now,
        scheduleKey,
        scheduledStartAt: action.startAt,
        scheduledEndAt: action.endAt,
      });
      this.#state.programs.push(record);
      this.#ports.store.save(this.#state);
      this.#log.log(
        `[INFO] program plan created: ${record.id} (${record.title})`,
      );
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
              at: now,
            }),
            phase: "cancelled",
          },
          {
            at: now,
            anomalies: [
              `${action.action} の期限が来ましたが企画が見つかりません`,
            ],
          },
        ),
      );
      return;
    }

    // 完了・中止は終端状態。その後の期限は意図された操作なので異常にしない。
    if (program.phase === "completed" || program.phase === "cancelled") {
      return;
    }

    if (action.action === "announce") {
      // 告知を早めに承認した場合は下書き不要。期限が来ても何もしない。
      if (program.approvals.announcement !== undefined) return;
      if (program.phase !== "preparing") {
        await this.#sendReport(
          createProgramReport(program, {
            at: now,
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
      this.#ports.store.save(this.#state);
      this.#log.log(`[INFO] program announcement draft ready: ${program.id}`);
      return;
    }

    if (action.action === "start") {
      if (program.phase !== "announced") {
        await this.#sendReport(
          createProgramReport(program, {
            at: now,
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
        at: now,
      });
      if (result.kind !== "advanced") {
        await this.#sendReport(
          createProgramReport(program, {
            at: now,
            anomalies: ["番組の開始に失敗しました"],
          }),
        );
        return;
      }
      this.#replaceProgram(program, result.record);
      const announcement = createProgramAnnouncement(
        result.record,
        "running",
        now,
      );
      this.#showAnnouncement(announcement);
      this.#ports.store.save(this.#state);
      if (announcement !== undefined) {
        await this.#speak(announcement.speech, program, now);
      }
      return;
    }

    if (program.phase !== "running") {
      await this.#sendReport(
        createProgramReport(program, {
          at: now,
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
      at: now,
    });
    if (result.kind !== "advanced") {
      await this.#sendReport(
        createProgramReport(program, {
          at: now,
          anomalies: ["番組の終了処理に失敗しました"],
        }),
      );
      return;
    }
    this.#replaceProgram(program, result.record);
    const report = createProgramReport(result.record, { at: now });
    const announcement = createProgramAnnouncement(
      result.record,
      "retrospective",
      now,
      report.headline,
    );
    this.#showAnnouncement(announcement);
    this.#ports.store.save(this.#state);
    await this.#sendReport(report);
    if (announcement !== undefined) {
      await this.#speak(announcement.speech, program, now);
    }
  }

  /** 人間が承認ゲートを開ける。対象のゲートが保留中でなければ何もしない。 */
  async approve(programId: string, gate: ApprovalGate): Promise<boolean> {
    const index = this.#state.programs.findIndex(
      (program) => program.id === programId,
    );
    const program = this.#state.programs[index];
    if (program === undefined || pendingApprovalGate(program) !== gate) {
      return false;
    }
    const at = this.#ports.now();
    const result = advanceProgram(program, {
      target: APPROVAL_GATE_TARGET[gate],
      actor: "human",
      at,
      approvalAt: at,
    });
    if (result.kind !== "advanced") return false;
    this.#state.programs[index] = result.record;
    if (gate === "report") {
      this.#showAnnouncement(undefined);
    }
    this.#ports.store.save(this.#state);
    this.#log.log(`[INFO] program approved: ${program.id} (${gate})`);
    return true;
  }

  /** ゲートを通さず中止する（人間的判断が必要なときの逃げ道）。 */
  async cancel(programId: string, note = "human cancelled"): Promise<boolean> {
    const index = this.#state.programs.findIndex(
      (program) => program.id === programId,
    );
    const program = this.#state.programs[index];
    if (program === undefined || program.phase === "cancelled") return false;
    const result = advanceProgram(program, {
      target: "cancelled",
      actor: "human",
      at: this.#ports.now(),
      note,
    });
    if (result.kind !== "advanced") return false;
    this.#state.programs[index] = result.record;
    this.#showAnnouncement(undefined);
    this.#ports.store.save(this.#state);
    return true;
  }

  #replaceProgram(previous: ProgramRecord, next: ProgramRecord): void {
    const index = this.#state.programs.findIndex(
      (program) => program.id === previous.id,
    );
    if (index >= 0) {
      this.#state.programs[index] = next;
    }
  }

  /**
   * ゲートで止まっている企画は、人間への通知として報告する。
   * `id` が呼び出しごとに変わらないので、同じ企画の待機は一度だけ出る。
   */
  #notifyPendingApprovals(): void {
    for (const program of this.#state.programs) {
      const gate = pendingApprovalGate(program);
      if (gate === undefined) continue;
      const report = createPendingApprovalReport(
        program,
        gate,
        this.#ports.now(),
      );
      // 同じ id の報告は一度しか出さない。
      if (this.#state.reports.some((entry) => entry.id === report.id)) {
        continue;
      }
      void this.#sendReport(report);
    }
  }

  #showAnnouncement(announcement: ProgramAnnouncement | undefined): void {
    this.#announcement = announcement;
    this.#ports.publish(announcement);
  }

  async #speak(
    text: string,
    program: ProgramRecord,
    now: number,
  ): Promise<void> {
    try {
      await this.#ports.speak(text);
    } catch (err) {
      this.#log.warn(
        `[WARN] program speech failed: ${program.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      await this.#sendReport(
        createProgramReport(program, {
          at: now,
          anomalies: ["発話に失敗しました"],
        }),
      );
    }
  }

  async #sendReport(report: ProgramReport): Promise<void> {
    if (!this.#state.reports.some((entry) => entry.id === report.id)) {
      this.#state.reports.unshift(report);
      this.#state.reports = this.#state.reports.slice(
        0,
        PROGRAM_REPORT_HISTORY_LIMIT,
      );
      this.#ports.store.save(this.#state);
    }
    try {
      await this.#ports.report(report);
    } catch (err) {
      this.#log.warn(
        `[WARN] program report failed: ${report.programId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
