import { describe, expect, it } from "bun:test";
import {
  findDueProgramScheduleActions,
  JST_OFFSET_MS,
  occurrenceStartUtcMs,
  type ProgramScheduleRule,
  scheduleActionKey,
} from "./schedule";

const yearlyRule: ProgramScheduleRule = {
  id: "yearly-example",
  title: "定例企画の例",
  description: "スケジュール機構を確認するための架空の定例企画",
  month: 11,
  day: 15,
  hour: 20,
  minute: 0,
  durationMinutes: 60,
  planLeadMs: 7 * 24 * 60 * 60_000,
  announcementLeadMs: 24 * 60 * 60_000,
};

const START_2026 = Date.UTC(2026, 10, 15, 20) - JST_OFFSET_MS;

describe("program schedule", () => {
  it("converts a JST yearly rule into an epoch millisecond start", () => {
    expect(occurrenceStartUtcMs(yearlyRule, 2026)).toBe(START_2026);
    expect(new Date(START_2026).toISOString()).toBe("2026-11-15T11:00:00.000Z");
  });

  it("skips years where the given date does not exist", () => {
    const leapRule: ProgramScheduleRule = { ...yearlyRule, month: 2, day: 29 };
    expect(occurrenceStartUtcMs(leapRule, 2026)).toBeUndefined();
    expect(occurrenceStartUtcMs(leapRule, 2028)).toBeDefined();
  });

  it("returns plan, announce, start and finish in chronological order", () => {
    const now = START_2026 + 65 * 60_000;
    const due = findDueProgramScheduleActions([yearlyRule], now, []);
    expect(due.map((action) => action.action)).toEqual([
      "plan",
      "announce",
      "start",
      "finish",
    ]);
    expect(due[0]?.dueAt).toBe(START_2026 - yearlyRule.planLeadMs);
    expect(due[1]?.dueAt).toBe(START_2026 - yearlyRule.announcementLeadMs);
    expect(due[2]?.dueAt).toBe(START_2026);
    expect(due[3]?.dueAt).toBe(START_2026 + 60 * 60_000);
  });

  it("does not return actions already marked as completed", () => {
    const now = START_2026 + 65 * 60_000;
    const completed = [
      scheduleActionKey(yearlyRule.id, "plan", START_2026),
      scheduleActionKey(yearlyRule.id, "announce", START_2026),
      scheduleActionKey(yearlyRule.id, "start", START_2026),
    ];
    const due = findDueProgramScheduleActions([yearlyRule], now, completed);
    expect(due.map((action) => action.action)).toEqual(["finish"]);
  });

  it("emits nothing before the plan is due", () => {
    const beforePlan = START_2026 - yearlyRule.planLeadMs - 1;
    expect(findDueProgramScheduleActions([yearlyRule], beforePlan, [])).toEqual(
      [],
    );
  });

  it("ignores an invalid clock and deduplicates across later ticks", () => {
    expect(findDueProgramScheduleActions([yearlyRule], Number.NaN, [])).toEqual(
      [],
    );
    const now = START_2026 + 60_000;
    const first = findDueProgramScheduleActions([yearlyRule], now, []);
    const keys = first.map((action) => action.key);
    expect(
      findDueProgramScheduleActions([yearlyRule], now + 60_000, keys),
    ).toEqual([]);
  });
});
