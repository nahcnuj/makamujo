import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import {
  PROGRAM_ANNOUNCEMENT_TTL_MS,
  type ProgramAnnouncement,
} from "../../lib/domain/program/announcement";
import { ProgramAnnouncementPanel } from "./ProgramAnnouncementPanel";

const AT = 10_000;

const running: ProgramAnnouncement = {
  id: "yearly-test:1-running-10000",
  programId: "yearly-test:1",
  title: "流行語大賞",
  phase: "running",
  headline: "「流行語大賞」開催中！",
  speech: "ただいまから「流行語大賞」を始めます。",
  at: AT,
};

describe("ProgramAnnouncementPanel", () => {
  it("renders an approved program headline while the TTL is active", () => {
    const html = renderToString(
      <ProgramAnnouncementPanel
        announcement={running}
        now={AT + PROGRAM_ANNOUNCEMENT_TTL_MS - 1}
      />,
    );

    expect(html).toContain("「流行語大賞」開催中！");
    expect(html).toContain('data-program-announcement-phase="running"');
  });

  it("renders nothing once the TTL has elapsed", () => {
    const html = renderToString(
      <ProgramAnnouncementPanel
        announcement={running}
        now={AT + PROGRAM_ANNOUNCEMENT_TTL_MS}
      />,
    );

    expect(html).toBe("");
  });

  it("renders nothing when there is no announcement", () => {
    expect(renderToString(<ProgramAnnouncementPanel />)).toBe("");
  });
});
