/** MakaMujo が所有する番組運営の状態。永続化そのものはポートへ閉じる。 */

import type { ProgramRecord } from "./lifecycle";
import type { ProgramReport } from "./report";

/** 報告は直近だけを残す。長期運用で state が際限なく増えないようにする。 */
export const PROGRAM_REPORT_HISTORY_LIMIT = 100;

export type ProgramOperationState = {
  programs: ProgramRecord[];
  /** スケジュールの行動を一度だけ処理するための key。 */
  completedScheduleActions: string[];
  reports: ProgramReport[];
};

export const createEmptyProgramOperationState = (): ProgramOperationState => ({
  programs: [],
  completedScheduleActions: [],
  reports: [],
});

/** 外部依存（ファイルストア等）をテストで差し替えるためのポート。 */
export type ProgramOperationStore = {
  load: () => ProgramOperationState;
  save: (state: ProgramOperationState) => void;
};

/** 同じ ID の報告は一度だけ残し、古いものから捨てる。 */
export const appendProgramReport = (
  state: ProgramOperationState,
  report: ProgramReport,
): ProgramOperationState => {
  if (state.reports.some((entry) => entry.id === report.id)) {
    return state;
  }
  return {
    ...state,
    reports: [report, ...state.reports].slice(0, PROGRAM_REPORT_HISTORY_LIMIT),
  };
};
