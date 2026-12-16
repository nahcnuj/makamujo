import {
  createContext,
  type PropsWithChildren,
  useContext,
  useState,
} from "hono/jsx/dom";
import type { Games } from "../../lib/Agent/games";
import type { AgentState } from "../../lib/Agent/State";
import type { BuzzwordAwardSnapshot } from "../../lib/domain/comments/BuzzwordAward";
import type { SupportAnnouncement } from "../../lib/domain/comments/SupportAnnouncement";
import { useInterval } from "../hooks/useInterval";
import { updateSpeechState } from "./speechState";

type Data = {
  speechLines: string[];
  silent: boolean;
  playing?: {
    name: keyof typeof Games;
    state: unknown;
  };
  streamState?: AgentState;
  commentCount?: number;
  previousStreamCommentCount?: number;
  nGram?: number;
  supportAnnouncements?: SupportAnnouncement[];
  buzzwordAward?: BuzzwordAwardSnapshot;
};

const AgentContext = createContext<Data>({
  speechLines: [],
  silent: false,
  supportAnnouncements: [],
  buzzwordAward: undefined,
});

export const useAgentContext = () => useContext(AgentContext);

/**
 * Updates speech state from an `/api/speech` response.
 * When `res` is `null` (fetch failed), no state update is performed so that
 * the last displayed speech text is preserved across transient API errors.
 */
export const updateSpeechStateFromSpeechApiResponse = (
  res: { speech?: string; silent?: boolean } | null,
  currentLines: string[],
  setSpeechLines: (lines: string[]) => void,
  setSilent: (silent: boolean) => void,
): void => {
  if (res === null) {
    return;
  }
  updateSpeechState(res, currentLines, setSpeechLines, setSilent);
};

/**
 * Updates stream state from an `/api/meta` response.
 * When `res` is `null` (fetch failed), no state update is performed so that
 * the last displayed stream state is preserved across transient API errors.
 */
export const setStreamStateFromMetaApiResponse = (
  res: {
    niconama?: AgentState;
    commentCount?: number;
    previousStreamCommentCount?: number;
    nGram?: number;
    supportAnnouncements?: SupportAnnouncement[];
    buzzwordAward?: BuzzwordAwardSnapshot;
  } | null,
  setStreamState: (state: AgentState | undefined) => void,
  setCommentCount: (count: number | undefined) => void,
  setPreviousStreamCommentCount: (count: number | undefined) => void,
  setNGram?: (nGram: number | undefined) => void,
  setSupportAnnouncements?: (announcements: SupportAnnouncement[]) => void,
  setBuzzwordAward?: (award: BuzzwordAwardSnapshot | undefined) => void,
): void => {
  if (res === null) {
    return;
  }
  setStreamState(res.niconama);
  setCommentCount(res.commentCount);
  setPreviousStreamCommentCount(res.previousStreamCommentCount);
  setNGram?.(res.nGram);
  setSupportAnnouncements?.(res.supportAnnouncements ?? []);
  setBuzzwordAward?.(res.buzzwordAward);
};

export const AgentProvider = ({ children }: PropsWithChildren) => {
  const [speechLines, setSpeechLines] = useState<string[]>([]);
  const [silent, setSilent] = useState(false);
  const [playing, setPlaying] = useState<Data["playing"]>();
  const [streamState, setStreamState] = useState<AgentState>();
  const [commentCount, setCommentCount] = useState<number>();
  const [previousStreamCommentCount, setPreviousStreamCommentCount] =
    useState<number>();
  const [nGram, setNGram] = useState<number>();
  const [supportAnnouncements, setSupportAnnouncements] = useState<
    SupportAnnouncement[]
  >([]);
  const [buzzwordAward, setBuzzwordAward] = useState<BuzzwordAwardSnapshot>();

  useInterval(100, async () => {
    const res = await fetch("/api/speech", {
      unix: "./var/api-speech.sock",
      signal: AbortSignal.timeout(1000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .catch((err) => {
        console.warn("[WARN]", err);
        return null;
      });
    updateSpeechStateFromSpeechApiResponse(
      res,
      speechLines,
      setSpeechLines,
      setSilent,
    );
  });

  useInterval(100, async () => {
    const res = await fetch("/api/game", {
      unix: "./var/api-game.sock",
      signal: AbortSignal.timeout(1000),
    })
      .then((res) => (res.ok ? res.json() : { error: "not ok" }))
      .catch((error) => ({ error }));
    if (res?.name) {
      setPlaying(res);
    }
  });

  useInterval(100, async () => {
    const res = await fetch("/api/meta", {
      unix: "./var/api-meta.sock",
      signal: AbortSignal.timeout(1000),
    })
      .then((res) => (res.ok ? res.json() : null))
      .catch((error) => {
        console.warn("[WARN]", error);
        return null;
      });
    setStreamStateFromMetaApiResponse(
      res,
      setStreamState,
      setCommentCount,
      setPreviousStreamCommentCount,
      setNGram,
      setSupportAnnouncements,
      setBuzzwordAward,
    );
  });

  return (
    <AgentContext.Provider
      value={{
        speechLines,
        silent,
        streamState,
        commentCount,
        previousStreamCommentCount,
        nGram,
        supportAnnouncements,
        buzzwordAward,
        playing,
      }}
    >
      {children}
    </AgentContext.Provider>
  );
};
