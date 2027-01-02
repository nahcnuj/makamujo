import { describe, expect, it } from "bun:test";
import type { Action, State } from "automated-gameplay-transmitter";
import { getGameHomeUrl } from "../Agent/games/work.nahcnuj.www/vigilant-fiesta/server";
import {
  PLAYER_NAME,
  PLAYER_NAME_TARGET,
} from "../Agent/games/work.nahcnuj.www/vigilant-fiesta/solver";
import { AgentSession } from "./AgentSession";
import { GameplayApplicationService } from "./GameplayApplicationService";

type Solve = (state: State) => Action.Action;

/**
 * ブラウザ IPC を受け取るだけのハーネス。`solve` はブラウザセッションから
 * 届く状態をそのまま流し込む口。
 */
const createHarness = () => {
  const session = new AgentSession();
  let solve: Solve | undefined;
  const service = new GameplayApplicationService(
    session,
    () => true,
    () => undefined,
    undefined,
    undefined,
    (receive) => {
      solve = receive;
    },
  );
  service.play("VigilantFiesta");
  if (solve === undefined) {
    throw new Error("the browser receiver was not created");
  }
  return { session, solve };
};

const openAction = { name: "open", url: getGameHomeUrl() } as const;
const startAction = {
  name: "click",
  target: { type: "id", id: "btn-start" },
} as const;

/** Drive the post-open consent sight → 同意する → fill name → start sequence. */
const advanceThroughConsentAndStart = (
  solve: Solve,
  opened: Action.Action,
): Action.Action => {
  const consentSight = solve({
    name: "result",
    succeeded: true,
    action: opened,
  });
  expect(consentSight).toEqual({ name: "noop" });

  const consentClick = solve({
    name: "idle",
    url: getGameHomeUrl(),
    state: { screen: "title", score: 0, level: 1, consentRequired: true },
  });
  expect(consentClick).toEqual({
    name: "click",
    target: { type: "id", id: "consent-accept" },
  });

  const fillName = solve({
    name: "result",
    succeeded: true,
    action: consentClick,
  });
  expect(fillName).toEqual({
    name: "fill",
    value: PLAYER_NAME,
    on: PLAYER_NAME_TARGET,
  });

  const started = solve({
    name: "result",
    succeeded: true,
    action: fillName,
  });
  expect(started).toEqual(startAction);
  return started;
};

describe("GameplayApplicationService browser session restarts", () => {
  it("opens the game when the browser session connects", () => {
    const { solve } = createHarness();
    expect(solve({ name: "initialized" })).toEqual(openAction);
  });

  it("re-opens the game when the browser session restarts mid-round", () => {
    const { solve } = createHarness();

    // The session connects: the game is opened.
    const opened = solve({ name: "initialized" });
    expect(opened).toEqual(openAction);

    // The page opened: consent first, then the round starts.
    const started = advanceThroughConsentAndStart(solve, opened);

    // The round is playing: the solver presses keys.
    solve({ name: "result", succeeded: true, action: started });
    const playing = solve({
      name: "idle",
      url: getGameHomeUrl(),
      state: { screen: "playing", score: 0, level: 1 },
    });
    expect(playing.name).toBe("press");

    // The browser session restarted: the page it had open is gone, so the
    // round has to be opened again instead of pressing keys on an empty
    // page (issue #993).
    expect(solve({ name: "initialized" })).toEqual(openAction);
  });

  it("re-opens the game when the browser session restarts after closing", () => {
    const { solve } = createHarness();
    solve({ name: "initialized" });

    expect(solve({ name: "closed" })).toEqual({ name: "noop" });
    expect(solve({ name: "initialized" })).toEqual(openAction);
  });

  it("keeps the round going after the browser session restarted", () => {
    const { solve } = createHarness();

    // A session restart re-opens the game...
    solve({ name: "initialized" });
    const opened = solve({ name: "initialized" });
    expect(opened).toEqual(openAction);

    // ...and the re-opened page is started again, so the round continues
    // instead of leaving the display blank.
    advanceThroughConsentAndStart(solve, opened);
  });

  it("enriches sight with exact rational best scores", () => {
    const { session, solve } = createHarness();
    solve({ name: "initialized" });
    const opened = solve({ name: "initialized" });
    const started = advanceThroughConsentAndStart(solve, opened);
    solve({ name: "result", succeeded: true, action: started });

    solve({
      name: "idle",
      url: getGameHomeUrl(),
      state: {
        screen: "playing",
        score: 1 / 3,
        scoreRational: "1/3",
        level: 1,
      },
    });
    expect(session.playing?.state.sessionBest).toBe("1/3");
    expect(session.playing?.state.allTimeBest).toBeDefined();
  });
});
