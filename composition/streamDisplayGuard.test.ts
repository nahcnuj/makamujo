import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createXdotoolStreamDisplayGuardPorts,
  isObsWindow,
  parseXdotoolGeometry,
  planStreamDisplayMoves,
  runStreamDisplayGuardOnce,
  STREAM_DISPLAY_CAPTURE_REGION,
  STREAM_DISPLAY_SAFE_POSITION,
  type StreamDisplayCommandRunner,
  type StreamDisplayWindow,
  startStreamDisplayGuard,
} from "./streamDisplayGuard";

const gameBrowser: StreamDisplayWindow = {
  id: "10",
  title: "Cookie Clicker",
  className: "chromium",
  x: STREAM_DISPLAY_CAPTURE_REGION.x,
  y: STREAM_DISPLAY_CAPTURE_REGION.y,
  width: STREAM_DISPLAY_CAPTURE_REGION.width,
  height: STREAM_DISPLAY_CAPTURE_REGION.height,
};

const obsDialog: StreamDisplayWindow = {
  id: "20",
  title: "OBS is already running",
  className: "obs",
  // Centre of the 2560x1440 display: the captured top-right region.
  x: 1_000,
  y: 500,
  width: 700,
  height: 300,
};

const silentLog = { log: () => {}, warn: () => {}, error: () => {} };

describe("stream display capture region", () => {
  it("matches the XSHM crop in the committed scene collection", () => {
    // The guard is only useful if it guards exactly what OBS cuts out.
    const scene = JSON.parse(
      readFileSync("obs-studio/basic/scenes/Makamujo.json", "utf8"),
    ) as {
      sources: Array<{
        id?: string;
        settings?: Record<string, unknown>;
      }>;
    };
    const source = scene.sources.find(
      (candidate) => candidate.id === "xshm_input_v2",
    );
    const settings = source?.settings ?? {};
    const screenWidth = 1280;
    const screenHeight = 720;
    const cutLeft = Number(settings.cut_left);
    const cutTop = Number(settings.cut_top);
    const cutRight = Number(settings.cut_right);
    const cutBottom = Number(settings.cut_bot);

    const region: { x: number; y: number; width: number; height: number } = {
      ...STREAM_DISPLAY_CAPTURE_REGION,
    };
    expect(region).toEqual({
      x: cutLeft,
      y: cutTop,
      width: screenWidth - cutLeft - cutRight,
      height: screenHeight - cutTop - cutBottom,
    });
    expect(STREAM_DISPLAY_SAFE_POSITION.y).toBeGreaterThanOrEqual(
      cutTop + STREAM_DISPLAY_CAPTURE_REGION.height,
    );
  });

  it("throttles the software-rendered CEF overlay below the 30fps game capture", () => {
    // 2027-01-02 (#1953): a 1280x720 CEF browser_source at 30fps ran a second
    // full-frame browser + color-key compositing pipeline inside OBS on the
    // GPU-less VPS. The overlay only shows slow-changing text and stats, so
    // 10fps keeps the picture identical while cutting OBS CPU by ~2/3.
    const scene = JSON.parse(
      readFileSync("obs-studio/basic/scenes/Makamujo.json", "utf8"),
    ) as {
      sources: Array<{
        id?: string;
        settings?: Record<string, unknown>;
      }>;
    };
    const source = scene.sources.find(
      (candidate) => candidate.id === "browser_source",
    );
    const settings = source?.settings ?? {};
    expect(settings.fps_custom).toBe(true);
    expect(Number(settings.fps)).toBe(10);
  });
});

describe("planStreamDisplayMoves", () => {
  it("moves an OBS dialog out of the captured region", () => {
    const moves = planStreamDisplayMoves([obsDialog]);
    expect(moves).toHaveLength(1);
    expect(moves[0]?.window.id).toBe("20");
    expect(moves[0]?.to).toEqual(STREAM_DISPLAY_SAFE_POSITION);
  });

  it("never touches the game browser that fills the captured region", () => {
    expect(isObsWindow(gameBrowser)).toBe(false);
    expect(planStreamDisplayMoves([gameBrowser])).toEqual([]);
  });

  it("leaves an OBS window that is already outside the region alone", () => {
    const outside: StreamDisplayWindow = {
      ...obsDialog,
      x: 0,
      y: STREAM_DISPLAY_SAFE_POSITION.y,
    };
    expect(planStreamDisplayMoves([outside])).toEqual([]);
  });

  it("ignores unmapped and empty windows", () => {
    expect(
      planStreamDisplayMoves([
        { ...obsDialog, viewable: false },
        { ...obsDialog, width: 0 },
      ]),
    ).toEqual([]);
  });

  it("detects the Flatpak class and the OBS title", () => {
    expect(
      isObsWindow({
        ...obsDialog,
        title: "Something else",
        className: "com.obsproject.Studio",
      }),
    ).toBe(true);
    expect(
      isObsWindow({ ...obsDialog, title: "OBS 32.0.1", className: "x" }),
    ).toBe(true);
    expect(
      isObsWindow({ ...obsDialog, title: "Jobs", className: "xterm" }),
    ).toBe(false);
  });
});

describe("parseXdotoolGeometry", () => {
  it("reads the shell output", () => {
    expect(
      parseXdotoolGeometry(
        "WINDOW=42\nX=540\nY=560\nWIDTH=700\nHEIGHT=200\nSCREEN=0\n",
      ),
    ).toEqual({ x: 540, y: 560, width: 700, height: 200 });
  });

  it("rejects incomplete output", () => {
    expect(parseXdotoolGeometry("WINDOW=42\nX=1\n")).toBeUndefined();
  });
});

describe("createXdotoolStreamDisplayGuardPorts", () => {
  const createFakeRunner = (): {
    run: StreamDisplayCommandRunner;
    moves: Array<{ id: string; x: number; y: number }>;
  } => {
    const moves: Array<{ id: string; x: number; y: number }> = [];
    const run: StreamDisplayCommandRunner = async (command, args) => {
      expect(command).toBe("xdotool");
      const [verb, ...rest] = args;
      if (verb === "search") {
        // The class / name searches all find the same OBS window.
        return { stdout: "42\n", stderr: "" };
      }
      if (verb === "getwindowgeometry") {
        expect(rest).toEqual(["--shell", "42"]);
        return {
          stdout: "WINDOW=42\nX=1000\nY=500\nWIDTH=700\nHEIGHT=300\nSCREEN=0\n",
          stderr: "",
        };
      }
      if (verb === "getwindowname") {
        return { stdout: "OBS is already running\n", stderr: "" };
      }
      if (verb === "windowmove") {
        const [id, x, y] = rest;
        moves.push({ id: id ?? "", x: Number(x), y: Number(y) });
        return { stdout: "", stderr: "" };
      }
      throw new Error(`unexpected xdotool command: ${args.join(" ")}`);
    };
    return { run, moves };
  };

  it("lists OBS windows and moves them outside the captured region", async () => {
    const fake = createFakeRunner();
    const ports = createXdotoolStreamDisplayGuardPorts(fake.run);
    const windows = await ports.listWindows();
    expect(windows).toHaveLength(1);
    expect(windows[0]?.title).toBe("OBS is already running");

    const moves = await runStreamDisplayGuardOnce({
      ...ports,
      log: silentLog,
    });
    expect(moves).toHaveLength(1);
    expect(fake.moves).toEqual([
      {
        id: "42",
        x: STREAM_DISPLAY_SAFE_POSITION.x,
        y: STREAM_DISPLAY_SAFE_POSITION.y,
      },
    ]);
  });

  it("treats xdotool's exit 1 as no matching windows", async () => {
    const run: StreamDisplayCommandRunner = async () => {
      const error = new Error("no windows matched") as Error & { code: number };
      error.code = 1;
      throw error;
    };
    const ports = createXdotoolStreamDisplayGuardPorts(run);
    expect(await ports.listWindows()).toEqual([]);
  });
});

describe("startStreamDisplayGuard", () => {
  it("keeps an OBS dialog out of the captured region without blocking", async () => {
    const moved: string[] = [];
    const guard = startStreamDisplayGuard({
      listWindows: async () => [gameBrowser, obsDialog],
      moveWindow: async (id) => {
        moved.push(id);
      },
      intervalMs: 5,
      log: silentLog,
    });
    await Bun.sleep(15);
    guard.stop();
    await Bun.sleep(15);

    // The first tick runs immediately; the game browser is never touched.
    expect(moved).toContain("20");
    expect(moved).not.toContain("10");
  });
});
