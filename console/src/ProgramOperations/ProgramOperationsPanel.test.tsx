/** @jsxImportSource hono/jsx */
import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import type { ProgramOperationSnapshot } from "../../../lib/application/ProgramOperationsService";
import { ProgramOperationsPanel } from "./ProgramOperationsPanel";

const snapshot: ProgramOperationSnapshot = {
  programs: [],
  reports: [
    {
      id: "program-1-report-9000",
      programId: "program-1",
      title: "年末流行語大賞",
      outcome: "needsAttention",
      headline: "「年末流行語大賞」に確認が必要です",
      details: "経過: preparing → announced",
      anomalies: ["告知の承認が間に合わず開始できませんでした"],
      at: 9_000,
    },
  ],
  pendingApprovals: [
    {
      programId: "program-1",
      title: "年末流行語大賞",
      gate: "announcement",
      targetPhase: "announced",
      headline: "告知の承認をお願いします",
      announcementDraft: {
        headline: "まもなく「年末流行語大賞」が始まります",
        speech: "まもなく始まります",
      },
    },
  ],
};

describe("ProgramOperationsPanel", () => {
  it("renders pending approvals with the draft and an anomaly report", () => {
    const html = renderToString(<ProgramOperationsPanel snapshot={snapshot} />);
    expect(html).toContain("data-program-operations");
    expect(html).toContain("年末流行語大賞 / 告知の承認");
    expect(html).toContain("まもなく「年末流行語大賞」が始まります");
    expect(html).toContain('data-approve="program-1:announcement"');
    expect(html).toContain("⚠️");
    expect(html).toContain("「年末流行語大賞」に確認が必要です");
  });

  it("renders an empty state without an approval", () => {
    const html = renderToString(
      <ProgramOperationsPanel
        snapshot={{ programs: [], pendingApprovals: [], reports: [] }}
      />,
    );
    expect(html).toContain("承認待ちはありません。");
    expect(html).not.toContain("data-approve");
  });

  it("shows an error passed from the host", () => {
    const html = renderToString(
      <ProgramOperationsPanel error="番組運営の状態を取得できませんでした。" />,
    );
    expect(html).toContain('role="alert"');
    expect(html).toContain("番組運営の状態を取得できませんでした。");
  });
});
