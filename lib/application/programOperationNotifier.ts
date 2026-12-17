/**
 * Program operation の報告を人間に届ける。
 *
 * health alert と同じ webhook 経路（MAKAMUJO_HEALTH_WEBHOOK_URL）を使い、
 * 未設定なら journal に残す。ProgramReport と HealthAlert の変換はここに
 * 閉じる（domain は application に依存しない層のままにする）。
 */

import {
  formatProgramReport,
  type ProgramReport,
} from "../domain/program/report";
import {
  createWebhookNotifier,
  type HealthAlert,
  type HealthAlertKind,
  type WebhookNotifierOptions,
} from "./healthNotification";

/** Program operation 報告を人間が受け取る口。 */
export type ProgramOperationReportNotifier = (
  report: ProgramReport,
) => Promise<void>;

/** Program operation 報告用の alert kind。 */
export const PROGRAM_OPERATION_ALERT_KIND: HealthAlertKind =
  "program-operation";

export const createProgramOperationHealthAlert = (
  report: ProgramReport,
): HealthAlert => ({
  kind: PROGRAM_OPERATION_ALERT_KIND,
  summary: report.headline,
  detail: formatProgramReport(report),
  detectedAtMs: report.at,
});

export const createProgramOperationNotifier = (
  options: WebhookNotifierOptions = {},
): ProgramOperationReportNotifier => {
  const alertNotifier = createWebhookNotifier(options);
  return async (report: ProgramReport): Promise<void> => {
    await alertNotifier(createProgramOperationHealthAlert(report));
  };
};
