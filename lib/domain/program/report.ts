/** 実施結果と異常を、人間が確認できる形にまとめる純関数。 */

import {
  APPROVAL_GATE_TARGET,
  type ApprovalGate,
  PROGRAM_PHASE_LABEL,
  type ProgramRecord,
} from "./lifecycle";

export type ProgramReportOutcome = "completed" | "needsAttention";

export type ProgramReport = {
  id: string;
  programId: string;
  title: string;
  outcome: ProgramReportOutcome;
  headline: string;
  details: string;
  anomalies: string[];
  at: number;
};

export const createProgramReport = (
  record: ProgramRecord,
  options: { anomalies?: readonly string[]; at: number },
): ProgramReport => {
  const anomalies = (options.anomalies ?? []).filter(
    (message) => message.trim().length > 0,
  );
  const outcome: ProgramReportOutcome =
    anomalies.length > 0 ? "needsAttention" : "completed";
  const headline =
    outcome === "needsAttention"
      ? `「${record.title}」に確認が必要です`
      : `「${record.title}」が完了しました`;
  const steps = record.history
    .map((entry) => entry.to)
    .filter((phase) => phase !== "planning");
  const details = `経過: ${steps.join(" → ") || "立案のみ"}`;
  const report: ProgramReport = {
    id: `${record.id}-report-${options.at}`,
    programId: record.id,
    title: record.title,
    outcome,
    headline,
    details,
    anomalies: [...anomalies],
    at: options.at,
  };
  return report;
};

/** ログや外部報告の本文。異常はひとつずつ行を変える。 */
export const formatProgramReport = (report: ProgramReport): string => {
  const lines = [`${report.headline} (${report.programId})`, report.details];
  for (const anomaly of report.anomalies) {
    lines.push(`- ${anomaly}`);
  }
  return lines.join("\n");
};

/**
 * ゲートで止まっている企画を、人間への通知（報告）としてまとめる。
 * `id` は呼び出しごとに変えないので、同じ企画の待機は一度だけ報告される。
 */
export const createPendingApprovalReport = (
  program: ProgramRecord,
  gate: ApprovalGate,
  at: number,
): ProgramReport => {
  const targetPhase = APPROVAL_GATE_TARGET[gate];
  return {
    id: `${program.id}-pending-${gate}`,
    programId: program.id,
    title: program.title,
    outcome: "needsAttention",
    headline: `「${program.title}」の${PROGRAM_PHASE_LABEL[targetPhase]}の承認待ち`,
    details: `ゲート ${gate}（対象: ${targetPhase}）。承認をお願いします。`,
    anomalies: [`承認待ち: ${gate}`],
    at,
  };
};
