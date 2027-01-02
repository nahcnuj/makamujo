import { resolve } from "node:path";
import type { ProgramOperationsPolicy } from "../lib/Agent";
import {
  createProgramOperationFileStore,
  PROGRAM_OPERATION_STATE_BASENAME,
} from "../lib/application/programOperationStore";
import {
  formatProgramReport,
  type ProgramReport,
} from "../lib/domain/program/report";
import type { ProgramScheduleRule } from "../lib/domain/program/schedule";

/** Human-facing notification port, structurally compatible with HealthNotifier. */
export type ProgramOperationNotifier = (alert: {
  kind: "program-operation";
  summary: string;
  detail: string;
  detectedAtMs: number;
}) => void | Promise<void>;

export type ProgramOperationWiring = {
  policy: ProgramOperationsPolicy;
  bindPublish: (publish: () => void) => void;
};

/**
 * Construct the policy ports injected into MakaMujo. No lifecycle or schedule
 * decisions live here; all of those belong to MakaMujo itself.
 */
export const createProgramOperationWiring = (
  options: {
    cwd?: string;
    notify?: ProgramOperationNotifier;
    log?: Pick<Console, "info">;
    store?: ProgramOperationsPolicy["store"];
    now?: () => number;
    rules?: readonly ProgramScheduleRule[];
  } = {},
): ProgramOperationWiring => {
  const log = options.log ?? console;
  const cwd = options.cwd ?? process.cwd();
  const store =
    options.store ??
    createProgramOperationFileStore(
      resolve(cwd, "var", PROGRAM_OPERATION_STATE_BASENAME),
    );
  let publish: () => void = () => {};

  const policy: ProgramOperationsPolicy = {
    // 年次ルール（#1792）を差し込むまで、本番ルールは空。機構だけを有効にする。
    rules: options.rules ?? [],
    store,
    publish: () => {
      publish();
    },
    report: async (report: ProgramReport) => {
      log.info("[PROGRAM-OPERATION]", JSON.stringify(report));
      await options.notify?.({
        kind: "program-operation",
        summary: report.headline,
        detail: formatProgramReport(report),
        detectedAtMs: options.now?.() ?? Date.now(),
      });
    },
  };
  if (options.now !== undefined) {
    policy.now = options.now;
  }

  return {
    policy,
    bindPublish: (next) => {
      publish = next;
    },
  };
};
