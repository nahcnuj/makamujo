/**
 * OBS の UI / ダイアログを配信映像の切り出し領域から追い出す。
 *
 * 配信映像は :10 (2560x1440) の XSHM Display Capture で、右上の
 * `x=1280, y=40, 1280x720` を切り出している（`obs-studio/basic/scenes/Makamujo.json`）。
 * ゲーム用ブラウザだけがこの領域にあり、OBS 本体は `bin/start` が左下へ逃がす。
 * しかし OBS のダイアログ（"OBS is already running" の Launch Anyway / Cancel、
 * クラッシュ復帰の確認など）は画面中央に開くため、この領域に重なって配信へ
 * そのまま映り込む（2026-12-13 の #1765）。単一インスタンスの門番
 * (`composition/obsSingleInstanceGuard.ts`) はダイアログを出さないための
 * 対策だが、それでも別のダイアログが出たときの最後の砦が要る。
 *
 * ここでは X11 上の OBS ウィンドウを定期的に列挙し、切り出し領域に重なる
 * ものを左下（領域の下）へ移す。OBS の画面自体は VNC で見られる場所に残る
 * ので、遠隔監視を妨げない。ゲーム用ブラウザなど OBS 以外のウィンドウには
 * 触れない（誤って動かすと配信そのものを壊すため）。
 *
 * 外部依存は `StreamDisplayGuardPorts` に閉じる。ユニットテストは xdotool を
 * 起動せず、偽のウィンドウ一覧と移動口で判定だけを固定する。
 */

import { execFile } from "node:child_process";

/** 配信映像として切り出している :10 上の領域（シーン設定と一致する）。 */
export const STREAM_DISPLAY_CAPTURE_REGION = {
  x: 1280,
  y: 40,
  width: 1280,
  height: 720,
} as const;

/**
 * 切り出し領域の外へ移す先。領域の下端 (40 + 720 = 760) より下なので、
 * ダイアログの大きさに関係なく配信には映らない。
 */
export const STREAM_DISPLAY_SAFE_POSITION = {
  x: 0,
  y:
    STREAM_DISPLAY_CAPTURE_REGION.y + STREAM_DISPLAY_CAPTURE_REGION.height + 20,
} as const;

export interface StreamDisplayWindow {
  /** X11 のウィンドウ ID（xdotool が返す 10 進数文字列）。 */
  id: string;
  title: string;
  /**
   * WM_CLASS。実装（xdotool）は OBS のウィンドウだけを列挙するので既定は
   * "obs" だが、判定を純関数に保つためテストでは任意の値を渡せる。
   */
  className: string;
  x: number;
  y: number;
  width: number;
  height: number;
  /** マップされているか。省略時は表示中とみなす。 */
  viewable?: boolean;
}

export interface StreamDisplayWindowMove {
  window: StreamDisplayWindow;
  to: { x: number; y: number };
  reason: string;
}

const rectanglesOverlap = (
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number },
): boolean =>
  a.x < b.x + b.width &&
  a.x + a.width > b.x &&
  a.y < b.y + b.height &&
  a.y + a.height > b.y;

/**
 * OBS のウィンドウか。WM_CLASS は Flatpak だと `obs` /
 * `com.obsproject.Studio`、タイトルは "OBS 32.0.0" のようになる。
 * "jobs" などの部分一致を拾わないよう単語境界も見る。
 */
export const isObsWindow = (window: StreamDisplayWindow): boolean => {
  const identity = `${window.className} ${window.title}`;
  return /\bOBS\b/i.test(identity) || /obsproject/i.test(identity);
};

/**
 * 切り出し領域に重なっている OBS ウィンドウを、領域外へ移す計画を立てる。
 *
 * 表示されていない・大きさが無いウィンドウは対象外。すでに領域外にある
 * ものは動かさない（毎周期の移動でちらつかせない）。
 */
export const planStreamDisplayMoves = (
  windows: readonly StreamDisplayWindow[],
  options: {
    captureRegion?: { x: number; y: number; width: number; height: number };
    safePosition?: { x: number; y: number };
  } = {},
): readonly StreamDisplayWindowMove[] => {
  const captureRegion = options.captureRegion ?? STREAM_DISPLAY_CAPTURE_REGION;
  const safePosition = options.safePosition ?? STREAM_DISPLAY_SAFE_POSITION;
  const moves: StreamDisplayWindowMove[] = [];
  for (const window of windows) {
    if (window.viewable === false) continue;
    if (window.width <= 0 || window.height <= 0) continue;
    if (!isObsWindow(window)) continue;
    if (!rectanglesOverlap(window, captureRegion)) continue;
    moves.push({
      window,
      to: { x: safePosition.x, y: safePosition.y },
      reason: "OBS window overlaps the captured region",
    });
  }
  return moves;
};

/** xdotool の `getwindowgeometry --shell` の出力から位置と大きさを読む。 */
export const parseXdotoolGeometry = (
  output: string,
): { x: number; y: number; width: number; height: number } | undefined => {
  const values = new Map<string, number>();
  for (const line of output.split("\n")) {
    const match = /^(X|Y|WIDTH|HEIGHT)=(-?\d+)$/.exec(line.trim());
    if (match === null) continue;
    const key = match[1];
    const value = Number.parseInt(match[2] ?? "", 10);
    if (key !== undefined && Number.isFinite(value)) {
      values.set(key, value);
    }
  }
  const x = values.get("X");
  const y = values.get("Y");
  const width = values.get("WIDTH");
  const height = values.get("HEIGHT");
  if (
    x === undefined ||
    y === undefined ||
    width === undefined ||
    height === undefined
  ) {
    return undefined;
  }
  return { x, y, width, height };
};

export interface StreamDisplayCommandResult {
  stdout: string;
  stderr: string;
}

/** 外部コマンドの差し替え口。 */
export type StreamDisplayCommandRunner = (
  command: string,
  args: readonly string[],
) => Promise<StreamDisplayCommandResult>;

const defaultRunCommand: StreamDisplayCommandRunner = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      { timeout: 5_000 },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });

const isNoMatchError = (error: unknown): boolean =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  (error as { code?: unknown }).code === 1;

/** xdotool で OBS ウィンドウを列挙し、切り出し領域外へ移す口。 */
export const createXdotoolStreamDisplayGuardPorts = (
  run: StreamDisplayCommandRunner = defaultRunCommand,
): StreamDisplayGuardPorts => {
  const searchIds = async (): Promise<readonly string[]> => {
    const searches: readonly string[][] = [
      ["search", "--onlyvisible", "--class", "obs"],
      ["search", "--onlyvisible", "--class", "OBS"],
      ["search", "--onlyvisible", "--name", "OBS"],
    ];
    const outputs = await Promise.all(
      searches.map(async (args) => {
        try {
          return (await run("xdotool", args)).stdout;
        } catch (error) {
          // xdotool exits 1 when nothing matches. A missing binary / X server
          // is a real failure and must reach the guard's throttled warning.
          if (isNoMatchError(error)) return "";
          throw error;
        }
      }),
    );
    const ids = new Set<string>();
    for (const output of outputs) {
      for (const line of output.split("\n")) {
        const id = line.trim();
        if (/^\d+$/.test(id)) ids.add(id);
      }
    }
    return [...ids];
  };

  const listWindows = async (): Promise<readonly StreamDisplayWindow[]> => {
    const ids = await searchIds();
    const windows = await Promise.all(
      ids.map(async (id): Promise<StreamDisplayWindow | undefined> => {
        let geometryOutput: string;
        try {
          geometryOutput = (
            await run("xdotool", ["getwindowgeometry", "--shell", id])
          ).stdout;
        } catch {
          // The window can disappear between search and inquiry.
          return undefined;
        }
        const geometry = parseXdotoolGeometry(geometryOutput);
        if (geometry === undefined) return undefined;
        let title = "";
        try {
          title = (await run("xdotool", ["getwindowname", id])).stdout.trim();
        } catch {
          title = "";
        }
        return {
          id,
          title,
          className: "obs",
          ...geometry,
          viewable: true,
        };
      }),
    );
    return windows.filter(
      (window): window is StreamDisplayWindow => window !== undefined,
    );
  };

  return {
    listWindows,
    moveWindow: async (id, x, y) => {
      await run("xdotool", ["windowmove", id, String(x), String(y)]);
    },
    now: Date.now,
  };
};

export interface StreamDisplayGuardPorts {
  listWindows: () => Promise<readonly StreamDisplayWindow[]>;
  moveWindow: (id: string, x: number, y: number) => Promise<void>;
  now: () => number;
}

export interface StreamDisplayGuardOptions
  extends Partial<StreamDisplayGuardPorts> {
  /** 列挙の周期。 */
  intervalMs?: number;
  /** 同じ失敗をログに出し直す最短間隔。 */
  errorLogIntervalMs?: number;
  log?: Pick<Console, "log" | "warn" | "error">;
}

const resolvePorts = (
  options: StreamDisplayGuardOptions,
): StreamDisplayGuardPorts => {
  const defaults = createXdotoolStreamDisplayGuardPorts();
  return {
    listWindows: options.listWindows ?? defaults.listWindows,
    moveWindow: options.moveWindow ?? defaults.moveWindow,
    now: options.now ?? defaults.now,
  };
};

/**
 * 1 回だけ列挙して、重なっている OBS ウィンドウを移す。移動した計画を返す。
 * 一覧の取得失敗は呼び出し側（周期ループ）が扱う。
 */
export const runStreamDisplayGuardOnce = async (
  options: StreamDisplayGuardOptions = {},
): Promise<readonly StreamDisplayWindowMove[]> => {
  const ports = resolvePorts(options);
  const log = options.log ?? console;
  const windows = await ports.listWindows();
  const moves = planStreamDisplayMoves(windows);
  for (const move of moves) {
    try {
      await ports.moveWindow(move.window.id, move.to.x, move.to.y);
      log.warn(
        `[WARN] ${move.reason} (id=${move.window.id}, title=${JSON.stringify(move.window.title)}, ${move.window.x},${move.window.y} ${move.window.width}x${move.window.height}); moved to ${move.to.x},${move.to.y}`,
      );
    } catch (error) {
      log.error(
        `[ERROR] failed to move an OBS window out of the captured region (id=${move.window.id}):`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
  return moves;
};

export interface RunningStreamDisplayGuard {
  stop: () => void;
}

/**
 * 定期的に OBS ウィンドウを列挙し、配信領域に重なるものを追い出す。
 *
 * 失敗しても止まらない: OBS の再起動中は一時的にウィンドウが消えるし、
 * X の再起動直後は問い合わせが失敗する。同じ失敗のログは
 * `errorLogIntervalMs` で間引いて journal を埋めない。
 */
export const startStreamDisplayGuard = (
  options: StreamDisplayGuardOptions = {},
): RunningStreamDisplayGuard => {
  const ports = resolvePorts(options);
  const log = options.log ?? console;
  const intervalMs = options.intervalMs ?? 1_000;
  const errorLogIntervalMs = options.errorLogIntervalMs ?? 60_000;
  let stopped = false;
  let running = false;
  let lastError: string | undefined;
  let lastErrorAtMs = 0;

  const tick = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await runStreamDisplayGuardOnce({ ...options, ...ports });
      lastError = undefined;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const now = ports.now();
      if (message !== lastError || now - lastErrorAtMs >= errorLogIntervalMs) {
        lastError = message;
        lastErrorAtMs = now;
        log.warn(
          "[WARN] the OBS window guard could not inspect the streaming display:",
          message,
        );
      }
    } finally {
      running = false;
    }
  };

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
    },
  };
};
