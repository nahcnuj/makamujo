import type { Child } from "hono/jsx";

/**
 * Console view of the broadcasting published payload.
 * Structurally aligned with `PublishedStreamPayload` (`lib/domain/publication/types.ts`);
 * fields remain optional here because SSE/HTTP may deliver partial frames.
 */
export type AgentStatusRow = {
  label: string;
  href?: string;
  hideLabel?: boolean;
} & (
  | {
      value: string;
      valueComponent?: never;
    }
  | {
      value?: never;
      valueComponent: Child;
    }
);

export type AgentStatusSection = {
  title: string;
  rows: AgentStatusRow[];
};

export type AgentStateResponse = {
  error?: string;
  niconama?: {
    type?: string;
    meta?: {
      title?: string;
      url?: string;
      start?: number;
      total?: {
        listeners?: number;
        gift?: number;
        ad?: number;
      };
    };
  };
  canSpeak?: boolean;
  currentGame?: {
    name?: string;
    state?: Record<string, unknown>;
  } | null;
  nGram?: number;
  nGramRaw?: number;
  speech?: {
    speech?:
      | string
      | { text?: string; nodes?: readonly string[] }
      | { speech?: string; text?: string; nodes?: readonly string[] };
    silent?: boolean;
  };
  speechHistory?: Array<{
    id?: string;
    speech?: string | { text?: string; nodes?: readonly string[] };
    nGram?: number;
    nGramRaw?: number;
    nodes?: readonly string[];
    replyTargetComment?: {
      text?: string;
      pickedTopic?: string;
    };
  }>;
  replyTargetComment?: {
    text?: string;
    pickedTopic?: string;
  };
  commentCount?: number;
  buzzwordAward?: {
    phase?: "nomination" | "voting" | "announced";
    candidates?: Array<{ candidateId: string; word: string; votes: number }>;
    winner?: { candidateId: string; word: string; votes: number };
  };
};
