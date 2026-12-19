import type { DisplayedStatistics } from "../domain/broadcasting/watchPageStatistics";

/**
 * Comment-tracking state that must survive process restarts so the
 * delivery-voltage gauge keeps its baseline and current count.
 */
export type StreamBaseline = {
  /** Final comment count of the previous stream (voltage max baseline). */
  previousStreamCommentCount: number;
  /** Active program URL, so the same broadcast keeps counting after restart. */
  currentProgramUrl?: string;
  /** Last observed comment number of the active program. */
  currentProgramLatestCommentNo: number;
  /**
   * When the last comment was received, surviving process restarts so the
   * 5-minute silence threshold is not reset on restart.
   * Persisted as a Date (ISO string in JSON).
   */
  lastCommentAt?: Date;
  /** Retained watch page statistics from the previous session, surviving restarts. */
  retainedStatistics?: DisplayedStatistics | undefined;
};


export const toDate = (value: unknown): Date | undefined => {
  if (value === null || value === undefined || typeof value === "boolean") {
    return undefined;
  }
  if (value instanceof Date) {
    return Number.isFinite(value.getTime()) ? new Date(value) : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return undefined;
    const parsed = new Date(trimmed);
    if (Number.isFinite(parsed.getTime())) return parsed;
    return undefined;
  }
  return undefined;
};
