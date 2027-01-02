import type { ReplyTargetComment, StreamMeta } from "../../Agent/State";
import type { SupportAnnouncement } from "../comments/SupportAnnouncement";
import type { ProgramAnnouncement } from "../program/announcement";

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
  /** Agent-led program operation announcement (TTL-gated by the agent). */
  programOperation?: ProgramAnnouncement;
  replyTargetComment?: ReplyTargetComment;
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
};
