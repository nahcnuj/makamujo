import type { ReplyTargetComment, StreamMeta } from "../../Agent/State";
import type { BuzzwordAwardSnapshot } from "../comments/BuzzwordAward";
import type { SupportAnnouncement } from "../comments/SupportAnnouncement";

/** onAir / MakaMujo.streamState — agent-internal (offline = undefined). */
export type AgentInternalStreamState = {
  type: "live";
  meta?: StreamMeta;
  replyTargetComment?: ReplyTargetComment;
};

/**
 * GET /api/meta, SSE, WS — public shape (aligns with console AgentStateResponse).
 */
export type PublishedStreamPayload = {
  niconama: unknown;
  canSpeak: boolean;
  currentGame: unknown | null;
  nGram: number;
  nGramRaw: number;
  speech: unknown;
  speechHistory: unknown[];
  supportAnnouncements: SupportAnnouncement[];
  replyTargetComment?: ReplyTargetComment;
  buzzwordAward?: BuzzwordAwardSnapshot;
  commentCount?: number;
  previousStreamCommentCount?: number;
};

export type StreamerPublicationSnapshot = {
  canSpeak: boolean;
  currentGame: unknown | null | undefined;
  currentNGramSize: number;
  currentNGramSizeRaw: number;
  commentCount?: number;
  previousStreamCommentCount?: number;
  supportAnnouncements?: readonly SupportAnnouncement[];
  buzzwordAward?: BuzzwordAwardSnapshot;
};
