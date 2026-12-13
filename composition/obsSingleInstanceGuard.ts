/**
 * OBS の二重起動を防ぎ、配信画面へのダイアログ映り込みを断つ。
 *
 * OBS は起動時に `CheckIfAlreadyRunning` で既存インスタンスを探し、見つかると
 * "OBS is already running" ダイアログ（Launch Anyway / Cancel）を出す
 * （Linux では `@/com/obsproject <pid> <version>` の abstract unix socket と
 * `/proc/net/unix` の件数で判定する。`frontend/utility/platform-x11.cpp`）。
 * このダイアログは起動直後の OBS ウィンドウではなく**画面中央**に開くため、
 * :10 (2560x1440) の XSHM Display Capture が切り出している右上領域
 * （`cut_left=1280`, `cut_top=40`, y 40–760）に重なり、配信映像へそのまま
 * 映り込む。OBS 本体のウィンドウは `bin/start` が左下へ逃がしているが、
 * ダイアログにはその処理が効かない。
 *
 * そこで OBS を起動する前に、この abstract socket を保持している生きた
 * インスタンスが残っていないかを確認する。残っていれば、そのインスタンスが
 * 終了するのを待ってから起動する（待つ間に OBS を起動しなければ、OBS 自身の
 * 判定は走らずダイアログも出ない）。待ちきれないほど残っている場合は、
 * systemd から起動されたときに限り `reclaim` で古いインスタンスを終了させて
 * から起動する。Flatpak の OBS は unit の control group から外れて生き残る
 * ことがあり（`bin/stop` の `sweep_leftovers` が同じ前提で残骸を掃除して
 * いる）、その残骸が socket を握ったままだと `systemctl restart` を繰り返しても
 * 2 個目は起動できず、配信は止まったまま回復しない。`reclaim` はこの行き
 * 詰まりからの自動回復でもある。
 *
 * OBS を起動する側（`bin/x/obs`）がこのモジュールを CLI 経由で呼ぶ。
 * 外部依存（`/proc` の読み取り・プロセスの生死・シグナル・時間）はすべて
 * 差し替え可能な口にしてあり、ユニットテストは実プロセスを触らずに検証する。
 */

import { readFileSync } from "node:fs";

export interface ObsInstance {
  /** abstract socket を作った OBS 本体の PID。 */
  pid: number;
  /** socket 名に埋め込まれた OBS のバージョン（ログ用）。 */
  version: string;
}

/**
 * `/proc/net/unix` の内容から、abstract socket `@/com/obsproject <pid> <ver>`
 * を作っている OBS インスタンスを拾う。Path 列には空白を含む abstract 名が
 * そのまま並ぶので、行全体から名前の形を正規表現で探す。
 */
export const parseObsInstances = (procNetUnix: string): ObsInstance[] => {
  const instances: ObsInstance[] = [];
  const pattern = /@\/com\/obsproject\s+(\d+)\s+(\S+)/g;
  for (const match of procNetUnix.matchAll(pattern)) {
    const pid = Number.parseInt(match[1] ?? "", 10);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    instances.push({ pid, version: match[2] ?? "" });
  }
  return instances;
};

/**
 * 既定の口: `/proc/net/unix` を読む。読めない環境（Linux 以外・proc 無効）は
 * 判定材料なしとして空を返し、呼び出し側は通常どおり起動する。
 */
export const readObsInstancesFromProcNetUnix = (
  path = "/proc/net/unix",
): readonly ObsInstance[] => {
  try {
    return parseObsInstances(readFileSync(path, "utf8"));
  } catch {
    return [];
  }
};

export type ObsInstanceSignal = "TERM" | "KILL";

/**
 * 外部依存の差し替え口。テストは実プロセスに触れず、ここへ偽物を渡す。
 */
export interface ObsSingleInstanceGuardPorts {
  /** 現在 abstract socket を公開している OBS インスタンス一覧。 */
  readInstances: () => readonly ObsInstance[];
  /** PID がまだ生きているか。 */
  isProcessAlive: (pid: number) => boolean;
  /** PID へシグナルを送る。 */
  signalProcess: (pid: number, signal: ObsInstanceSignal) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
}

export interface ObsSingleInstanceGuardOptions
  extends Partial<ObsSingleInstanceGuardPorts> {
  /**
   * 既存インスタンスが終了するのを待つ上限。過ぎたら `reclaim` の判断へ進む。
   * 省略時は `OBS_SINGLE_INSTANCE_WAIT_MS` か既定値。
   */
  waitBudgetMs?: number;
  /** 待機中の確認間隔。 */
  pollIntervalMs?: number;
  /** `reclaim` で TERM を送ってから KILL へ進むまでの猶予。 */
  reclaimGraceMs?: number;
  /**
   * 待ちきれなかったインスタンスを終了させて起動を奪うか。systemd から起動
   * されたときだけ有効にする（`OBS_RECLAIM_STALE_INSTANCE=1`）。手動起動で
   * 勝手に既存の配信を落とさないための区別。
   */
  reclaim?: boolean;
  /** 自分自身やその親など、数えない PID。 */
  excludePids?: readonly number[];
  log?: Pick<Console, "log" | "warn" | "error">;
}

export type ObsSingleInstanceDecision =
  | {
      /** 既存インスタンスがいない（または reclaim で排除した）。起動してよい。 */
      action: "launch";
      waitedMs: number;
      reclaimed: readonly ObsInstance[];
    }
  | {
      /** 既存インスタンスが残っている。2 個目を起動しない。 */
      action: "deferred";
      waitedMs: number;
      instances: readonly ObsInstance[];
    };

export const DEFAULT_OBS_SINGLE_INSTANCE_WAIT_MS = 10_000;
export const DEFAULT_OBS_SINGLE_INSTANCE_POLL_MS = 500;
export const DEFAULT_OBS_RECLAIM_GRACE_MS = 5_000;

const describeInstances = (instances: readonly ObsInstance[]): string =>
  instances
    .map((instance) => `${instance.pid} (${instance.version})`)
    .join(", ");

/**
 * OBS を起動してよいかを決める。
 *
 * 1. abstract socket を持っている生きたインスタンスが無ければ即 `launch`。
 * 2. あれば `waitBudgetMs` まで、消えるのを待つ。
 * 3. 消えれば `launch`。
 * 4. 残っていて `reclaim` が無効なら `deferred`（呼び出し側は起動しない）。
 * 5. `reclaim` が有効なら TERM → 猶予 → KILL で排除し、socket が解放されたら
 *    `launch`。KILL 後も残るなら `deferred`。
 *
 * 待機・猶予中は毎回 `/proc/net/unix` を読み直す。PID の生死だけを見ると、
 * socket を閉じて終了処理中のプロセスを「まだ生きている」と数えて無駄に
 * 待ったり、逆に PID 再利用を取り違えたりするため、OBS 自身の判定と同じ
 * 材料（socket の有無）を正とする。
 */
export const waitForExclusiveObsInstance = async (
  options: ObsSingleInstanceGuardOptions = {},
): Promise<ObsSingleInstanceDecision> => {
  const log = options.log ?? console;
  const ports: ObsSingleInstanceGuardPorts = {
    readInstances: options.readInstances ?? readObsInstancesFromProcNetUnix,
    isProcessAlive:
      options.isProcessAlive ??
      ((pid) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch (error) {
          // EPERM は「存在するが触れない」なので生きている側に倒す。
          return (
            error instanceof Error && "code" in error && error.code === "EPERM"
          );
        }
      }),
    signalProcess:
      options.signalProcess ??
      ((pid, signal) => {
        process.kill(pid, signal === "TERM" ? "SIGTERM" : "SIGKILL");
      }),
    sleep: options.sleep ?? ((ms) => Bun.sleep(ms)),
    now: options.now ?? Date.now,
  };
  const exclude = new Set(options.excludePids ?? []);
  const waitBudgetMs =
    options.waitBudgetMs ?? DEFAULT_OBS_SINGLE_INSTANCE_WAIT_MS;
  const pollIntervalMs =
    options.pollIntervalMs ?? DEFAULT_OBS_SINGLE_INSTANCE_POLL_MS;
  const reclaimGraceMs = options.reclaimGraceMs ?? DEFAULT_OBS_RECLAIM_GRACE_MS;
  const startedAt = ports.now();

  /** socket を保持している生きたインスタンス。読み取り失敗は「無し」に倒す。 */
  const currentLiveInstances = (): readonly ObsInstance[] => {
    let instances: readonly ObsInstance[];
    try {
      instances = ports.readInstances();
    } catch (error) {
      log.warn(
        "[WARN] failed to read the OBS instance sockets; assuming none:",
        error instanceof Error ? error.message : String(error),
      );
      return [];
    }
    const live: ObsInstance[] = [];
    const seen = new Set<number>();
    for (const instance of instances) {
      if (exclude.has(instance.pid) || seen.has(instance.pid)) continue;
      seen.add(instance.pid);
      let alive = false;
      try {
        alive = ports.isProcessAlive(instance.pid);
      } catch {
        alive = false;
      }
      if (alive) live.push(instance);
    }
    return live;
  };

  /** `budgetMs` のあいだ、socket が空になるのを待つ。残った一覧を返す。 */
  const waitForExit = async (
    budgetMs: number,
  ): Promise<readonly ObsInstance[]> => {
    const deadline = ports.now() + budgetMs;
    for (;;) {
      const live = currentLiveInstances();
      if (live.length === 0) return [];
      const remaining = deadline - ports.now();
      if (remaining <= 0) return live;
      await ports.sleep(Math.min(pollIntervalMs, remaining));
    }
  };

  const initial = currentLiveInstances();
  if (initial.length === 0) {
    return {
      action: "launch",
      waitedMs: ports.now() - startedAt,
      reclaimed: [],
    };
  }

  log.warn(
    `[WARN] OBS is already running (pid ${describeInstances(initial)}); waiting up to ${waitBudgetMs}ms for it to exit before launching`,
  );
  const afterWait = await waitForExit(waitBudgetMs);
  if (afterWait.length === 0) {
    return {
      action: "launch",
      waitedMs: ports.now() - startedAt,
      reclaimed: [],
    };
  }

  if (options.reclaim !== true) {
    return {
      action: "deferred",
      waitedMs: ports.now() - startedAt,
      instances: afterWait,
    };
  }

  log.warn(
    `[WARN] OBS did not exit within ${waitBudgetMs}ms (pid ${describeInstances(afterWait)}); reclaiming the single-instance socket`,
  );
  const reclaimed: ObsInstance[] = [...afterWait];
  for (const instance of afterWait) {
    try {
      ports.signalProcess(instance.pid, "TERM");
    } catch (error) {
      log.error(
        `[ERROR] failed to terminate the stale OBS instance ${instance.pid}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  const afterTerm = await waitForExit(reclaimGraceMs);
  if (afterTerm.length === 0) {
    return { action: "launch", waitedMs: ports.now() - startedAt, reclaimed };
  }

  log.warn(
    `[WARN] OBS ignored SIGTERM for ${reclaimGraceMs}ms (pid ${describeInstances(afterTerm)}); sending SIGKILL`,
  );
  for (const instance of afterTerm) {
    try {
      ports.signalProcess(instance.pid, "KILL");
    } catch (error) {
      log.error(
        `[ERROR] failed to kill the stale OBS instance ${instance.pid}:`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  // SIGKILL 後の socket 解放は非同期。1 回だけ短く待って読み直す。
  await ports.sleep(Math.min(pollIntervalMs, reclaimGraceMs));
  const afterKill = currentLiveInstances();
  if (afterKill.length > 0) {
    return {
      action: "deferred",
      waitedMs: ports.now() - startedAt,
      instances: afterKill,
    };
  }
  return { action: "launch", waitedMs: ports.now() - startedAt, reclaimed };
};

/** 環境変数から待機・猶予・reclaim を読む。 */
export const resolveObsSingleInstanceGuardEnv = (
  env: Record<string, string | undefined> = process.env,
): {
  waitBudgetMs: number;
  reclaimGraceMs: number;
  reclaim: boolean;
} => {
  const parsePositive = (raw: string | undefined, fallback: number): number => {
    if (raw === undefined) return fallback;
    const parsed = Number.parseInt(raw, 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    waitBudgetMs: parsePositive(
      env.OBS_SINGLE_INSTANCE_WAIT_MS,
      DEFAULT_OBS_SINGLE_INSTANCE_WAIT_MS,
    ),
    reclaimGraceMs: parsePositive(
      env.OBS_SINGLE_INSTANCE_RECLAIM_GRACE_MS,
      DEFAULT_OBS_RECLAIM_GRACE_MS,
    ),
    reclaim: env.OBS_RECLAIM_STALE_INSTANCE === "1",
  };
};
