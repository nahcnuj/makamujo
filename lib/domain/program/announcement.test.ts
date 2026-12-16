import { describe, expect, it } from "bun:test";
import {
  createProgramAnnouncement,
  isProgramAnnouncementVisible,
  PROGRAM_ANNOUNCEMENT_TTL_MS,
} from "./announcement";
import { createProgramRecord } from "./lifecycle";

const record = createProgramRecord({
  id: "program-1",
  title: "年末流行語大賞",
  description: "定例企画",
  at: 1_000,
});

const running = { ...record, phase: "running" as const };
const retrospective = { ...record, phase: "retrospective" as const };

describe("program announcement", () => {
  it("builds a running announcement for the overlay and speech", () => {
    const announcement = createProgramAnnouncement(running, "running", 10_000);
    expect(announcement).toMatchObject({
      programId: "program-1",
      phase: "running",
      headline: "「年末流行語大賞」開催中！",
      speech: "ただいまから「年末流行語大賞」を始めます。",
      at: 10_000,
    });
  });

  it("includes the summary in the retrospective announcement", () => {
    const announcement = createProgramAnnouncement(
      retrospective,
      "retrospective",
      10_000,
      "コメント198件",
    );
    expect(announcement?.headline).toBe(
      "「年末流行語大賞」終了：コメント198件",
    );
    expect(announcement?.speech).toBe(
      "「年末流行語大賞」が終わりました。コメント198件",
    );
    expect(announcement?.summary).toBe("コメント198件");
  });

  it("does not announce a plan or an approved-but-not-started program", () => {
    expect(
      createProgramAnnouncement(record, "running", 10_000),
    ).toBeUndefined();
    expect(
      createProgramAnnouncement(
        { ...record, phase: "announced" },
        "running",
        10_000,
      ),
    ).toBeUndefined();
  });

  it("hides an announcement after its TTL", () => {
    const announcement = createProgramAnnouncement(running, "running", 10_000);
    expect(announcement).toBeDefined();
    if (announcement === undefined) return;
    expect(isProgramAnnouncementVisible(announcement, 10_000)).toBe(true);
    expect(
      isProgramAnnouncementVisible(
        announcement,
        10_000 + PROGRAM_ANNOUNCEMENT_TTL_MS,
      ),
    ).toBe(false);
  });
});
