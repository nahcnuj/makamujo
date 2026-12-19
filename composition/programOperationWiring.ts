import { resolve } from "node:path";
import type { ProgramOperationsPolicy } from "../lib/Agent";
import { createWebhookNotifier } from "../lib/application/healthNotification";
import {
  createProgramOperationStore,
  PROGRAM_OPERATION_STATE_BASENAME,
} from "../lib/application/programOperationStore";
import {
  formatProgramReport,
  type ProgramReport,
} from "../lib/domain/program/report";

export type ProgramOperationWiring = {
  policy: ProgramOperationsPolicy;
  bindPublish: (publish: () => void) => void;
};

/**
 * Composition wiring for agent-led program operations.
 *
 * The agent owns the lifecycle decisions and state transitions; this wires
 * infrastructure (file store, webhook notifier, publish callback) into the
 * policy injected into `MakaMujo`.
 */
export const createProgramOperationWiring = (
  options: {
    cwd?: string;
    webhookUrl?: string;
    log?: Pick<Console, "info">;
    store?: ProgramOperationsPolicy["store"];
    now?: () => number;
  } = {},
): ProgramOperationWiring => {
  const log = options.log ?? console;
  const cwd = options.cwd ?? process.cwd();
  const store =
    options.store ??
    createProgramOperationStore(
      resolve(cwd, "var", PROGRAM_OPERATION_STATE_BASENAME),
    );
  const notifier = createWebhookNotifier({ url: options.webhookUrl });
  let publish: () => void = () => {};

  const policy: ProgramOperationsPolicy = {
    // 年次ルール（#1792）を差し込むまで、本番ルールは空。機構だけを有効にする。
    rules: [],
    store,
    publish: () => {
      publish();
    },
    report: async (report: ProgramReport) => {
      log.info("[PROGRAM-OPERATION]", JSON.stringify(report));
      await notifier({
        kind: "program-operation",
        summary: report.headline,
        detail: formatProgramReport(report),
        detectedAtMs: Date.now(),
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
