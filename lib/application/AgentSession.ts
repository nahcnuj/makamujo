import type { State } from "automated-gameplay-transmitter";
import type { GameName } from "../Agent/games/server";
import type { AgentState } from "../Agent/State";
import {
  initialNGramSize,
  initialNGramSizeRaw,
} from "../domain/broadcasting/NGramPolicy";
import {
  appendSupportAnnouncement,
  createSupportAnnouncement,
  type SupportAnnouncement,
  type SupportKind,
} from "../domain/comments/SupportAnnouncement";
import { type StreamBaseline, toDate } from "./streamBaselineStore";

export type PlayingGame = {
  name: GameName;
  /** Opaque sight state from the active game solver. */
  state: Record<string, unknown>;
};

/**
 * Single mutable aggregate for live-agent runtime fields.
 * Application services share one instance; no concurrent writers (single event loop).
 */
export class AgentSession {
  browserState?: State;
  playing?: PlayingGame;
  streamState?: AgentState;

  lastListenerCount?: number;
  listenersStaleSince?: Date;
  lastCommentAt?: Date;

  /** Active program URL (scopes comment tracking). */
  currentProgramUrl?: string;
  /** Last observed comment number for current program (not monotonic). */
  currentProgramLatestCommentNo = 0;

  /** Final comment count of the previous stream (for broadcast voltage). */
  previousStreamCommentCount = 0;

  /** 直近の広告 / ギフトのお礼（新しい順）。プロセス内だけで保持する。 */
  supportAnnouncements: SupportAnnouncement[] = [];

  currentNGramSize = initialNGramSize();
  currentNGramSizeRaw = initialNGramSizeRaw();
  hasPromptedCommentForViewerIncrease = false;

  #supportAnnouncementSequence = 0;

  constructor(baseline?: StreamBaseline) {
    if (baseline !== undefined) {
      this.restoreStreamBaseline(baseline);
    }
  }

  /** Construct an empty session (no restored state). */
  static empty(): AgentSession {
    return new AgentSession();
  }

  /** Construct a session restored from a persisted baseline. */
  static fromBaseline(baseline: StreamBaseline): AgentSession {
    return new AgentSession(baseline);
  }

  toStreamBaseline(): StreamBaseline {
    let lastCommentAt: Date | undefined;
    if (
      this.lastCommentAt !== undefined &&
      Number.isFinite(this.lastCommentAt.getTime())
    ) {
      lastCommentAt = new Date(this.lastCommentAt);
    }
    return {
      previousStreamCommentCount: this.previousStreamCommentCount,
      currentProgramUrl: this.currentProgramUrl,
      currentProgramLatestCommentNo: this.currentProgramLatestCommentNo,
      lastCommentAt,
    };
  }

  restoreStreamBaseline(baseline: StreamBaseline): void {
    this.previousStreamCommentCount = baseline.previousStreamCommentCount;
    this.currentProgramUrl = baseline.currentProgramUrl;
    this.currentProgramLatestCommentNo = baseline.currentProgramLatestCommentNo;
    this.lastCommentAt = toDate(baseline.lastCommentAt);
  }

  /** 広告 / ギフトのお礼を記録し、同じ内容を発話にも使える形で返す。 */
  recordSupportAnnouncement(input: {
    kind: SupportKind;
    name?: string;
    anonymous: boolean;
    at?: number;
  }): SupportAnnouncement {
    this.#supportAnnouncementSequence += 1;
    const announcement = createSupportAnnouncement({
      id: `support-${this.#supportAnnouncementSequence}`,
      kind: input.kind,
      name: input.name,
      anonymous: input.anonymous,
      at: input.at ?? Date.now(),
    });
    this.supportAnnouncements = appendSupportAnnouncement(
      this.supportAnnouncements,
      announcement,
    );
    return announcement;
  }

  /** 番組が切り替わったとき、前の枠のお礼を残さない。 */
  clearSupportAnnouncements(): void {
    this.supportAnnouncements = [];
  }
}
