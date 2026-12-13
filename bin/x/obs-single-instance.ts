/**
 * `bin/x/obs` から呼ばれる単一インスタンスの門番。
 *
 * 終了コード:
 * - 0: OBS を起動してよい（既存インスタンス無し / reclaim 済み / 判定不能）
 * - 2: 既存インスタンスが残っているので起動しない（呼び出し側は launch せず
 *      exit 0 で終わり、systemd の Restart= に再試行を任せる）
 *
 * 判定不能のときに起動側へ倒すのは、門番の故障で配信が永久に始まらないより、
 * 従来どおり OBS を起動する方が被害が小さいため。
 */

import {
  resolveObsSingleInstanceGuardEnv,
  waitForExclusiveObsInstance,
} from "../../composition/obsSingleInstanceGuard";

const main = async (): Promise<number> => {
  const env = resolveObsSingleInstanceGuardEnv();
  try {
    const decision = await waitForExclusiveObsInstance({
      waitBudgetMs: env.waitBudgetMs,
      reclaimGraceMs: env.reclaimGraceMs,
      reclaim: env.reclaim,
    });
    if (decision.action === "launch") {
      if (decision.reclaimed.length > 0) {
        const pids = decision.reclaimed
          .map((instance) => instance.pid)
          .join(", ");
        console.warn(
          `[WARN] reclaimed the OBS single-instance socket from pid ${pids} after ${decision.waitedMs}ms`,
        );
      }
      return 0;
    }
    const pids = decision.instances.map((instance) => instance.pid).join(", ");
    console.warn(
      `[WARN] OBS is still running (pid ${pids}); refusing to launch a second instance that would show the already-running dialog`,
    );
    return 2;
  } catch (error) {
    console.warn(
      "[WARN] the OBS single-instance guard failed; launching OBS anyway:",
      error instanceof Error ? error.message : String(error),
    );
    return 0;
  }
};

process.exit(await main());
