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

export type ProgramOperationsPolicy = {
  rules: readonly ProgramScheduleRule[];
  store: ProgramOperationStore;
  /** Publish the latest announcement snapshot to the overlay. */
  publish: () => void;
  /** Human-facing report delivery (journal / webhook / issue). */
  report: (report: ProgramReport) => void | Promise<void>;
  /** Optional clock injection for tests. */
  now?: () => number;
};

export const PROGRAM_OPERATION_TICK_MS = 60_000;

export type MakaMujoOptions = {
  /** Restored comment-tracking state (survives process restarts). */
  baseline?: StreamBaseline;
  /** Persist callback fired whenever the baseline changes. */
  onBaselineChange?: (baseline: StreamBaseline) => void;
  /** Optional program-operation ports. Absence disables the feature. */
  programOperationsPolicy?: ProgramOperationsPolicy;
};

/**
 * Thin facade: owns AgentSession + SpeechQueue, exposes AgentLike surface.
 * Domain side-effects live in application services.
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
  /** Program records/history are owned by the Agent core (never an app service). */
  #programOperationsPolicy: ProgramOperationsPolicy | undefined;
  #programOperationState: ProgramOperationState =
    createEmptyProgramOperationState();
  #programAnnouncement: ProgramAnnouncement | undefined;
  #programOperationTicking = false;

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
    const store = options.programOperationsPolicy?.store;
    if (store !== undefined) {
      try {
        this.#programOperationState = store.load();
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

  // --- Program operations (MakaMujo owns records/progress decisions) ---

  get programOperationsEnabled(): boolean {
    return this.#programOperationsPolicy !== undefined;
  }

  /** スケジュールを確認し、期限が来た行動を順に処理する。二重 tick は無視する。 */
  async tickProgramOperations(now?: number): Promise<void> {
    const policy = this.#programOperationsPolicy;
    if (!this.programOperationsEnabled || policy === undefined) return;
    if (this.#programOperationTicking) return;
    this.#programOperationTicking = true;
    try {
      const at = now ?? this.#programNow();
      const due = findDueProgramScheduleActions(
        policy.rules,
        at,
        this.#programOperationState.completedScheduleActions,
      );
      for (const action of due) {
        await this.#handleDueProgramScheduleAction(action, at);
        if (
          !this.#programOperationState.completedScheduleActions.includes(
            action.key,
          )
        ) {
          this.#programOperationState = {
            ...this.#programOperationState,
            completedScheduleActions: [
              ...this.#programOperationState.completedScheduleActions,
              action.key,
            ],
          };
          this.#saveProgramOperationState();
        }
      }
      this.#notifyPendingProgramApprovals(at);
    } finally {
      this.#programOperationTicking = false;
    }
  }

  /** 人間が承認ゲートを開ける。保留中でなければ何もしない。 */
  async approveProgramOperation(
    programId: string,
    gate: ApprovalGate,
  ): Promise<boolean> {
    if (!this.programOperationsEnabled) return false;
    const program = this.#programOperationState.programs.find(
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
    this.#replaceProgramRecord(program, result.record);
    if (gate === "report") {
      this.#showProgramAnnouncement(undefined);
    }
    this.#saveProgramOperationState();
    return true;
  }

  /** ゲートを通さず中止する（人間的判断が必要なときの逃げ道）。 */
  async cancelProgramOperation(
    programId: string,
    note = "human cancelled",
  ): Promise<boolean> {
    if (!this.programOperationsEnabled) return false;
    const program = this.#programOperationState.programs.find(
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
    this.#replaceProgramRecord(program, result.record);
    this.#showProgramAnnouncement(undefined);
    this.#saveProgramOperationState();
    return true;
  }

  /** 承認待ちと発表は、MakaMujo の状態から毎回導出する。 */
  getProgramOperationsSnapshot(
    now: number = this.#programNow(),
  ): ProgramOperationSnapshot {
    const pendingApprovals: PendingProgramApproval[] = [];
    for (const program of this.#programOperationState.programs) {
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
      programs: [...this.#programOperationState.programs],
      pendingApprovals,
      reports: [...this.#programOperationState.reports],
    };
    if (
      this.#programAnnouncement !== undefined &&
      isProgramAnnouncementVisible(this.#programAnnouncement, now)
    ) {
      snapshot.announcement = this.#programAnnouncement;
    }
    return snapshot;
  }

  #notifyPendingProgramApprovals(at: number): void {
    for (const program of this.#programOperationState.programs) {
      const gate = pendingApprovalGate(program);
      if (gate === undefined) continue;
      const report = createPendingApprovalReport(program, gate, at);
      if (
        this.#programOperationState.reports.some(
          (entry) => entry.id === report.id,
        )
      ) {
        continue;
      }
      void this.#sendProgramReport(report);
    }
  }

  async #handleDueProgramScheduleAction(
    action: DueProgramScheduleAction,
    at: number,
  ): Promise<void> {
    const policy = this.#programOperationsPolicy;
    const rule = policy?.rules.find(
      (candidate) => candidate.id === action.ruleId,
    );
    if (policy === undefined || rule === undefined) return;
    const scheduleKey = `${action.ruleId}:${action.startAt}`;

    if (action.action === "plan") {
      if (
        findProgramByScheduleKey(
          this.#programOperationState.programs,
          scheduleKey,
        )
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
      this.#programOperationState = {
        ...this.#programOperationState,
        programs: [...this.#programOperationState.programs, record],
      };
      this.#saveProgramOperationState();
      return;
    }

    const program = findProgramByScheduleKey(
      this.#programOperationState.programs,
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
      this.#replaceProgramRecord(
        program,
        withAnnouncementDraft(program, {
          headline: `まもなく「${program.title}」が始まります`,
          speech: `まもなく「${program.title}」を始めます。${program.description}`,
        }),
      );
      this.#saveProgramOperationState();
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
      this.#replaceProgramRecord(program, result.record);
      this.#saveProgramOperationState();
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
    this.#replaceProgramRecord(program, result.record);
    this.#saveProgramOperationState();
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

  #showProgramAnnouncement(
    announcement: ProgramAnnouncement | undefined,
  ): void {
    this.#programAnnouncement = announcement;
    const policy = this.#programOperationsPolicy;
    if (policy?.publish === undefined) return;
    try {
      policy.publish();
    } catch {
      // A broken publisher must not stop the agent.
    }
  }

  async #sendProgramReport(report: ProgramReport): Promise<void> {
    this.#programOperationState = appendProgramReport(
      this.#programOperationState,
      report,
    );
    this.#saveProgramOperationState();
    const policy = this.#programOperationsPolicy;
    if (policy?.report === undefined) return;
    try {
      await policy.report(report);
    } catch {
      // Report delivery failures are surfaced by the notifier's own logs.
    }
  }

  #replaceProgramRecord(before: ProgramRecord, after: ProgramRecord): void {
    this.#programOperationState = {
      ...this.#programOperationState,
      programs: this.#programOperationState.programs.map((program) =>
        program.id === before.id ? after : program,
      ),
    };
  }

  #saveProgramOperationState(): void {
    const policy = this.#programOperationsPolicy;
    if (policy?.store === undefined) return;
    try {
      policy.store.save(this.#programOperationState);
    } catch {
      // Persistence failure must not stop program progress.
    }
  }

  #programNow(): number {
    return this.#programOperationsPolicy?.now?.() ?? Date.now();
  }

  startProgramOperationTick(
    options: {
      intervalMs?: number;
      log?: Pick<Console, "warn">;
      setIntervalFn?: typeof setInterval;
      clearIntervalFn?: typeof clearInterval;
    } = {},
  ): { stop: () => void } {
    const log = options.log ?? console;
    const setIntervalFn = options.setIntervalFn ?? setInterval;
    const clearIntervalFn = options.clearIntervalFn ?? clearInterval;
    const intervalMs = options.intervalMs ?? PROGRAM_OPERATION_TICK_MS;

    const tick = () => {
      void this.tickProgramOperations().catch((err) => {
        log.warn("[WARN] program operation tick failed:", err);
      });
    };

    const timer = setIntervalFn(tick, intervalMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    tick();
    return {
      stop: () => {
        clearIntervalFn(timer);
      },
    };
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
