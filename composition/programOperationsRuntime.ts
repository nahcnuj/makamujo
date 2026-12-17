/**
 * 番組運営の周期起動と環境設定。スケジュール判定・状態遷移は純関数 /
 * アプリケーション層にあり、ここではタイマーと外部依存の結びつけだけを持つ。
 */

import { resolve } from "node:path";
import {
  type ProgramOperationPorts,
  ProgramOperationsService,
} from "../lib/application/ProgramOperationsService";
import { createProgramOperationNotifier } from "../lib/application/programOperationNotifier";
import {
  createFileProgramOperationStore,
  PROGRAM_OPERATION_STATE_BASENAME,
} from "../lib/application/programOperationStore";
import type { ProgramAnnouncement } from "../lib/domain/program/announcement";
import {
  formatProgramReport,
  type ProgramReport,
} from "../lib/domain/program/report";

export const DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS = 60_000;

export const isProgramOperationsEnabled = (
  env: NodeJS.ProcessEnv = process.env,
): boolean => env.PROGRAM_OPERATIONS_ENABLED === "1";

export const resolveProgramOperationsIntervalMs = (
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const raw = Number.parseInt(
    env.PROGRAM_OPERATIONS_CHECK_INTERVAL_MS ?? "",
    10,
  );
  return Number.isFinite(raw) && raw > 0
    ? raw
    : DEFAULT_PROGRAM_OPERATIONS_CHECK_INTERVAL_MS;
};

export type ProgramOperationsRuntime = {
  service: ProgramOperationsService;
  stop: () => void;
};

/**
 * 起動時に一度、あとは周期ごとに tick する。tick の例外は握りつぶさず
 * ログに残して次の周期へ進める（周期的処理が黙って止まらないように）。
 */
export const startProgramOperationsRuntime = (
  ports: ProgramOperationPorts,
  intervalMs: number = resolveProgramOperationsIntervalMs(),
): ProgramOperationsRuntime => {
  const service = new ProgramOperationsService(ports);
  const log = ports.log ?? console;
  const tick = () => {
    void service.tick().catch((err) => {
      log.warn(
        `[WARN] program operations tick failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  return {
    service,
    stop: () => clearInterval(timer),
  };
};

export type ProgramOperationsEnvironmentOptions = {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  now?: () => number;
  speak: (text: string) => Promise<void>;
  publish: (announcement: ProgramAnnouncement | undefined) => void;
  /** 追加の報告先（ログ・webhook の後で呼ぶ）。 */
  report?: (report: ProgramReport) => void | Promise<void>;
  log?: Pick<Console, "info" | "log" | "warn" | "error">;
  intervalMs?: number;
};

/**
 * 環境変数・実ファイルストア・既存の webhook 通知を組み合わせて番組運営を
 * 起動する。無効時は何も起動せず undefined を返す（観測可能な挙動を変えない）。
 */
export const startProgramOperationsFromEnvironment = (
  options: ProgramOperationsEnvironmentOptions,
): ProgramOperationsRuntime | undefined => {
  const env = options.env ?? process.env;
  const log = options.log ?? console;
  if (!isProgramOperationsEnabled(env)) {
    log.info(
      "[INFO] program operations are disabled; set PROGRAM_OPERATIONS_ENABLED=1 to enable scheduled plans",
    );
    return undefined;
  }
  const notifier = createProgramOperationNotifier({
    url: env.MAKAMUJO_HEALTH_WEBHOOK_URL,
    log: options.log,
  });
  const ports: ProgramOperationPorts = {
    rules: [],
    now: options.now ?? (() => Date.now()),
    store: createFileProgramOperationStore(
      resolve(
        options.cwd ?? process.cwd(),
        "var",
        PROGRAM_OPERATION_STATE_BASENAME,
      ),
    ),
    speak: options.speak,
    publish: options.publish,
    report: async (report) => {
      log.info(
        `[INFO] program operation report: ${formatProgramReport(report)}`,
      );
      await options.report?.(report);
      await notifier(report);
    },
    log: options.log,
  };
  return startProgramOperationsRuntime(
    ports,
    options.intervalMs ?? resolveProgramOperationsIntervalMs(env),
  );
};
