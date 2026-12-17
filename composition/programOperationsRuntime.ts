/**
 * 番組運営の周期起動と環境設定。スケジュール判定・状態遷移は純関数 /
 * アプリケーション層にあり、ここではタイマーと外部依存の結びつけだけを持つ。
 */

import {
  type ProgramOperationPorts,
  ProgramOperationsService,
} from "../lib/application/ProgramOperationsService";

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
