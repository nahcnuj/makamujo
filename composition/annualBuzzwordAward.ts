/**
 * 年末の流行語大賞を定例で回す配線。
 *
 * 外部依存（時刻・モデル統計・履歴ストア・発話・タイマー）はすべて差し替え口に
 * してある。CI の単体テストではテストダブルを渡して `tick()` を直接呼び、
 * 実タイマー / ブラウザ / TTS を使わずに year 判定と冪等性を検証する。
 */

import {
  type AnnualAwardResult,
  type AwardAnnouncement,
  type AwardHistory,
  advanceAnnualAward,
} from "../lib/domain/buzzword/annualAward";
import type { TokenStat } from "../lib/domain/buzzword/candidates";

/** 1 時間ごとに確認すれば、12月の最初の起動でその年の企画が始まる。 */
export const DEFAULT_ANNUAL_AWARD_INTERVAL_MS = 60 * 60 * 1_000;

export type AnnualAwardPorts = {
  clock: () => Date;
  readTokenStats: () => readonly TokenStat[];
  loadHistory: () => AwardHistory;
  saveHistory: (history: AwardHistory) => void;
  announce: (announcement: AwardAnnouncement) => void | Promise<void>;
  onError?: (error: unknown) => void;
  limit?: number;
};

export type AnnualAwardRunner = {
  tick: () => Promise<AnnualAwardResult | undefined>;
};

/**
 * 1 回の確認を外部依存ごと差し替えられる形にしたランナー。
 * 二重起動（タイマーと起動直後の tick）でも 1 年目の記録が 2 つにならないよう、
 * 実行中は次の tick をスキップする。
 */
export const createAnnualAwardRunner = (
  ports: AnnualAwardPorts,
): AnnualAwardRunner => {
  let running = false;
  return {
    tick: async () => {
      if (running) return undefined;
      running = true;
      try {
        const result = advanceAnnualAward({
          now: ports.clock(),
          stats: ports.readTokenStats(),
          history: ports.loadHistory(),
          limit: ports.limit,
        });
        if (!result.changed) return result;
        // 記録を先に残す。発話が失敗しても翌年の再実行で重複発表しないため。
        ports.saveHistory(result.history);
        for (const announcement of result.announcements) {
          await ports.announce(announcement);
        }
        return result;
      } catch (err) {
        ports.onError?.(err);
        return undefined;
      } finally {
        running = false;
      }
    },
  };
};

export type AnnualAwardTimer = { cancel: () => void };
export type AnnualAwardScheduler = (
  tick: () => void,
  intervalMs: number,
) => AnnualAwardTimer;

const defaultScheduler: AnnualAwardScheduler = (tick, intervalMs) => {
  const handle = setInterval(tick, intervalMs);
  return { cancel: () => clearInterval(handle) };
};

/**
 * 起動直後に 1 回確認し、以後は intervalMs ごとに確認する。
 * scheduler を渡せばテストで tick の発火を制御できる。
 */
export const startAnnualAward = (
  ports: AnnualAwardPorts,
  options: {
    intervalMs?: number;
    scheduler?: AnnualAwardScheduler;
    runImmediately?: boolean;
  } = {},
): { runner: AnnualAwardRunner; timer: AnnualAwardTimer } => {
  const runner = createAnnualAwardRunner(ports);
  const timer = (options.scheduler ?? defaultScheduler)(() => {
    void runner.tick();
  }, options.intervalMs ?? DEFAULT_ANNUAL_AWARD_INTERVAL_MS);
  if (options.runImmediately !== false) void runner.tick();
  return { runner, timer };
};
