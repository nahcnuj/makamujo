import type { StreamBaseline } from "../application/streamBaselineStore";
import type { SpeechPort, StreamData } from "../application/types";
import {
  isCommentsStale,
  shouldPromptCommentAfterViewerIncrease,
} from "../domain/broadcasting/SilencePolicy";
import {
  normalizeProgramUrl,
  type WatchPageProgram,
} from "../domain/broadcasting/watchPageProgram";
import { COMMENT_PROMPT_TEXT } from "../domain/comments/SystemSpeechScripts";
import type { AgentSession } from "./AgentSession";
import type { SpeechQueue } from "./SpeechQueue";

export type StreamApplicationServiceOptions = {
  silenceThresholdMs: number;
  onBaselineChange?: (baseline: StreamBaseline) => void;
};

/**
 * Broadcasting-side use cases: onAir, program URL, silence clocks, comment prompt.
 */
export class StreamApplicationService {
  #session: AgentSession;
  #speech: SpeechPort;
  #speechQueue: SpeechQueue;
  #silenceThresholdMs: number;
  #onBaselineChange?: (baseline: StreamBaseline) => void;

  constructor(
    session: AgentSession,
    speech: SpeechPort,
    speechQueue: SpeechQueue,
    options: StreamApplicationServiceOptions,
  ) {
    this.#session = session;
    this.#speech = speech;
    this.#speechQueue = speechQueue;
    this.#silenceThresholdMs = options.silenceThresholdMs;
    this.#onBaselineChange = options.onBaselineChange;
  }

  /**
   * 配信ページから読んだ番組情報をセッションへ反映する。
   *
   * `onAir`（わんコメの POST /api/meta）と同じ番組切り替え処理を行うが、
   * 視聴者数・広告ポイントなど数値統計は持たないので、既存の `streamState` の
   * `meta.total` を保ったままタイトル / URL / 開始時刻だけを更新する。
   * 番組終了 / オフラインでは現在の番組を閉じ、次枠のコメントを別番組として
   * 記録できるようにする。
   */
  applyProgramInfo(program: WatchPageProgram | undefined): void {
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

  onAir(state: StreamData | unknown): void {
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
              void this.#speech.speech(promptText);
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
}
