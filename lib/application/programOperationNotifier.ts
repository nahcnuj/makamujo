/**
 * Program operation の報告を人間に届ける。
 *
 * health alert と同じ webhook 経路（MAKAMUJO_HEALTH_WEBHOOK_URL）を使い、
 * 未設定なら journal に残す。ProgramReport の変換と送信はここに閉じる
 * （domain は application に依存しない層のままにする）。
 */

import {
  formatProgramReport,
  type ProgramReport,
} from "../domain/program/report";
import {
  HEALTH_ALERT_MARKER,
  type HttpPost,
  resolveWebhookUrl,
  type WebhookNotifierOptions,
} from "./healthNotification";

/** Program operation 報告を人間が受け取る口。 */
export type ProgramOperationReportNotifier = (
  report: ProgramReport,
) => Promise<void>;

/** Program operation 報告用の alert kind。 */
export const PROGRAM_OPERATION_ALERT_KIND = "program-operation" as const;

export interface ProgramOperationAlert {
  kind: typeof PROGRAM_OPERATION_ALERT_KIND;
  summary: string;
  detail: string;
  detectedAtMs: number;
}

export const createProgramOperationHealthAlert = (
  report: ProgramReport,
): ProgramOperationAlert => ({
  kind: PROGRAM_OPERATION_ALERT_KIND,
  summary: report.headline,
  detail: formatProgramReport(report),
  detectedAtMs: report.at,
});

export const formatProgramOperationAlert = (
  alert: ProgramOperationAlert,
): string =>
  `${HEALTH_ALERT_MARKER} ${alert.kind} ${alert.summary} ${alert.detail.replace(/\s+/g, " ").trim()}`.trim();

/**
 * 報告を webhook へ投稿し、常に journal にも 1 行残す。通知の失敗は
 * 報告処理を止めない（warning に留める）。
 */
export const createProgramOperationNotifier = (
  options: WebhookNotifierOptions = {},
): ProgramOperationReportNotifier => {
  const log = options.log ?? console;
  const post: HttpPost =
    options.post ??
    (async (url, init) => {
      const response = await globalThis.fetch(url, init);
      return { ok: response.ok, status: response.status };
    });
  const url = resolveWebhookUrl(options.url);
  return async (report: ProgramReport): Promise<void> => {
    const alert = createProgramOperationHealthAlert(report);
    const line = formatProgramOperationAlert(alert);
    log.error(line);
    if (url === undefined) return;
    try {
      const response = await post(url, {
        method: "POST",
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: line,
          kind: alert.kind,
          summary: alert.summary,
          detail: alert.detail,
          detectedAtMs: new Date(alert.detectedAtMs).toISOString(),
        }),
      });
      if (!response.ok) {
        log.warn?.(
          `[WARN] program operation alert webhook rejected the notification (${response.status})`,
        );
      }
    } catch (error) {
      log.warn?.(
        "[WARN] failed to send the program operation alert webhook:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
};
