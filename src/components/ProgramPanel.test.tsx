import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import type { ProgramAnnouncement } from "../../lib/domain/program/announcement";
import { PROGRAM_ANNOUNCEMENT_TTL_MS } from "../../lib/domain/program/announcement";
import { ProgramPanel } from "./ProgramPanel";

const running: ProgramAnnouncement = {
  id: "program-1-running-1000",
  programId: "program-1",
  title: "年末流行語大賞",
  phase: "running",
  headline: "「年末流行語大賞」開催中！",
  speech: "ただいまから「年末流行語大賞」を始めます。",
  at: 1_000,
};

describe("ProgramPanel", () => {
  it("renders the active announcement with an icon", () => {
    const html = renderToString(
      <ProgramPanel announcement={running} now={2_000} />,
    );
    expect(html).toContain("data-program-panel");
    expect(html).toContain("「年末流行語大賞」開催中！");
    expect(html).toContain("🎤");
  });

  it("renders nothing when there is no announcement or it expired", () => {
    expect(renderToString(<ProgramPanel now={2_000} />)).toBe("");
    expect(
      renderToString(
        <ProgramPanel
          announcement={running}
          now={1_000 + PROGRAM_ANNOUNCEMENT_TTL_MS}
        />,
      ),
    ).toBe("");
  });

  it("uses a different icon for the retrospective", () => {
    const html = renderToString(
      <ProgramPanel
        announcement={{
          ...running,
          phase: "retrospective",
          headline: "終了しました",
        }}
        now={2_000}
      />,
    );
    expect(html).toContain("📝");
  });
});
