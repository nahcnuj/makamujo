#!/usr/bin/env bun
/**
 * 配信表示 :10 の OBS ウィンドウを、配信として切り出している領域の外へ保つ。
 *
 * `bin/x/obs` が OBS 本体を起動する前にバックグラウンドで開始する。OBS の
 * 再起動でこのプロセスも unit の control group ごと入れ替わる。判定と
 * xdotool の呼び出しは `composition/streamDisplayGuard.ts` にあり、ここは
 * 環境変数から周期を読んで常駐させるだけ。
 */

import {
  type StreamDisplayGuardOptions,
  startStreamDisplayGuard,
} from "../../composition/streamDisplayGuard";

const parsePositive = (raw: string | undefined): number | undefined => {
  if (raw === undefined) return undefined;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const options: StreamDisplayGuardOptions = {
  intervalMs: parsePositive(process.env.STREAM_DISPLAY_GUARD_INTERVAL_MS),
  errorLogIntervalMs: parsePositive(
    process.env.STREAM_DISPLAY_GUARD_ERROR_LOG_INTERVAL_MS,
  ),
};

console.log(
  `[INFO] OBS window guard started (DISPLAY=${process.env.DISPLAY ?? "unset"})`,
);
const guard = startStreamDisplayGuard(options);

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
  process.on(signal, () => {
    console.log(`[INFO] OBS window guard received ${signal}`);
    guard.stop();
    process.exit(0);
  });
}
