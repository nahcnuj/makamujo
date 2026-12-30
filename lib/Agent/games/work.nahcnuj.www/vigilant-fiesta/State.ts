export type ScreenName = "title" | "playing" | "result" | "unknown";

export type State = {
  screen: ScreenName;
  score: number;
  level: number;
  scoreText: string;
  levelText: string;
  url: string;
  title: string;
  selectedText: string;
  timestamp: number;
  /** Whether the GA consent button (#consent-accept) is visible and needs a tap before starting play. */
  consentRequired: boolean;
  /** Best score in this process / stream slot (枠内). */
  sessionBest?: number;
  /** Best score across restarts (通算). */
  allTimeBest?: number;
};
