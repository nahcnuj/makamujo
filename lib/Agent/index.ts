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
import type { ApprovalGate } from "../domain/program/lifecycle";
import {
  type ProgramOperationSnapshot,
  ProgramOperations,
  type ProgramOperationsPolicy,
} from "./ProgramOperations";

export type {
  PendingProgramApproval,
  ProgramOperationSnapshot,
  ProgramOperationsPolicy,
} from "./ProgramOperations";

export const SILENCE_THRESHOLD_MS = 5 * 60 * 1_000; // 5 minutes

export type MakaMujoOptions = {
  /** Restored comment-tracking state (survives process restarts). */
  baseline?: StreamBaseline;
  /** Persist callback fired whenever the baseline changes. */
  onBaselineChange?: (baseline: StreamBaseline) => void;
  /** Optional program-operation ports. Absence disables the feature. */
  programOperationsPolicy?: ProgramOperationsPolicy;
};

/**
 * MakaMujo is the core agent of this project.
 *
 * It owns the agent session, speech queue, and the top-level decisions for
 * comments, stream state, and gameplay. Domain rules stay in `lib/domain/` as
 * pure functions; application services/ports handle side effects behind this
 * core. New behavior should be owned here rather than scattered across
 * unrelated application-side entry points.
 *
 * Program operations follow the same rule: the program records, lifecycle
 * state, and progress decisions are owned by the core `ProgramOperations`
 * collaborator held by this agent. Application side must not own or advance
 * them.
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
  /** Program records and progress judgment owned by the core agent. */
  #programOperations: ProgramOperations;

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

    this.#programOperations = new ProgramOperations(
      options.programOperationsPolicy,
      (text) => this.speech(text),
    );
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
    return this.#programOperations.enabled;
  }

  /** スケジュールを確認し、期限が来た行動を順に処理する。二重 tick は無視する。 */
  async tickProgramOperations(now?: number): Promise<void> {
    await this.#programOperations.tick(now);
  }

  /** 人間が承認ゲートを開ける。保留中でなければ何もしない。 */
  async approveProgramOperation(
    programId: string,
    gate: ApprovalGate,
  ): Promise<boolean> {
    return this.#programOperations.approve(programId, gate);
  }

  /** ゲートを通さず中止する（人間的判断が必要なときの逃げ道）。 */
  async cancelProgramOperation(
    programId: string,
    note = "human cancelled",
  ): Promise<boolean> {
    return this.#programOperations.cancel(programId, note);
  }

  /** 承認待ちと発表は、MakaMujo の状態から毎回導出する。 */
  getProgramOperationsSnapshot(now?: number): ProgramOperationSnapshot {
    return this.#programOperations.snapshot(now);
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
