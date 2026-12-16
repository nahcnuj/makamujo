import type { AgentComment } from "automated-gameplay-transmitter";
import {
  inferNGramSize,
  inferNGramSizeRaw,
} from "../domain/broadcasting/NGramPolicy";
import { AnonymousPresenceLearn } from "../domain/comments/AnonymousPresenceLearn";
import { recordComment } from "../domain/comments/CommentRecorder";
import {
  CRUISE_WELCOME_SPEECHES,
  extractAdName,
  isAdCompletedComment,
  isCruiseQuoteStart,
  isStreamEndOneMinute,
  STREAM_END_SPEECHES,
} from "../domain/comments/SystemSpeechScripts";
import { pickTopic } from "../domain/comments/TopicPicker";
import {
  extractGiftAdvertiserName,
  extractGiftItemName,
} from "../domain/comments/watchPageComments";
import type { AgentSession } from "./AgentSession";
import type { StreamBaseline } from "./streamBaselineStore";
import type { CommentData, SpeechPort, TalkModelPort } from "./types";

/**
 * CommentPipeline steps 1–9 (architecture/domain-model-redesign.md).
 * Mutates the shared AgentSession only from this service for comment-side fields.
 */
export class CommentApplicationService {
  #session: AgentSession;
  #talkModel: TalkModelPort;
  #speech: SpeechPort;
  #anon: AnonymousPresenceLearn;
  #onBaselineChange?: (baseline: StreamBaseline) => void;

  constructor(
    session: AgentSession,
    talkModel: TalkModelPort,
    speech: SpeechPort,
    onBaselineChange?: (baseline: StreamBaseline) => void,
  ) {
    this.#session = session;
    this.#talkModel = talkModel;
    this.#speech = speech;
    this.#anon = new AnonymousPresenceLearn(talkModel);
    this.#onBaselineChange = onBaselineChange;
  }

  listen(comments: AgentComment[]): void {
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

      // 流行語大賞: 投票フェーズ中の視聴者コメントを候補語一致で集計する。
      // system コメントは集計対象外（候補発表等の自分の文に反応しない）。
      if (data.userId !== "onecomme.system") {
        this.#session.applyBuzzwordVoteComment(comment);
      }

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
          void this.#speech.speech(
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
            void this.#speech.speech(text);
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
          void this.#speech.speech(announcement.speech);
          continue;
        }

        if (isStreamEndOneMinute(commentData.comment)) {
          console.log("[INFO]", "announce the end of a stream...");
          for (const text of STREAM_END_SPEECHES) {
            void this.#speech.speech(text);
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
        void this.#speech.speech(announcement.speech);
      }
    }
  }
}
