/**
 * Pure speech planning for 落ち物パズルゲーム・蘇 (vigilant-fiesta).
 * Application layer applies side effects (TTS / learn).
 */
import { Rational } from "./Rational";

export type VigilantFiestaSight = {
  screen?: unknown;
  score?: unknown;
  scoreRational?: unknown;
  level?: unknown;
};

/** Score thresholds that trigger a one-shot milestone line. */
export const SCORE_MILESTONES = [
  100, 500, 1_000, 2_000, 5_000, 10_000,
] as const;

const asRational = (value: unknown): Rational | undefined => {
  const parsed = Rational.fromJSON(value);
  return parsed && Number.isFinite(parsed.toNumber()) ? parsed : undefined;
};

const asFiniteNumber = (value: unknown): number | undefined => {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return value;
};

const asScreen = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  return value;
};

/** Integer scores use grouped digits; fractions use decimals only (as in share text). */
const formatScore = (score: Rational): string => {
  if (!score.isInteger()) return score.toDecimalFixed();
  const asNumber = score.toNumber();
  return Number.isSafeInteger(asNumber)
    ? new Intl.NumberFormat("ja-JP").format(asNumber)
    : score.toFractionString();
};

/**
 * Diff previous vs next sight and return scripted utterances (may be empty).
 * Order is start → level-up → milestones → game-over.
 */
export const planVigilantFiestaSpeeches = (
  previous: VigilantFiestaSight | undefined,
  next: VigilantFiestaSight,
): readonly string[] => {
  const speeches: string[] = [];
  const prevScreen = asScreen(previous?.screen);
  const nextScreen = asScreen(next.screen);
  const prevScore = asRational(previous?.scoreRational || previous?.score);
  const nextScore = asRational(next.scoreRational || next.score);
  const prevLevel = asFiniteNumber(previous?.level);
  const nextLevel = asFiniteNumber(next.level);

  const enteredPlaying =
    nextScreen === "playing" &&
    prevScreen !== "playing" &&
    (prevScreen === "title" ||
      prevScreen === "result" ||
      prevScreen === undefined);

  if (enteredPlaying) {
    speeches.push("落ち物パズル、スタート！");
  }

  if (
    nextScreen === "playing" &&
    nextLevel !== undefined &&
    prevLevel !== undefined &&
    nextLevel > prevLevel
  ) {
    speeches.push(`レベル${formatScore(Rational.of(nextLevel))}になりました！`);
  }

  if (nextScreen === "playing" && nextScore !== undefined) {
    const baseline = prevScore ?? Rational.zero();
    for (const milestone of SCORE_MILESTONES) {
      const threshold = Rational.of(milestone);
      if (
        baseline.compare(threshold) < 0 &&
        nextScore.compare(threshold) >= 0
      ) {
        speeches.push(`スコアが${formatScore(threshold)}点を超えました！`);
      }
    }
  }

  if (nextScreen === "result" && prevScreen !== "result") {
    if (nextScore !== undefined) {
      speeches.push(
        `ゲームオーバー！スコアは${formatScore(nextScore)}点でした。`,
      );
    } else {
      speeches.push("ゲームオーバー！");
    }
  }

  return speeches;
};
