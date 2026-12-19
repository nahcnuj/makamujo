import type { AgentComment } from "automated-gameplay-transmitter";
import { AgentSession } from "../application/AgentSession";
import { CommentApplicationService } from "../application/CommentApplicationService";
import { GameplayApplicationService } from "../application/GameplayApplicationService";
import { type SpeechEvent, SpeechQueue } from "../application/SpeechQueue";
import { StreamApplicationService } from "../application/StreamApplicationService";
import type { StreamBaseline } from "../application/streamBaselineStore";
import type { TalkModelGenerateResult as AppTalkModelGenerateResult } from "../application/types";
import { evaluateSpeechable } from "../domain/broadcasting/SilencePolicy";
import { pickRandomFrom, segmentWords } from "../domain/comments/TopicPicker";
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

export const SILENCE_THRESHOLD_MS = 5 * 60 * 1_000; // 5 minutes

/**
 * Ports and rules injected into MakaMujo. The agent itself decides whether
 * program operations are enabled and owns every program record; no runtime is
 * created in `index.ts` and no environment variable is added.
 */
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

export type MakaMujoOptions = {
  /** Restored comment-tracking state (survives process restarts). */
  baseline?: StreamBaseline;
  /** Persist callback fired whenever the baseline changes. */
  onBaselineChange?: (baseline: StreamBaseline) => void;
  /** Optional program-operation ports. Absence disables the feature. */
  programOperationsPolicy?: ProgramOperationsPolicy;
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
 * MakaMujo is the core agent of this project.
 *
 * It owns the agent session, speech queue, and the top-level decisions for
 * comments, stream state, and gameplay. Domain rules stay in `lib/domain/` as
 * pure functions; application services/ports handle side effects behind this
 * core. New behavior should be owned here rather than scattered across
 * unrelated application-side entry points.
 *
 * Program operations follow the same rule: the program records, their
 * lifecycle state, and the progress decisions are owned here (see the
 * `#programOperations` field and the program operation methods). Application
 * side must not own or advance them.
 */
export class MakaMujo {
  #talkModel: TalkModel;
  #session: AgentSession;
  #speechQueue: SpeechQueue;
  #comments: CommentApplicationService;
  #stream: StreamApplicationService;
  #gameplay: GameplayApplicationService;
  #gameStateChangeListeners: Array<() => void> = [];
  /**
   * Pending Markov start tokens for the next spontaneous turn.
   * Empty → generate("") (legacy random seed).
   */
  #nextStart: string[] = [];
  /** In-process set of news lines already learned (at most once). */
  #learnedNewsLines = new Set<string>();
  /** Latest news lines from sight (for spontaneous topic). */
  #currentNewsLines: string[] = [];
  /**
   * Program record ownership and progress judgment are held here, never in
   * an application service.
   */
  #programOperationsPolicy: ProgramOperationsPolicy | undefined;
  /** Program records, history, and schedule progress are owned here. */
  #programOperations: ProgramOperationState;
  #programAnnouncement: ProgramAnnouncement | undefined;
  #programTicking = false;

  /** Construct an empty agent with no restored baseline. */
  static empty(
    talkModel: TalkModel,
    tts: TTS,
    options: Omit<MakaMujoOptions, "baseline"> = {},
  ): MakaMujo {
    return new MakaMujo(talkModel, tts, options);
  }

  /** Construct an agent restored from a persisted baseline. */
  static fromBaseline(
    baseline: StreamBaseline,
    talkModel: TalkModel,
    tts: TTS,
    options?: Omit<MakaMujoOptions, "baseline">,
  ): MakaMujo {
    return new MakaMujo(talkModel, tts, { ...options, baseline });
  }

  constructor(talkModel: TalkModel, tts: TTS, options: MakaMujoOptions = {}) {
    this.#talkModel = talkModel;
    this.#session =
      options.baseline !== undefined
        ? AgentSession.fromBaseline(options.baseline)
        : AgentSession.empty();
    this.#speechQueue = new SpeechQueue(tts);

    const speechPort = {
      speech: (generated?: AppTalkModelGenerateResult) =>
        this.speech(generated),
    };

    this.#comments = new CommentApplicationService(
      this.#session,
      talkModel,
      speechPort,
      options.onBaselineChange,
    );
    this.#stream = new StreamApplicationService(
      this.#session,
      speechPort,
      this.#speechQueue,
      {
        silenceThresholdMs: SILENCE_THRESHOLD_MS,
        onBaselineChange: options.onBaselineChange,
      },
    );
    this.#gameplay = new GameplayApplicationService(
      this.#session,
      () => this.speechable,
      () => this.#notifyGameStateChangeAsync(),
      speechPort,
      (sightState) => this.#onGameSight(sightState),
    );

    this.#programOperationsPolicy = options.programOperationsPolicy;
    this.#programOperations = createEmptyProgramOperationState();
    const store = this.#programOperationsPolicy?.store;
    if (store !== undefined) {
      try {
        this.#programOperations = store.load();
      } catch {
        // A broken store must not stop the agent; start with an empty state.
      }
    }
  }

  #onGameSight(sightState: Record<string, unknown>): void {
    const raw = sightState.newsLines;
    const lines = Array.isArray(raw)
      ? raw
          .filter(
            (x): x is string => typeof x === "string" && x.trim().length > 0,
          )
          .map((s) => s.normalize("NFC").trim())
      : [];
    this.#currentNewsLines = lines;

    for (const line of lines) {
      if (this.#learnedNewsLines.has(line)) continue;
      this.#talkModel.learn(`${line}。`);
      this.#learnedNewsLines.add(line);
    }
  }

  play(name: Parameters<GameplayApplicationService["play"]>[0], data?: string) {
    this.#gameplay.play(name, data);
  }

  async speech(generated?: TalkModelGenerateResult) {
    const session = this.#session;

    // Comment replies (and news via re-entry) pass a generated result — never strip.
    if (typeof generated === "string") {
      const event: SpeechEvent = { text: generated };
      await this.#speechQueue.enqueue(event);
      this.#maybeQueueContinuation(event);
      return;
    }
    if (generated !== undefined) {
      const event: SpeechEvent = {
        nGram: session.currentNGramSize,
        nGramRaw: session.currentNGramSizeRaw,
        ...generated,
      };
      await this.#speechQueue.enqueue(event);
      this.#maybeQueueContinuation(event);
      return;
    }

    // Spontaneous
    const pending = this.#nextStart;
    this.#nextStart = [];

    // News: same as comment — generate(topic) then speech(generated) (no strip).
    if (pending.length === 0 && this.#currentNewsLines.length > 0) {
      const topic = pickRandomFrom(
        segmentWords(this.#currentNewsLines.join("")),
      );
      if (topic) {
        await this.speech(
          this.#talkModel.generate(topic, session.currentNGramSize),
        );
        return;
      }
    }

    // Continuation: strip seed. Empty start: random seed (strip no-op).
    const fromContinuation = pending.length > 0;
    const lastPending = pending[pending.length - 1];
    const start =
      fromContinuation && lastPending !== undefined ? lastPending : "";
    const ret = this.#talkModel.generate(start, session.currentNGramSize);
    const shouldStripSeed = fromContinuation && Boolean(start);

    const event: SpeechEvent = (() => {
      if (typeof ret === "string") {
        const text =
          shouldStripSeed && ret.startsWith(start)
            ? ret.slice(start.length)
            : ret;
        return { text };
      }
      const rawText = ret.text;
      const text =
        shouldStripSeed && rawText.startsWith(start)
          ? rawText.slice(start.length)
          : rawText;
      const nodes = Array.isArray(ret.nodes)
        ? shouldStripSeed && ret.nodes[0] === start
          ? ret.nodes.slice(1)
          : ret.nodes
        : undefined;
      return {
        nGram: session.currentNGramSize,
        nGramRaw: session.currentNGramSizeRaw,
        text,
        nodes,
      };
    })();

    await this.#speechQueue.enqueue(event);
    this.#maybeQueueContinuation(event);
  }

  #maybeQueueContinuation(event: SpeechEvent): void {
    const text = event.text.trimEnd();
    if (!text || text.endsWith("。")) {
      return;
    }

    const nodes = event.nodes;
    if (nodes === undefined || nodes.length === 0) {
      return;
    }
    const seed = nodes[nodes.length - 1];
    if (seed === undefined || seed === "。") {
      return;
    }

    if (this.#nextStart.length > 0) {
      return;
    }
    this.#nextStart = [seed];
    void this.speech();
  }

  onSpeech(cb: (event: SpeechEvent) => Promise<void>): MakaMujo {
    this.#speechQueue.onSpeech(cb);
    return this;
  }

  onTtsError(cb: (text: string, err: unknown) => void): MakaMujo {
    this.#speechQueue.onTtsError(cb);
    return this;
  }

  onSpeechComplete(cb: () => Promise<void>): MakaMujo {
    this.#speechQueue.onSpeechComplete(cb);
    return this;
  }

  onGameStateChange(cb: () => void): MakaMujo {
    this.#gameStateChangeListeners.push(cb);
    return this;
  }

  #notifyGameStateChangeAsync(): void {
    const listenersSnapshot = [...this.#gameStateChangeListeners];
    queueMicrotask(() => {
      for (const listener of listenersSnapshot) {
        try {
          listener();
        } catch {
          /* ignore */
        }
      }
    });
  }

  listen(comments: AgentComment[]) {
    this.#comments.listen(comments);
  }

  onAir(state: unknown) {
    this.#stream.onAir(state);
  }

  /** 配信ページから読んだ番組情報をセッションへ反映する（数値統計は触らない）。 */
  applyProgramInfo(
    program: Parameters<StreamApplicationService["applyProgramInfo"]>[0],
  ) {
    this.#stream.applyProgramInfo(program);
  }

  /** 有効化は MakaMujo 自身が判断する。環境変数や人間操作では切り替えない。 */
  get programOperationsEnabled(): boolean {
    const policy = this.#programOperationsPolicy;
    return policy !== undefined && (policy.enabled?.() ?? true);
  }

  /** スケジュールを確認し、期限が来た行動を順に処理する。二重 tick は無視する。 */
  async tickProgramOperations(now?: number): Promise<void> {
    const policy = this.#programOperationsPolicy;
    if (!this.programOperationsEnabled || policy === undefined) return;
    if (this.#programTicking) return;
    this.#programTicking = true;
    try {
      const at = now ?? this.#programNow();
      const due = findDueProgramScheduleActions(
        policy.rules,
        at,
        this.#programOperations.completedScheduleActions,
      );
      for (const action of due) {
        await this.#handleProgramScheduleAction(action, at);
        if (
          !this.#programOperations.completedScheduleActions.includes(action.key)
        ) {
          this.#programOperations = {
            ...this.#programOperations,
            completedScheduleActions: [
              ...this.#programOperations.completedScheduleActions,
              action.key,
            ],
          };
          this.#saveProgramState();
        }
      }
      this.#notifyPendingProgramApprovals(at);
    } finally {
      this.#programTicking = false;
    }
  }

  /** 人間が承認ゲートを開ける。保留中でなければ何もしない。 */
  async approveProgramOperation(
    programId: string,
    gate: ApprovalGate,
  ): Promise<boolean> {
    if (!this.programOperationsEnabled) return false;
    const program = this.#programOperations.programs.find(
      (candidate) => candidate.id === programId,
    );
    if (program === undefined || pendingApprovalGate(program) !== gate) {
      return false;
    }
    const at = this.#programNow();
    const result = advanceProgram(program, {
      target: APPROVAL_GATE_TARGET[gate],
      actor: "human",
      at,
      approvalAt: at,
    });
    if (result.kind !== "advanced") return false;
    this.#replaceProgram(program, result.record);
    if (gate === "report") {
      this.#showProgramAnnouncement(undefined);
    }
    this.#saveProgramState();
    return true;
  }

  /** ゲートを通さず中止する（人間的判断が必要なときの逃げ道）。 */
  async cancelProgramOperation(
    programId: string,
    note = "human cancelled",
  ): Promise<boolean> {
    if (!this.programOperationsEnabled) return false;
    const program = this.#programOperations.programs.find(
      (candidate) => candidate.id === programId,
    );
    if (program === undefined || program.phase === "cancelled") return false;
    const result = advanceProgram(program, {
      target: "cancelled",
      actor: "human",
      at: this.#programNow(),
      note,
    });
    if (result.kind !== "advanced") return false;
    this.#replaceProgram(program, result.record);
    this.#showProgramAnnouncement(undefined);
    this.#saveProgramState();
    return true;
  }

  /** 承認待ちと発表は、MakaMujo の状態から毎回導出する。 */
  getProgramOperationsSnapshot(
    now: number = this.#programNow(),
  ): ProgramOperationSnapshot {
    const pendingApprovals: PendingProgramApproval[] = [];
    for (const program of this.#programOperations.programs) {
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
      programs: [...this.#programOperations.programs],
      pendingApprovals,
      reports: [...this.#programOperations.reports],
    };
    if (
      this.#programAnnouncement !== undefined &&
      isProgramAnnouncementVisible(this.#programAnnouncement, now)
    ) {
      snapshot.announcement = this.#programAnnouncement;
    }
    return snapshot;
  }

  /** ゲートで止まっている企画は、同じ ID を一度だけ報告する。 */
  #notifyPendingProgramApprovals(at: number): void {
    for (const program of this.#programOperations.programs) {
      const gate = pendingApprovalGate(program);
      if (gate === undefined) continue;
      const report = createPendingApprovalReport(program, gate, at);
      if (
        this.#programOperations.reports.some((entry) => entry.id === report.id)
      ) {
        continue;
      }
      void this.#sendProgramReport(report);
    }
  }

  async #handleProgramScheduleAction(
    action: DueProgramScheduleAction,
    at: number,
  ): Promise<void> {
    const policy = this.#programOperationsPolicy;
    const rule = policy?.rules.find(
      (candidate) => candidate.id === action.ruleId,
    );
    if (policy === undefined || rule === undefined) return;
    const scheduleKey = scheduleKeyFor(action);

    if (action.action === "plan") {
      if (
        findProgramByScheduleKey(this.#programOperations.programs, scheduleKey)
      ) {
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
      this.#programOperations = {
        ...this.#programOperations,
        programs: [...this.#programOperations.programs, record],
      };
      this.#saveProgramState();
      return;
    }

    const program = findProgramByScheduleKey(
      this.#programOperations.programs,
      scheduleKey,
    );
    if (program === undefined) {
      await this.#sendProgramReport(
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
        await this.#sendProgramReport(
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
      this.#saveProgramState();
      return;
    }

    if (action.action === "start") {
      if (program.phase !== "announced") {
        await this.#sendProgramReport(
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
        await this.#sendProgramReport(
          createProgramReport(program, {
            at,
            anomalies: ["番組の開始に失敗しました"],
          }),
        );
        return;
      }
      this.#replaceProgram(program, result.record);
      this.#saveProgramState();
      const announcement = createProgramAnnouncement(
        result.record,
        "running",
        at,
      );
      this.#showProgramAnnouncement(announcement);
      if (announcement !== undefined) {
        await this.speech(announcement.speech);
      }
      return;
    }

    if (program.phase !== "running") {
      await this.#sendProgramReport(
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
      await this.#sendProgramReport(
        createProgramReport(program, {
          at,
          anomalies: ["番組の終了処理に失敗しました"],
        }),
      );
      return;
    }
    this.#replaceProgram(program, result.record);
    this.#saveProgramState();
    const report = createProgramReport(result.record, { at });
    const announcement = createProgramAnnouncement(
      result.record,
      "retrospective",
      at,
      report.headline,
    );
    this.#showProgramAnnouncement(announcement);
    await this.#sendProgramReport(report);
    if (announcement !== undefined) {
      await this.speech(announcement.speech);
    }
  }

  #programNow(): number {
    return this.#programOperationsPolicy?.now?.() ?? Date.now();
  }

  #saveProgramState(): void {
    try {
      this.#programOperationsPolicy?.store?.save(this.#programOperations);
    } catch {
      // Persistence is a port; a broken port must not stop the operation.
    }
  }

  #replaceProgram(previous: ProgramRecord, next: ProgramRecord): void {
    this.#programOperations = {
      ...this.#programOperations,
      programs: this.#programOperations.programs.map((program) =>
        program.id === previous.id ? next : program,
      ),
    };
  }

  #showProgramAnnouncement(
    announcement: ProgramAnnouncement | undefined,
  ): void {
    this.#programAnnouncement = announcement;
    this.#programOperationsPolicy?.publish?.(announcement);
  }

  async #sendProgramReport(report: ProgramReport): Promise<void> {
    this.#programOperations = appendProgramReport(
      this.#programOperations,
      report,
    );
    this.#saveProgramState();
    const reportPort = this.#programOperationsPolicy?.report;
    if (reportPort === undefined) return;
    try {
      await reportPort(report);
    } catch {
      // Reporting is best effort; the record stays in MakaMujo regardless.
    }
  }

  get speechable() {
    const session = this.#session;
    return evaluateSpeechable({
      streamLive: session.streamState !== undefined,
      lastCommentAt: session.lastCommentAt,
      listenersStaleSince: session.listenersStaleSince,
      hasPromptedCommentForViewerIncrease:
        session.hasPromptedCommentForViewerIncrease,
      browserStateName: session.browserState?.name,
      nowMs: Date.now(),
      thresholdMs: SILENCE_THRESHOLD_MS,
    });
  }

  get playing() {
    return this.#session.playing;
  }

  get canSpeak() {
    return this.speechable;
  }

  get currentGame() {
    return this.#session.playing;
  }

  get currentNGramSize() {
    return this.#session.currentNGramSize;
  }

  get currentNGramSizeRaw() {
    return this.#session.currentNGramSizeRaw;
  }

  get streamState() {
    return this.#session.streamState;
  }

  get previousStreamCommentCount() {
    return this.#session.previousStreamCommentCount;
  }

  get supportAnnouncements() {
    return this.#session.supportAnnouncements;
  }

  get lastCommentAt() {
    return this.#session.lastCommentAt;
  }

  get Component() {
    return this.#gameplay.Component;
  }

  get talkModel() {
    return this.#talkModel;
  }
}

export type TalkModelGenerateResult =
  string | { text: string; nodes?: string[] };

export interface TalkModel {
  generate(start?: string, nGram?: number): TalkModelGenerateResult;
  learn(text: string): void;
  unlearn(text: string): void;
  toJSON(): string;
}

type SpeechOptions = {
  additionalHalfTone?: number;
  speakingRate?: number;
};

export interface TTS {
  speech(text: string, options?: SpeechOptions): Promise<void>;
  /**
   * Release the OS resources held by the engine (e.g. the scratch directory
   * used for synthesized audio). Must be idempotent.
   */
  close?(): void;
}
