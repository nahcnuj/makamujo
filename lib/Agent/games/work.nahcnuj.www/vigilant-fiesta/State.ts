export type ScreenName = "title" | "playing" | "result" | "unknown";

export type State = {
  screen: ScreenName;
  /** Numeric approximation of the score for thresholds / legacy consumers. */
  score: number;
  /** Exact rational score as a fraction string ("a/b" or "a"), absent when unparseable. */
  scoreRational?: string;
  level: number;
  scoreText: string;
  levelText: string;
  url: string;
  title: string;
  selectedText: string;
  timestamp: number;
  /** Whether the GA consent button (#consent-accept) is visible and needs a tap before starting play. */
  consentRequired: boolean;
  /** Best score in this process / stream slot (枠内), as an exact fraction string. */
  sessionBest?: string;
  /** Best score across restarts (通算), as an exact fraction string. */
  allTimeBest?: string;
};
