// Solver for 落ち物パズルゲーム・蘇 (vigilant-fiesta).
import { Action, type State } from "automated-gameplay-transmitter";
import type { ScreenName } from "./State";
import { getGameHomeUrl } from "./server";

/**
 * Default wait on the result screen for free talk before clicking retry.
 * Only applies while speechable: during silence (休憩) the window is skipped
 * so gameplay keeps going without anyone to talk to.
 */
export const DEFAULT_FREE_TALK_MS = 30_000;

/** Player name entered on the start screen before each game. */
export const PLAYER_NAME = "馬可無序";

/**
 * Role-based locator for the title screen's player name textbox.
 * `fillByRole` searches descendants of `selector`, so scope to the title
 * section rather than the input element itself.
 */
export const PLAYER_NAME_TARGET = {
  selector: "#screen-title",
  role: "textbox",
} as const;

const fillPlayerNameAction = (): Action.Action => ({
  name: "fill",
  value: PLAYER_NAME,
  on: PLAYER_NAME_TARGET,
});

/**
 * Free-talk window after game over. Skipped while silent, overridden with
 * `VIGILANT_FIESTA_FREE_TALK_MS` (milliseconds).
 */
export const resolveFreeTalkMs = (): number => {
  const raw = process.env.VIGILANT_FIESTA_FREE_TALK_MS?.trim();
  if (!raw) return DEFAULT_FREE_TALK_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_FREE_TALK_MS;
};

/** @deprecated Prefer resolveFreeTalkMs() so env overrides apply at call time. */
export const FREE_TALK_MS = DEFAULT_FREE_TALK_MS;

export type GameState =
  | {
      type: "initialize";
      phase?: "open" | "consent" | "fillName" | "start";
      /** Epoch ms until which the title screen is held before auto-start. */
      dwellUntil?: number;
    }
  | {
      type: "idle";
      phase?: "sight" | "act" | "fillName" | "start" | "freeTalk";
      /** Epoch ms when free-talk window ends (result screen). */
      freeTalkUntil?: number;
    }
  | { type: "closed" };

type SolverEventListeners = {
  onSave: Array<(text: string) => void>;
  isSilent: () => boolean;
};

export type SolverContext = {
  listeners: SolverEventListeners;
};

export type SolverStart =
  { type: "initialize"; data?: string } | { type: "closed" };

/**
 * How long to dwell on the title screen before auto-starting the game.
 * Override with `VIGILANT_FIESTA_TITLE_DWELL_MS` (milliseconds).
 */
export const resolveTitleDwellMs = (
  env: NodeJS.ProcessEnv = process.env,
): number => {
  const raw = env.VIGILANT_FIESTA_TITLE_DWELL_MS?.trim();
  if (!raw) return 0;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
};

const readProc1Env = (key: string): string | undefined => {
  try {
    // Docker `environment:` is visible to PID 1; fall back to it so VRT freeze
    // still works when the systemd unit does not PassEnvironment the variable.
    const raw = require("node:fs").readFileSync("/proc/1/environ");
    for (const entry of raw.toString("utf8").split("\0")) {
      const eq = entry.indexOf("=");
      if (eq > 0 && entry.slice(0, eq) === key) return entry.slice(eq + 1);
    }
  } catch {
    // Not available outside Linux containers.
  }
  return undefined;
};

/**
 * Frozen VRT capture must not alter the committed RTMPS baseline, so the player
 * name is left blank there (see tests/vrt-rtmps/capture-rtmps.sh).
 */
const isVrtCaptureFrozen = (env: NodeJS.ProcessEnv = process.env): boolean =>
  (env.VIGILANT_FIESTA_VRT_FREEZE ??
    readProc1Env("VIGILANT_FIESTA_VRT_FREEZE")) === "1";

const shouldFillPlayerName = (): boolean => !isVrtCaptureFrozen();

export const States = {
  initialize: (): Extract<GameState, { type: "initialize" }> => ({
    type: "initialize",
    phase: "open",
  }),
  idle: (): Extract<GameState, { type: "idle" }> => ({
    type: "idle",
    phase: "sight",
  }),
  closed: (): Extract<GameState, { type: "closed" }> => ({ type: "closed" }),
};

export function hydrate(state: GameState | SolverStart): GameState {
  switch (state.type) {
    case "initialize":
      return {
        type: "initialize",
        phase: "phase" in state && state.phase ? state.phase : "open",
        dwellUntil:
          "dwellUntil" in state
            ? (state as { dwellUntil?: number }).dwellUntil
            : undefined,
      };
    case "idle":
      return {
        type: "idle",
        phase: "phase" in state && state.phase ? state.phase : "sight",
        freeTalkUntil:
          "freeTalkUntil" in state ? state.freeTalkUntil : undefined,
      };
    case "closed":
      return { type: "closed" };
  }
}

type SightLike = {
  screen?: ScreenName;
  score?: number;
  level?: number;
  consentRequired?: boolean;
};

const toStartPhase = (
  nowMs: number,
): Extract<GameState, { type: "initialize" }> => {
  const dwellMs = resolveTitleDwellMs();
  return {
    type: "initialize",
    phase: "start",
    ...(dwellMs > 0 ? { dwellUntil: nowMs + dwellMs } : {}),
  };
};

const toFillNamePhase = (
  nowMs: number,
): Extract<GameState, { type: "initialize" }> =>
  shouldFillPlayerName()
    ? {
        type: "initialize",
        phase: "fillName",
      }
    : toStartPhase(nowMs);

const pickPlayAction = (): Action.Action => {
  if (isVrtCaptureFrozen()) return Action.noop;
  // Lightweight random policy: move / rotate / hard-drop.
  // Weights favor hard-drop so the board progresses for stream viewers.
  const roll = Math.random();
  if (roll < 0.25)
    return { name: "press", key: "ArrowLeft", on: { selector: "body" } };
  if (roll < 0.5)
    return { name: "press", key: "ArrowRight", on: { selector: "body" } };
  if (roll < 0.7)
    return { name: "press", key: "ArrowDown", on: { selector: "body" } };
  return { name: "press", key: "ArrowUp", on: { selector: "body" } };
};

export function stepInitialize(
  state: Extract<GameState, { type: "initialize" }>,
  event: State | undefined,
  nowMs: number = Date.now(),
): { state: GameState; action?: Action.Action } {
  if (event?.name === "closed") {
    return { state: { type: "closed" } };
  }

  const phase = state.phase ?? "open";
  switch (phase) {
    case "open": {
      if (event === undefined) {
        return {
          state,
          action: Action.open(getGameHomeUrl()),
        };
      }
      if (event.name === "result" && event.succeeded === false) {
        return { state: { ...state, phase: "open" } };
      }
      return {
        state: {
          type: "initialize",
          phase: "consent",
        },
      };
    }
    case "consent": {
      // GA consent must be given before the game starts (issue #1865). Sight
      // via noop tells us whether #consent-accept is still tappable: it hides
      // once consent is granted (and may not exist on older pages).
      if (event === undefined) {
        return { state, action: Action.noop };
      }
      if (event.name === "idle") {
        if (!event.url.startsWith(getGameHomeUrl())) {
          return { state: States.initialize() };
        }
        const sightData = event.state as SightLike | undefined;
        if (sightData?.consentRequired === true) {
          return {
            state,
            action: Action.clickByElementId("consent-accept"),
          };
        }
        return { state: toFillNamePhase(nowMs) };
      }
      if (event.name === "result") {
        // Consent click done → fill player name next. On failure stay in consent
        // with no action so the outer loop re-sights before retrying.
        if (event.succeeded) {
          return { state: toFillNamePhase(nowMs) };
        }
        return { state };
      }
      return { state };
    }
    case "fillName": {
      if (!shouldFillPlayerName()) {
        return { state: toStartPhase(nowMs) };
      }
      if (event === undefined) {
        return { state, action: fillPlayerNameAction() };
      }
      // Best-effort: enter start phase even if fill fails so play still starts.
      return { state: toStartPhase(nowMs) };
    }
    case "start": {
      const dwellUntil = state.dwellUntil ?? 0;
      if (nowMs < dwellUntil) {
        return { state, action: Action.noop };
      }
      if (isVrtCaptureFrozen() && resolveTitleDwellMs() > 0) {
        return { state, action: Action.noop };
      }
      if (event === undefined) {
        return {
          state,
          action: Action.clickByElementId("btn-start"),
        };
      }
      // Start is best-effort; enter play loop even if click fails (may already be playing).
      return { state: States.idle() };
    }
  }
}

export function* handleInitialize(
  state: Extract<GameState, { type: "initialize" }>,
  _ctx: SolverContext,
): Generator<Action.Action, GameState, State> {
  let s: Extract<GameState, { type: "initialize" }> = {
    type: "initialize",
    phase: state.phase ?? "open",
    dwellUntil: state.dwellUntil,
  };
  let event: State | undefined;

  for (;;) {
    const prevPhase = s.phase;
    const out = stepInitialize(s, event, Date.now());
    if (out.state.type !== "initialize") {
      return out.state;
    }
    s = out.state;
    if (!out.action) {
      if (event !== undefined && s.phase === prevPhase) {
        return s;
      }
      event = undefined;
      continue;
    }
    event = yield out.action;
  }
}

export function stepIdle(
  state: Extract<GameState, { type: "idle" }>,
  event: State | undefined,
  nowMs: number = Date.now(),
  isSilent: () => boolean = () => false,
): { state: GameState; action?: Action.Action } {
  if (event?.name === "closed") {
    return { state: { type: "closed" } };
  }

  const phase = state.phase ?? "sight";
  switch (phase) {
    case "sight": {
      if (event === undefined) {
        return { state, action: Action.noop };
      }

      if (event.name === "idle" && !event.url.startsWith(getGameHomeUrl())) {
        return { state: States.initialize() };
      }

      const sightData = (event.name === "idle" ? event.state : undefined) as
        | SightLike
        | undefined;
      const screen = sightData?.screen ?? "unknown";

      if (screen === "title") {
        if (sightData?.consentRequired === true) {
          return {
            state: { type: "idle", phase: "act" },
            action: Action.clickByElementId("consent-accept"),
          };
        }
        if (isVrtCaptureFrozen()) {
          if (resolveTitleDwellMs() > 0) {
            return {
              state: { type: "idle", phase: "sight" },
              action: Action.noop,
            };
          }
          return {
            state: { type: "idle", phase: "act" },
            action: Action.clickByElementId("btn-start"),
          };
        }
        return {
          state: { type: "idle", phase: "fillName" },
          action: fillPlayerNameAction(),
        };
      }
      if (screen === "result") {
        // Nobody to talk to during silence (休憩) — keep playing instead of
        // waiting on the free-talk window.
        if (isSilent()) {
          return {
            state: { type: "idle", phase: "act", freeTalkUntil: undefined },
            action: Action.clickByElementId("btn-retry"),
          };
        }
        // Enter free-talk window once per result screen, then wait / retry.
        const freeTalkUntil =
          state.freeTalkUntil ?? nowMs + resolveFreeTalkMs();
        if (nowMs < freeTalkUntil) {
          return {
            state: { type: "idle", phase: "freeTalk", freeTalkUntil },
            action: Action.noop,
          };
        }
        return {
          state: { type: "idle", phase: "act", freeTalkUntil: undefined },
          action: Action.clickByElementId("btn-retry"),
        };
      }

      return {
        state: { type: "idle", phase: "act", freeTalkUntil: undefined },
        action: pickPlayAction(),
      };
    }
    case "freeTalk": {
      if (event === undefined) {
        return { state, action: Action.noop };
      }

      if (event.name === "idle" && !event.url.startsWith(getGameHomeUrl())) {
        return { state: States.initialize() };
      }

      const sightData = (event.name === "idle" ? event.state : undefined) as
        | SightLike
        | undefined;
      const screen = sightData?.screen ?? "unknown";

      // Left result unexpectedly — resume normal play loop.
      if (screen !== "result") {
        return {
          state: { type: "idle", phase: "sight", freeTalkUntil: undefined },
        };
      }

      const freeTalkUntil = state.freeTalkUntil ?? nowMs + resolveFreeTalkMs();
      // Silence starting mid-window ends it right away, too.
      if (!isSilent() && nowMs < freeTalkUntil) {
        return {
          state: { type: "idle", phase: "freeTalk", freeTalkUntil },
          action: Action.noop,
        };
      }

      return {
        state: { type: "idle", phase: "act", freeTalkUntil: undefined },
        action: Action.clickByElementId("btn-retry"),
      };
    }
    case "fillName": {
      if (!shouldFillPlayerName()) {
        return {
          state: { type: "idle", phase: "sight", freeTalkUntil: undefined },
          action: Action.noop,
        };
      }
      if (event === undefined) {
        return { state, action: fillPlayerNameAction() };
      }
      return {
        state: { type: "idle", phase: "start", freeTalkUntil: undefined },
      };
    }
    case "start": {
      if (event === undefined) {
        return { state, action: Action.clickByElementId("btn-start") };
      }
      // Start is best-effort; return to sight loop regardless of result.
      return {
        state: { type: "idle", phase: "sight", freeTalkUntil: undefined },
      };
    }
    case "act": {
      if (event === undefined) {
        return { state, action: Action.noop };
      }
      // After an action (success or fail), sight again (preserve freeTalkUntil only if set).
      return {
        state: {
          type: "idle",
          phase: "sight",
          freeTalkUntil: state.freeTalkUntil,
        },
      };
    }
  }
}

export function* handleIdle(
  state: Extract<GameState, { type: "idle" }>,
  ctx: SolverContext,
): Generator<Action.Action, GameState, State> {
  let s: Extract<GameState, { type: "idle" }> = {
    type: "idle",
    phase: state.phase ?? "sight",
    freeTalkUntil: state.freeTalkUntil,
  };
  let event: State | undefined;

  for (;;) {
    const prevPhase = s.phase;
    const out = stepIdle(s, event, undefined, ctx.listeners.isSilent);
    if (out.state.type !== "idle") {
      return out.state;
    }
    s = out.state;
    if (!out.action) {
      // Transition-only steps (e.g. act → sight) must continue with a fresh
      // event, matching handleInitialize. Returning here would re-enter the
      // outer solver loop without consuming a sight cycle.
      if (event !== undefined && s.phase === prevPhase) {
        return s;
      }
      event = undefined;
      continue;
    }
    event = yield out.action;
  }
}

/** Terminal state runner; signature matches other state handlers. */
// biome-ignore lint/correctness/useYield: closed state emits no actions
export function* handleClosed(
  state: Extract<GameState, { type: "closed" }>,
  _ctx: SolverContext,
): Generator<Action.Action, GameState, State> {
  return state;
}

const machine = {
  initialize: { run: handleInitialize },
  idle: { run: handleIdle },
  closed: { run: handleClosed },
} as const satisfies {
  [K in GameState["type"]]: {
    run: (
      state: Extract<GameState, { type: K }>,
      ctx: SolverContext,
    ) => Generator<Action.Action, GameState, State>;
  };
};

export function* solver(
  state: GameState | SolverStart = { type: "initialize" },
  eventListeners: Partial<SolverEventListeners> = {},
): Generator<Action.Action, undefined, State> {
  const ctx: SolverContext = {
    listeners: {
      onSave: [],
      isSilent: () => false,
      ...eventListeners,
    },
  };

  let current = hydrate(state);
  while (current.type !== "closed") {
    current = yield* machine[current.type].run(current as never, ctx);
  }
}
