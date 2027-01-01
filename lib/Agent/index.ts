import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentComment } from "automated-gameplay-transmitter";
import { Action, type State } from "automated-gameplay-transmitter";
import { AgentSession } from "../application/AgentSession";
import { type SpeechEvent, SpeechQueue } from "../application/SpeechQueue";
import type { StreamBaseline } from "../application/streamBaselineStore";
import type { CommentData, StreamData } from "../application/types";
import { createReceiver as createSocketReceiver } from "../Browser/socket";
import {
  inferNGramSize,
  inferNGramSizeRaw,
} from "../domain/broadcasting/NGramPolicy";
import {
  evaluateSpeechable,
  isCommentsStale,
  shouldPromptCommentAfterViewerIncrease,
} from "../domain/broadcasting/SilencePolicy";
import {
  normalizeProgramUrl,
  type WatchPageProgram,
} from "../domain/broadcasting/watchPageProgram";
import { AnonymousPresenceLearn } from "../domain/comments/AnonymousPresenceLearn";
import { recordComment } from "../domain/comments/CommentRecorder";
import {
  COMMENT_PROMPT_TEXT,
  CRUISE_WELCOME_SPEECHES,
  extractAdName,
  isAdCompletedComment,
  isCruiseQuoteStart,
  isStreamEndOneMinute,
  STREAM_END_SPEECHES,
} from "../domain/comments/SystemSpeechScripts";
import {
  pickRandomFrom,
  pickTopic,
  segmentWords,
} from "../domain/comments/TopicPicker";
import {
  extractGiftAdvertiserName,
  extractGiftItemName,
} from "../domain/comments/watchPageComments";
import {
  type GameActivityState,
  initialGameActivityState,
  observeGameActivity,
  resolveGameActivityTimeoutMs,
} from "../domain/games/GameActivityPolicy";
import { maxRationalString } from "../domain/games/Rational";
import {
  buildSlotKey,
  emptyScoreRecords,
  emptyStoredHighscores,
  mergeRecordsIntoStored,
  parseStoredHighscores,
  recordsForSlot,
  type ScoreRecords,
  type StoredHighscores,
  serializeStoredHighscores,
  updateScoreRecords,
} from "../domain/games/VigilantFiestaRecords";
import { planVigilantFiestaSpeeches } from "../domain/games/VigilantFiestaSpeech";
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
import { type GameName, ServerGames as Games } from "./games/server";
import { resolveTitleDwellMs } from "./games/work.nahcnuj.www/vigilant-fiesta/solver";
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

const VIGILANT_FIESTA_HIGHSCORE_PATH = "./var/vigilant-fiesta-highscore.json";

/**
 * Browser IPC receiver port (injectable for tests).
 * Default: unix socket receiver (`lib/Browser/socket.ts`).
 */
export type GameStateReceiver = (
  solve: (state: State) => Action.Action,
) => void | Promise<void>;

/**
 * Core agent: owns session, speech queue, comment pipeline, broadcasting-side
 * state transitions, gameplay loop, and program operations. This file is the
 * project root for agent behavior; infrastructure stores/ports are injected.
 */
export class MakaMujo {
  #talkModel: TalkModel;
  #session: AgentSession;
  #speechQueue: SpeechQueue;
  #onBaselineChange?: (baseline: StreamBaseline) => void;
  #silenceThresholdMs: number = SILENCE_THRESHOLD_MS;
  #anon: AnonymousPresenceLearn;
  #createReceiver: GameStateReceiver;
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
  /** Vigilant Fiesta score records (all-time + per-program slot). */
  #vigilantRecords: ScoreRecords | undefined;
  #vigilantStored: StoredHighscores | undefined;
  #vigilantSlotKey: string | undefined;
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
    this.#onBaselineChange = options.onBaselineChange;
    this.#anon = new AnonymousPresenceLearn(talkModel);
    this.#createReceiver = createSocketReceiver;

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

  play(name: GameName, data?: string): void {
    if (name === "VigilantFiesta") {
      this.#reloadVigilantRecordsFromDisk();
    }

    // Rebuilt whenever the round stops progressing so the next sight re-opens
    // the game and clicks start (see `observeGameActivity`).
    const createSolver = () =>
      Games[name].solver(
        {
          type: "initialize",
          data,
        },
        {
          onSave:
            name === "CookieClicker"
              ? [
                  (text: string) =>
                    writeFileSync("./var/cookieclicker.txt", text),
                ]
              : [],
          isSilent: () => !this.speechable,
        },
      );
    let solver = createSolver();
    let activity: GameActivityState = initialGameActivityState();
    const activityTimeoutMs = Math.max(
      resolveGameActivityTimeoutMs(),
      resolveTitleDwellMs() + 60_000,
    );
    try {
      void this.#createReceiver((state: State) => {
        this.#session.browserState = state;
        console.debug(
          "[DEBUG]",
          "receiver got state",
          JSON.stringify(state, null, 0),
        );

        if (state.name === "closed") {
          this.#session.playing = undefined;
          this.#notifyGameStateChangeAsync();
          return Action.noop;
        }

        if (state.name === "initialized") {
          // ブラウザセッションが（再）接続した。
          // 毎回ラウンドを最初から開き直す（open から）。詳細は設計/実装履歴参照。
          solver = createSolver();
          const { done, value } = solver.next(state);
          if (done) {
            this.#session.playing = undefined;
            this.#notifyGameStateChangeAsync();
            return Action.noop;
          }
          console.debug(
            "[DEBUG]",
            "browser session (re)connected; reopening the round",
            JSON.stringify(value, null, 0),
          );
          return value;
        }

        if (state.name === "idle") {
          if (state.state) {
            const previousState = this.#session.playing?.state ?? {};
            const nextState =
              state.state !== null && typeof state.state === "object"
                ? (state.state as Record<string, unknown>)
                : {};
            const enriched =
              name === "VigilantFiesta"
                ? this.#enrichVigilantState(nextState)
                : nextState;
            this.#session.playing = {
              name,
              state: {
                ...previousState,
                ...enriched,
              },
            };
            // SILENT/ACTIVE: eyes still update session above; mouth only when active
            // (hands continue like Cookie Clicker)
            const active = this.speechable;
            if (active) {
              this.#reactToGameSight(name, previousState, nextState);
              this.#onGameSight(nextState);
            }
            this.#notifyGameStateChangeAsync();
          }

          // A round that never reaches the playing screen again is invisible
          // to the session watchdogs (the page keeps answering and painting),
          // so restart it here, where the open/start sequence lives. Only
          // VigilantFiesta reports a screen, so only it can be judged this way.
          if (name === "VigilantFiesta") {
            const sightScreen =
              state.state !== null && typeof state.state === "object"
                ? (state.state as { screen?: unknown }).screen
                : undefined;
            const decision = observeGameActivity(
              activity,
              { playing: sightScreen === "playing", nowMs: Date.now() },
              activityTimeoutMs,
            );
            activity = decision.state;
            if (decision.restart) {
              console.warn(
                "[WARN] game stayed off the playing screen; restarting the round",
              );
              solver = createSolver();
            }
          }
        }

        const { done, value } = solver.next(state);
        if (done) {
          this.#session.playing = undefined;
          this.#notifyGameStateChangeAsync();
          return Action.noop;
        }
        console.debug("[DEBUG]", "next action", JSON.stringify(value, null, 0));
        console.debug(
          "[DEBUG]",
          "sending action",
          JSON.stringify(value, null, 0),
        );

        return value;
      });
    } catch (err) {
      console.warn(
        "[WARN]",
        "failed to start IPC receiver, continuing without browser IPC:",
        err instanceof Error ? err.message : String(err),
      );
    }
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
    for (const { data } of comments) {
      const commentData = data as CommentData;
      // Step 1 — NFC normalize for learning / topic; system match uses raw where noted
      const comment = commentData.comment.normalize("NFC").trim();
      console.debug("[DEBUG]", "comment", JSON.stringify(data, null, 0));

      // Data collection: who / comment / when per program
      void recordComment(this.#session.currentProgramUrl, {
        comment,
        anonymity: Boolean(commentData.anonymity),
        name: commentData.name,
        userId: commentData.userId,
        no: typeof commentData.no === "number" ? commentData.no : undefined,
        hasGift: commentData.hasGift,
        isOwner: commentData.isOwner,
      });

      // Step 2 — all comments refresh silence clock (コメント受信時刻を記録)
      const lastCommentAt = new Date(Date.now());
      this.#session.lastCommentAt = lastCommentAt;
      this.#onBaselineChange?.(this.#session.toStreamBaseline());
      // Step 3
      this.#session.hasPromptedCommentForViewerIncrease = false;

      // Step 4
      if (typeof data.no === "number" && data.no > 0) {
        const commentNumber = data.no;
        this.#session.currentNGramSizeRaw = inferNGramSizeRaw(commentNumber);
        this.#session.currentNGramSize = inferNGramSize(commentNumber);
      }

      // Step 5 — numbered/owner comments are learned.
      // Anonymous: display-name presence only (never onecomme userId); forget after idle.
      this.#anon.noteProgram(this.#session.currentProgramUrl);
      this.#anon.forgetExpired();
      if (data.no || data.isOwner) {
        if (commentData.anonymity) {
          this.#anon.observe(commentData.name, comment);
        } else {
          this.#talkModel.learn(`${comment}。`);
        }
      }

      // Step 6 — user no or cruise name
      if (
        data.no ||
        (data.userId === "onecomme.system" && data.name === "生放送クルーズ")
      ) {
        console.log("[INFO]", `got a comment: "${comment}"`);
        const topic = pickTopic(comment);
        if (topic) {
          if (this.#session.streamState) {
            this.#session.streamState.replyTargetComment = {
              text: comment,
              pickedTopic: topic,
            };
          }
          void this.speech(
            this.#talkModel.generate(topic, this.#session.currentNGramSize),
          );
        }
      }

      let isAd = false;

      // Step 7 — system scripts (raw comment text for exact matches)
      if (data.userId === "onecomme.system") {
        if (isCruiseQuoteStart(commentData.comment)) {
          console.log("[INFO]", `niconama cruise is coming`);
          for (const text of CRUISE_WELCOME_SPEECHES) {
            void this.speech(text);
          }
          continue;
        }

        if (isAdCompletedComment(commentData.comment)) {
          isAd = true;
          const name = extractAdName(commentData.comment);
          const anonymous = Boolean(commentData.anonymity);
          const announcement = this.#session.recordSupportAnnouncement({
            kind: "ad",
            name,
            anonymous,
          });

          console.log("[INFO]", `AD ${anonymous ? "(anonymous)" : name}`);
          void this.speech(announcement.speech);
          continue;
        }

        if (isStreamEndOneMinute(commentData.comment)) {
          console.log("[INFO]", "announce the end of a stream...");
          for (const text of STREAM_END_SPEECHES) {
            void this.speech(text);
          }
          continue;
        }
      }

      // Step 8 — program comment counter (not monotonic)
      if (
        typeof commentData.no === "number" &&
        commentData.no > 0 &&
        this.#session.currentProgramUrl
      ) {
        this.#session.currentProgramLatestCommentNo = commentData.no;
        if (this.#session.streamState?.meta) {
          const existingTotal = this.#session.streamState.meta.total ?? {
            listeners: 0,
            gift: 0,
            ad: 0,
          };
          this.#session.streamState.meta = {
            ...this.#session.streamState.meta,
            total: {
              ...existingTotal,
              comments: this.#session.currentProgramLatestCommentNo,
            },
          };
        }
        this.#onBaselineChange?.(this.#session.toStreamBaseline());
      }

      // Step 9 — gift
      if (data.hasGift && !isAd) {
        const anonymous = Boolean(data.anonymity);
        let name: string | undefined;
        let giftName: string | undefined;
        if (!anonymous) {
          // 広告と同様に、origin で取れない場合はコメント本文から取り出す。
          const origin = (
            data as {
              origin?: {
                message?: {
                  gift?: { advertiserName?: string; giftName?: string };
                };
              };
            }
          ).origin;
          name = origin?.message?.gift?.advertiserName;
          giftName = origin?.message?.gift?.giftName;
          if (name === undefined) {
            name = extractGiftAdvertiserName(comment);
          }
          if (giftName === undefined) {
            giftName = extractGiftItemName(comment);
          }
        }
        const announcement = this.#session.recordSupportAnnouncement({
          kind: "gift",
          name,
          anonymous,
          giftName,
        });
        console.log("[GIFT]", anonymous ? "(anonymous)" : name);
        void this.speech(announcement.speech);
      }
    }
  }

  onAir(state: unknown) {
    const streamData = state as StreamData | undefined;
    switch (streamData?.type) {
      case "niconama": {
        const {
          isLive,
          title,
          startTime: start,
          url,
          total: listeners,
          points,
        } = streamData.data;
        if (isLive) {
          if (this.#session.currentProgramUrl !== url) {
            // The previous live program ended without an observed offline
            // state (niconama switches between live URLs directly). Carry its
            // final comment count over so `previousStreamCommentCount` keeps
            // advancing instead of staying 0.
            if (this.#session.currentProgramLatestCommentNo > 0) {
              this.#session.previousStreamCommentCount =
                this.#session.currentProgramLatestCommentNo;
            }
            this.#session.currentProgramUrl = url;
            this.#session.currentProgramLatestCommentNo = 0;
            this.#session.hasPromptedCommentForViewerIncrease = false;
            this.#session.clearSupportAnnouncements();
            this.#onBaselineChange?.(this.#session.toStreamBaseline());
          }

          if (this.#session.lastListenerCount !== listeners) {
            this.#session.lastListenerCount = listeners;
            const listenersStaleSince = new Date(Date.now());
            this.#session.listenersStaleSince = listenersStaleSince;
            const now = Date.now();
            const commentsStale = isCommentsStale(
              this.#session.lastCommentAt,
              now,
              this.#silenceThresholdMs,
            );
            const hadCommentBefore = this.#session.lastCommentAt !== undefined;
            if (
              shouldPromptCommentAfterViewerIncrease({
                hadCommentBefore,
                commentsStale,
                hasPromptedCommentForViewerIncrease:
                  this.#session.hasPromptedCommentForViewerIncrease,
              })
            ) {
              this.#session.hasPromptedCommentForViewerIncrease = true;
              const promptText = COMMENT_PROMPT_TEXT;
              const clearOnError = (text: string, err: unknown) => {
                if (text === promptText) {
                  const msg = err instanceof Error ? err.message : String(err);
                  console.error("[ERROR]", "prompting comment failed", msg);
                  this.#session.hasPromptedCommentForViewerIncrease = false;
                  this.#speechQueue.removeTtsErrorHandler(clearOnError);
                }
              };
              this.#speechQueue.onTtsError(clearOnError);
              void this.speech(promptText);
            }
          }
        } else {
          this.#session.previousStreamCommentCount =
            this.#session.currentProgramLatestCommentNo;
          this.#session.lastListenerCount = undefined;
          this.#session.listenersStaleSince = undefined;
          this.#session.currentProgramUrl = undefined;
          this.#session.currentProgramLatestCommentNo = 0;
          this.#session.clearSupportAnnouncements();
          this.#onBaselineChange?.(this.#session.toStreamBaseline());
        }

        this.#session.streamState = isLive
          ? {
              type: "live",
              meta: {
                title,
                start,
                url,
                total: {
                  listeners,
                  gift:
                    typeof points?.gift === "string"
                      ? Number.parseFloat(points.gift)
                      : points?.gift,
                  ad:
                    typeof points?.ad === "string"
                      ? Number.parseFloat(points.ad)
                      : points?.ad,
                  comments: this.#session.currentProgramLatestCommentNo,
                },
              },
            }
          : undefined;
        break;
      }
    }
  }

  /** 配信ページから読んだ番組情報をセッションへ反映する（数値統計は触らない）。 */
  applyProgramInfo(program: WatchPageProgram | undefined) {
    // status が読めないだけ（isLive === undefined）の周期で、現在の番組を
    // 閉じてしまわないこと。閉じるのは明示的にオフラインと読めたときだけ。
    if (program === undefined || program.isLive === false) {
      if (
        this.#session.currentProgramUrl !== undefined ||
        this.#session.streamState !== undefined
      ) {
        this.#session.previousStreamCommentCount =
          this.#session.currentProgramLatestCommentNo;
        this.#session.lastListenerCount = undefined;
        this.#session.listenersStaleSince = undefined;
        this.#session.currentProgramUrl = undefined;
        this.#session.currentProgramLatestCommentNo = 0;
        this.#session.streamState = undefined;
        this.#session.clearSupportAnnouncements();
        this.#onBaselineChange?.(this.#session.toStreamBaseline());
      }
      return;
    }

    const url = program.url.length > 0 ? program.url : undefined;
    if (
      url !== undefined &&
      normalizeProgramUrl(url) !==
        normalizeProgramUrl(this.#session.currentProgramUrl)
    ) {
      if (this.#session.currentProgramLatestCommentNo > 0) {
        this.#session.previousStreamCommentCount =
          this.#session.currentProgramLatestCommentNo;
      }
      this.#session.currentProgramUrl = url;
      this.#session.currentProgramLatestCommentNo = 0;
      this.#session.hasPromptedCommentForViewerIncrease = false;
      this.#session.clearSupportAnnouncements();
      this.#onBaselineChange?.(this.#session.toStreamBaseline());
    }

    const existing = this.#session.streamState;
    const existingMeta = existing?.meta;
    const existingTotal = existingMeta?.total ?? {};
    const title =
      program.title.length > 0 ? program.title : existingMeta?.title;
    const start =
      program.startTime !== undefined && program.startTime > 0
        ? program.startTime
        : existingMeta?.start;
    const streamUrl = url ?? existingMeta?.url;
    if (title === undefined || streamUrl === undefined || start === undefined) {
      return;
    }

    this.#session.streamState = {
      ...existing,
      type: "live",
      meta: {
        ...existingMeta,
        title,
        url: streamUrl,
        start,
        total: {
          ...existingTotal,
          comments:
            this.#session.currentProgramLatestCommentNo > 0
              ? this.#session.currentProgramLatestCommentNo
              : existingTotal.comments,
        },
      },
    };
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
    if (this.#session.playing === undefined) return () => null;
    return Games[this.#session.playing.name].Component;
  }

  get talkModel() {
    return this.#talkModel;
  }

  #readStoredHighscores(): StoredHighscores {
    try {
      if (!existsSync(VIGILANT_FIESTA_HIGHSCORE_PATH)) {
        return emptyStoredHighscores();
      }
      return parseStoredHighscores(
        readFileSync(VIGILANT_FIESTA_HIGHSCORE_PATH, "utf-8"),
      );
    } catch {
      return emptyStoredHighscores();
    }
  }

  #currentSlotKey(): string | undefined {
    const meta = this.#session.streamState?.meta;
    return buildSlotKey({
      url: meta?.url ?? this.#session.currentProgramUrl,
      start: meta?.start,
    });
  }

  /** Load 通算 + 同枠の枠内 best (if stream meta is known). */
  #reloadVigilantRecordsFromDisk(): void {
    const stored = this.#readStoredHighscores();
    this.#vigilantStored = stored;
    this.#vigilantSlotKey = this.#currentSlotKey();
    this.#vigilantRecords = recordsForSlot(stored, this.#vigilantSlotKey);
  }

  /**
   * If the 配信枠 key became available or changed, re-bind sessionBest from disk
   * for that slot (so restarts show the same 枠内 record).
   */
  #syncVigilantSlotBinding(): void {
    const slotKey = this.#currentSlotKey();
    if (slotKey === this.#vigilantSlotKey) return;

    const stored = this.#vigilantStored ?? this.#readStoredHighscores();
    this.#vigilantStored = stored;
    this.#vigilantSlotKey = slotKey;

    const fromDisk = recordsForSlot(stored, slotKey);
    const current = this.#vigilantRecords ?? emptyScoreRecords();
    // Keep in-memory all-time; take the higher session best of disk vs memory
    // (memory may have scores before stream meta arrived).
    this.#vigilantRecords = {
      allTimeBest: maxRationalString(current.allTimeBest, fromDisk.allTimeBest),
      sessionBest: maxRationalString(current.sessionBest, fromDisk.sessionBest),
    };
  }

  #persistVigilantHighscores(): void {
    const records = this.#vigilantRecords;
    if (!records) return;
    const stored = this.#vigilantStored ?? emptyStoredHighscores();
    const slotKey = this.#vigilantSlotKey ?? this.#currentSlotKey();
    const next = mergeRecordsIntoStored(stored, records, slotKey);
    if (next === stored) return;
    this.#vigilantStored = next;
    try {
      mkdirSync(dirname(VIGILANT_FIESTA_HIGHSCORE_PATH), { recursive: true });
      writeFileSync(
        VIGILANT_FIESTA_HIGHSCORE_PATH,
        serializeStoredHighscores(next, slotKey),
      );
    } catch (err) {
      console.warn(
        "[WARN] failed to persist vigilant-fiesta high score:",
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  #enrichVigilantState(
    nextState: Record<string, unknown>,
  ): Record<string, unknown> {
    this.#syncVigilantSlotBinding();
    const current = this.#vigilantRecords ?? emptyScoreRecords();
    const updated = updateScoreRecords(
      current,
      nextState.scoreRational || nextState.score,
    );
    if (updated !== current) {
      this.#vigilantRecords = updated;
      this.#persistVigilantHighscores();
    }
    const records = this.#vigilantRecords ?? updated;
    return {
      ...nextState,
      sessionBest: records.sessionBest,
      allTimeBest: records.allTimeBest,
    };
  }

  /**
   * Emit scripted commentary from game sight diffs (ACTIVE / speechable only).
   * Free-style Markov continues via idle speech timer during free-talk windows.
   */
  #reactToGameSight(
    name: GameName,
    previousState: Record<string, unknown>,
    nextState: Record<string, unknown>,
  ): void {
    if (!this.speechable) return;

    const speeches =
      name === "VigilantFiesta"
        ? planVigilantFiestaSpeeches(previousState, nextState)
        : [];

    for (const text of speeches) {
      if (!text) continue;
      // Fixed scripts (milestones / game-over) — speak only; do not train Markov
      // (same as ad / cruise / stream-end system speeches)
      void this.speech(text);
    }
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
