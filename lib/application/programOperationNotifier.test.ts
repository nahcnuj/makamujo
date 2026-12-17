import { describe, expect, it } from "bun:test";
import type { ProgramReport } from "../domain/program/report";
import { formatProgramReport } from "../domain/program/report";
import {
  createProgramOperationHealthAlert,
  createProgramOperationNotifier,
  formatProgramOperationAlert,
  PROGRAM_OPERATION_ALERT_KIND,
} from "./programOperationNotifier";

const report: ProgramReport = {
  id: "program-1-report-1",
  programId: "program-1",
  title: "テスト企画",
  outcome: "needsAttention",
  headline: "「テスト企画」に確認が必要です",
  details: "経過: preparing",
  anomalies: ["承認待ち: plan"],
  at: 1000,
};

describe("createProgramOperationNotifier", () => {
  it("maps a program report to the health alert webhook path", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const notify = createProgramOperationNotifier({
      url: "https://discord.com/api/webhooks/1/abc",
      post: async (url, init) => {
        calls.push({ url, init });
        return { ok: true, status: 204 };
      },
      log: { error: () => {}, warn: () => {} },
    });

    await notify(report);

    expect(calls).toHaveLength(1);
    const body = JSON.parse(String(calls[0]?.init.body)) as Record<
      string,
      unknown
    >;
    expect(body.kind).toBe("program-operation");
    expect(body.summary).toBe("「テスト企画」に確認が必要です");
    expect(String(body.detail)).toContain("承認待ち: plan");
  });

  it("still logs when no webhook is configured", async () => {
    const errors: string[] = [];
    const notify = createProgramOperationNotifier({
      log: { error: (...args) => errors.push(args.join(" ")) },
    });

    await notify(report);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("[HEALTH-ALERT]");
    expect(errors[0]).toContain("program-operation");
  });
});

describe("program operation alert mapping", () => {
  it("maps a report to a program-operation alert", () => {
    const alert = createProgramOperationHealthAlert(report);
    expect(PROGRAM_OPERATION_ALERT_KIND).toBe("program-operation");
    expect(alert.kind).toBe("program-operation");
    expect(alert.summary).toBe(report.headline);
    expect(alert.detail).toBe(formatProgramReport(report));
    expect(alert.detectedAtMs).toBe(report.at);
  });

  it("formats the alert as a health alert line", () => {
    const alert = createProgramOperationHealthAlert(report);
    const line = formatProgramOperationAlert(alert);
    expect(line).toContain("[HEALTH-ALERT]");
    expect(line).toContain("program-operation");
    expect(line).toContain(report.headline);
  });
});
