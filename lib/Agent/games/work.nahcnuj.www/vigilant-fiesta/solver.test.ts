import { afterEach, describe, expect, it } from "bun:test";
import { Action } from "automated-gameplay-transmitter";
import { DEFAULT_GAME_HOME_URL, getGameHomeUrl } from "./server";
import {
  DEFAULT_FREE_TALK_MS,
  FREE_TALK_MS,
  PLAYER_NAME,
  PLAYER_NAME_TARGET,
  resolveFreeTalkMs,
  States,
  solver,
  stepIdle,
  stepInitialize,
} from "./solver";

afterEach(() => {
  delete process.env.VIGILANT_FIESTA_HOME_URL;
  delete process.env.VIGILANT_FIESTA_FREE_TALK_MS;
  delete process.env.VIGILANT_FIESTA_TITLE_DWELL_MS;
  delete process.env.VIGILANT_FIESTA_VRT_FREEZE;
});

const ok = (action: Action.Action) => ({
  name: "result" as const,
  succeeded: true,
  action,
});

const idleAt = (screen: string, extra: Record<string, unknown> = {}) => ({
  name: "idle" as const,
  url: getGameHomeUrl(),
  state: { screen, score: 0, level: 1, ...extra },
});

const fillPlayerName = (): Action.Action => ({
  name: "fill",
  value: PLAYER_NAME,
  on: PLAYER_NAME_TARGET,
});

describe("resolveFreeTalkMs / getGameHomeUrl", () => {
  it("configures the start screen player name and its textbox target", () => {
    expect(PLAYER_NAME).toBe("馬可無序");
    expect(PLAYER_NAME_TARGET).toEqual({
      selector: "#screen-title",
      role: "textbox",
    });
  });

  it("defaults free-talk to 30s", () => {
    expect(resolveFreeTalkMs()).toBe(DEFAULT_FREE_TALK_MS);
    expect(FREE_TALK_MS).toBe(DEFAULT_FREE_TALK_MS);
  });

  it("reads free-talk override from env", () => {
    process.env.VIGILANT_FIESTA_FREE_TALK_MS = "1234";
    expect(resolveFreeTalkMs()).toBe(1234);
  });

  it("falls back on invalid free-talk env", () => {
    process.env.VIGILANT_FIESTA_FREE_TALK_MS = "nope";
    expect(resolveFreeTalkMs()).toBe(DEFAULT_FREE_TALK_MS);
  });

  it("reads home URL override from env", () => {
    process.env.VIGILANT_FIESTA_HOME_URL = "http://127.0.0.1:9/game/";
    expect(getGameHomeUrl()).toBe("http://127.0.0.1:9/game/");
  });
});

describe("vigilant-fiesta stepInitialize", () => {
  it("opens the game URL first", () => {
    const out = stepInitialize(States.initialize(), undefined);
    expect(out.action).toEqual(Action.open(getGameHomeUrl()));
  });

  it("opens env-overridden home URL", () => {
    process.env.VIGILANT_FIESTA_HOME_URL = "http://fixture.test/";
    const out = stepInitialize(States.initialize(), undefined);
    expect(out.action).toEqual(Action.open("http://fixture.test/"));
  });

  it("requests consent sight after open succeeds", () => {
    const afterOpen = stepInitialize(
      States.initialize(),
      ok(Action.open(getGameHomeUrl())),
    );
    expect(afterOpen.state).toEqual({ type: "initialize", phase: "consent" });
    expect(afterOpen.action).toBeUndefined();

    const sightStep = stepInitialize(
      { type: "initialize", phase: "consent" },
      undefined,
    );
    expect(sightStep.state).toEqual({
      type: "initialize",
      phase: "consent",
    });
    expect(sightStep.action).toEqual(Action.noop);
  });

  it("clicks 同意する before start when consent is required", () => {
    const consentClick = stepInitialize(
      { type: "initialize", phase: "consent" },
      idleAt("title", { consentRequired: true }),
    );
    expect(consentClick.action).toEqual(
      Action.clickByElementId("consent-accept"),
    );
    expect(consentClick.state).toEqual({
      type: "initialize",
      phase: "consent",
    });

    const afterConsent = stepInitialize(
      { type: "initialize", phase: "consent" },
      ok(Action.clickByElementId("consent-accept")),
    );
    expect(afterConsent.state).toEqual({
      type: "initialize",
      phase: "fillName",
    });
    expect(afterConsent.action).toBeUndefined();

    const fillName = stepInitialize(
      { type: "initialize", phase: "fillName" },
      undefined,
    );
    expect(fillName.action).toEqual({
      name: "fill",
      value: "馬可無序",
      on: { selector: "#screen-title", role: "textbox" },
    });

    const afterFill = stepInitialize(
      { type: "initialize", phase: "fillName" },
      ok(fillPlayerName()),
    );
    expect(afterFill.state).toMatchObject({
      type: "initialize",
      phase: "start",
    });

    const startClick = stepInitialize(
      { type: "initialize", phase: "start" },
      undefined,
    );
    expect(startClick.action).toEqual(Action.clickByElementId("btn-start"));
  });

  it("starts without clicking consent when consent is already granted or button absent", () => {
    const alreadyGranted = stepInitialize(
      { type: "initialize", phase: "consent" },
      idleAt("title", { consentRequired: false }),
    );
    expect(alreadyGranted.action).toBeUndefined();
    expect(alreadyGranted.state).toEqual({
      type: "initialize",
      phase: "fillName",
    });

    const afterFill = stepInitialize(
      { type: "initialize", phase: "fillName" },
      ok(fillPlayerName()),
    );
    expect(afterFill.state).toMatchObject({
      type: "initialize",
      phase: "start",
    });
    expect(
      stepInitialize({ type: "initialize", phase: "start" }, undefined).action,
    ).toEqual(Action.clickByElementId("btn-start"));

    const noButton = stepInitialize(
      { type: "initialize", phase: "consent" },
      idleAt("title"),
    );
    expect(noButton.action).toBeUndefined();
    expect(noButton.state).toEqual({ type: "initialize", phase: "fillName" });
  });

  it("re-sights instead of starting right away when consent click fails", () => {
    const failed = stepInitialize(
      { type: "initialize", phase: "consent" },
      {
        name: "result",
        succeeded: false,
        action: Action.clickByElementId("consent-accept"),
      },
    );
    expect(failed.action).toBeUndefined();
    expect(failed.state).toEqual({
      type: "initialize",
      phase: "consent",
    });
  });

  it("reopens from consent phase when navigated away from home", () => {
    const out = stepInitialize(
      { type: "initialize", phase: "consent" },
      {
        name: "idle",
        url: "https://example.com/",
        state: { screen: "title", consentRequired: true },
      },
    );
    expect(out.state).toEqual(States.initialize());
    expect(out.action).toBeUndefined();
  });

  it("holds title dwell after consent before clicking start", () => {
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "5000";
    const now = 10_000;
    const afterConsent = stepInitialize(
      { type: "initialize", phase: "consent" },
      ok(Action.clickByElementId("consent-accept")),
      now,
    );
    expect(afterConsent.state).toEqual({
      type: "initialize",
      phase: "fillName",
    });
    const afterFill = stepInitialize(
      { type: "initialize", phase: "fillName" },
      ok(fillPlayerName()),
      now,
    );
    expect(afterFill.state).toEqual({
      type: "initialize",
      phase: "start",
      dwellUntil: now + 5000,
    });
    const startState = {
      type: "initialize",
      phase: "start",
      dwellUntil: now + 5000,
    } as const;
    expect(stepInitialize(startState, undefined, now + 4_999).action).toEqual(
      Action.noop,
    );
    expect(stepInitialize(startState, undefined, now + 5_000).action).toEqual(
      Action.clickByElementId("btn-start"),
    );
  });

  it("clicks start after consent phase completes", () => {
    const afterOpen = stepInitialize(
      States.initialize(),
      ok(Action.open(getGameHomeUrl())),
    );
    expect(afterOpen.state).toEqual({ type: "initialize", phase: "consent" });

    const startClick = stepInitialize(
      { type: "initialize", phase: "start" },
      undefined,
    );
    expect(startClick.action).toEqual(Action.clickByElementId("btn-start"));
  });

  it("skips player-name fill and holds title during VRT capture", () => {
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "120000";
    const now = 10_000;
    const afterConsent = stepInitialize(
      { type: "initialize", phase: "consent" },
      ok(Action.clickByElementId("consent-accept")),
      now,
    );
    expect(afterConsent.state).toEqual({
      type: "initialize",
      phase: "start",
      dwellUntil: now + 120000,
    });
    expect(
      stepInitialize(
        { type: "initialize", phase: "start", dwellUntil: now + 120000 },
        undefined,
        now + 200000,
      ),
    ).toEqual({
      state: { type: "initialize", phase: "start", dwellUntil: now + 120000 },
      action: Action.noop,
    });
    expect(
      stepInitialize({ type: "initialize", phase: "fillName" }, undefined, now)
        .state,
    ).toEqual({ type: "initialize", phase: "start", dwellUntil: now + 120000 });
  });

  it("clicks start without filling the name during VRT capture when no dwell is configured", () => {
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "0";
    const out = stepInitialize(
      { type: "initialize", phase: "start" },
      undefined,
    );
    expect(out.action).toEqual(Action.clickByElementId("btn-start"));
  });

  it("enters idle after start click result", () => {
    const out = stepInitialize(
      { type: "initialize", phase: "start" },
      ok(Action.clickByElementId("btn-start")),
    );
    expect(out.state).toEqual(States.idle());
  });

  it("closes when browser closes during initialize", () => {
    // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
    const out = stepInitialize(States.initialize(), { name: "closed" } as any);
    expect(out.state.type).toBe("closed");
  });
});

describe("vigilant-fiesta stepIdle", () => {
  it("reopens when navigated away", () => {
    const out = stepIdle(States.idle(), {
      name: "idle",
      url: "https://example.com/",
      state: { screen: "playing" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
    } as any);
    expect(out.state.type).toBe("initialize");
  });

  it("fills player name then starts on title screen", () => {
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("title") as any,
    );
    expect(out.action).toEqual({
      name: "fill",
      value: "馬可無序",
      on: { selector: "#screen-title", role: "textbox" },
    });
    expect(out.state).toEqual({ type: "idle", phase: "fillName" });

    const afterFill = stepIdle(
      { type: "idle", phase: "fillName" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      ok(out.action as any) as any,
    );
    expect(afterFill.state).toMatchObject({ type: "idle", phase: "start" });
    expect(
      stepIdle({ type: "idle", phase: "start" }, undefined).action,
    ).toEqual(Action.clickByElementId("btn-start"));
  });

  it("clicks consent before start on title screen when consent is required", () => {
    const consentOut = stepIdle(
      { type: "idle", phase: "sight" },
      idleAt("title", { consentRequired: true }),
    );
    expect(consentOut.action).toEqual(
      Action.clickByElementId("consent-accept"),
    );
    expect(consentOut.state).toEqual({ type: "idle", phase: "act" });

    const backToSight = stepIdle(
      { type: "idle", phase: "act" },
      ok(Action.clickByElementId("consent-accept")),
    );
    expect(backToSight.state).toEqual({
      type: "idle",
      phase: "sight",
      freeTalkUntil: undefined,
    });
    expect(backToSight.action).toBeUndefined();

    const startOut = stepIdle(
      { type: "idle", phase: "sight" },
      idleAt("title", { consentRequired: false }),
    );
    expect(startOut.action).toEqual({
      name: "fill",
      value: "馬可無序",
      on: { selector: "#screen-title", role: "textbox" },
    });
  });

  it("enters free-talk on result instead of immediate retry", () => {
    const now = 1_000_000;
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result", { score: 12 }) as any,
      now,
    );
    expect(out.action).toEqual(Action.noop);
    expect(out.state).toEqual({
      type: "idle",
      phase: "freeTalk",
      freeTalkUntil: now + resolveFreeTalkMs(),
    });
  });

  it("uses short free-talk window from env", () => {
    process.env.VIGILANT_FIESTA_FREE_TALK_MS = "500";
    const now = 10_000;
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result") as any,
      now,
    );
    expect(out.state).toMatchObject({
      phase: "freeTalk",
      freeTalkUntil: now + 500,
    });
  });

  it("keeps free-talk noops until the window ends", () => {
    const freeTalkUntil = 2_000_000;
    const out = stepIdle(
      { type: "idle", phase: "freeTalk", freeTalkUntil },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result", { score: 12 }) as any,
      freeTalkUntil - 1,
    );
    expect(out.action).toEqual(Action.noop);
    // Ensure the state is idle with freeTalk phase
    expect(out.state).toMatchObject({ type: "idle", phase: "freeTalk" });
  });

  it("clicks retry after free-talk window", () => {
    const freeTalkUntil = 2_000_000;
    const out = stepIdle(
      { type: "idle", phase: "freeTalk", freeTalkUntil },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result", { score: 12 }) as any,
      freeTalkUntil,
    );
    expect(out.action).toEqual(Action.clickByElementId("btn-retry"));
    expect(out.state).toEqual({
      type: "idle",
      phase: "act",
      freeTalkUntil: undefined,
    });
  });

  it("leaves freeTalk when result screen is gone", () => {
    const out = stepIdle(
      { type: "idle", phase: "freeTalk", freeTalkUntil: 9_999_999 },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("playing") as any,
      0,
    );
    expect(out.state).toEqual({
      type: "idle",
      phase: "sight",
      freeTalkUntil: undefined,
    });
  });

  it("presses an arrow key while playing", () => {
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("playing") as any,
    );
    expect(out.action?.name).toBe("press");
    if (out.action?.name === "press") {
      expect(["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"]).toContain(
        out.action.key,
      );
    }
  });

  it("keeps the board still during VRT capture", () => {
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("playing") as any,
    );
    expect(out.action).toEqual(Action.noop);
  });

  it("skips player-name fill during VRT capture", () => {
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "0";
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("title") as any,
    );
    expect(out.action).toEqual(Action.clickByElementId("btn-start"));
    expect(out.state).toEqual({ type: "idle", phase: "act" });
  });

  it("holds title screen during VRT capture when dwell is configured", () => {
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "120000";
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("title") as any,
    );
    expect(out.action).toEqual(Action.noop);
    expect(out.state).toEqual({ type: "idle", phase: "sight" });
  });

  it("returns to sight after act", () => {
    const out = stepIdle(
      { type: "idle", phase: "act" },
      ok({ name: "press", key: "ArrowUp" }),
    );
    expect(out.state).toEqual({
      type: "idle",
      phase: "sight",
      freeTalkUntil: undefined,
    });
    expect(out.action).toBeUndefined();
  });

  it("retries immediately on the result screen while silent (no free-talk wait)", () => {
    const out = stepIdle(
      { type: "idle", phase: "sight" },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result", { score: 12 }) as any,
      1_000_000,
      () => true,
    );
    expect(out.action).toEqual(Action.clickByElementId("btn-retry"));
    expect(out.state).toEqual({
      type: "idle",
      phase: "act",
      freeTalkUntil: undefined,
    });
  });

  it("ends the free-talk window right away when silence starts mid-window", () => {
    const freeTalkUntil = 2_000_000;
    const out = stepIdle(
      { type: "idle", phase: "freeTalk", freeTalkUntil },
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      idleAt("result", { score: 12 }) as any,
      freeTalkUntil - 1,
      () => true,
    );
    expect(out.action).toEqual(Action.clickByElementId("btn-retry"));
    expect(out.state).toEqual({
      type: "idle",
      phase: "act",
      freeTalkUntil: undefined,
    });
  });
});

describe("vigilant-fiesta solver — silence (休憩)", () => {
  it("skips the free-talk window and retries immediately while isSilent() is true", () => {
    const gen = solver(
      { type: "idle", phase: "sight" },
      { isSilent: () => true },
    );
    expect(gen.next().value).toEqual(Action.noop);
    expect(
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      gen.next(idleAt("result", { score: 30, level: 1 }) as any).value,
    ).toEqual(Action.clickByElementId("btn-retry"));
  });

  it("still enters the free-talk window when speechable (default listeners)", () => {
    const gen = solver({ type: "idle", phase: "sight" });
    expect(gen.next().value).toEqual(Action.noop);
    expect(
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      gen.next(idleAt("result", { score: 30, level: 1 }) as any).value,
    ).toEqual(Action.noop);
  });
});

describe("vigilant-fiesta solver generator — full play cycle", () => {
  it("open → fill name → start without consent click when already granted", () => {
    const gen = solver({ type: "initialize" });
    expect(gen.next().value).toEqual(Action.open(getGameHomeUrl()));
    expect(gen.next(ok(Action.open(getGameHomeUrl()))).value).toEqual(
      Action.noop,
    );
    const fill = gen.next(idleAt("title", { consentRequired: false })).value;
    expect(fill).toEqual({
      name: "fill",
      value: "馬可無序",
      on: { selector: "#screen-title", role: "textbox" },
    });
    expect(gen.next(ok(fillPlayerName())).value).toEqual(
      Action.clickByElementId("btn-start"),
    );
  });

  it("retries consent sight after a failed consent click and then starts", () => {
    const gen = solver({ type: "initialize" });
    expect(gen.next().value).toEqual(Action.open(getGameHomeUrl()));
    expect(gen.next(ok(Action.open(getGameHomeUrl()))).value).toEqual(
      Action.noop,
    );
    const consentAction = Action.clickByElementId("consent-accept");
    expect(gen.next(idleAt("title", { consentRequired: true })).value).toEqual(
      consentAction,
    );
    // Failed click → outer loop re-sights via noop rather than starting early.
    expect(
      gen.next({
        name: "result",
        succeeded: false,
        action: consentAction,
      }).value,
    ).toEqual(Action.noop);
    expect(gen.next(idleAt("title", { consentRequired: true })).value).toEqual(
      consentAction,
    );
    const fill = gen.next(ok(consentAction)).value;
    expect(fill).toEqual({
      name: "fill",
      value: "馬可無序",
      on: { selector: "#screen-title", role: "textbox" },
    });
    expect(gen.next(ok(fillPlayerName())).value).toEqual(
      Action.clickByElementId("btn-start"),
    );
  });

  it("open → start → play keys → free-talk → retry → play again", () => {
    process.env.VIGILANT_FIESTA_FREE_TALK_MS = "1000";
    const home = DEFAULT_GAME_HOME_URL;

    let fakeNow = 1_000_000;
    const realNow = Date.now;
    Date.now = () => fakeNow;

    try {
      const gen = solver({ type: "initialize" });
      const actions: Action.Action[] = [];

      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
      const step = (event?: any) => {
        const r = event === undefined ? gen.next() : gen.next(event);
        if (!r.done && r.value) actions.push(r.value as Action.Action);
        return r;
      };

      // open
      let r = step();
      expect(r.value).toEqual(Action.open(home));
      r = step(ok(Action.open(home)));

      // consent sight → 同意する → start
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("title", { consentRequired: true }));
      expect(r.value).toEqual(Action.clickByElementId("consent-accept"));
      r = step(ok(Action.clickByElementId("consent-accept")));

      // fill player name then start
      expect(r.value).toEqual({
        name: "fill",
        value: "馬可無序",
        on: { selector: "#screen-title", role: "textbox" },
      });
      r = step(ok(r.value as Action.Action));
      expect(r.value).toEqual(Action.clickByElementId("btn-start"));
      r = step(ok(Action.clickByElementId("btn-start")));

      // first sight → title (safety) then start already done; playing
      // handleIdle starts with sight + event undefined → noop
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("playing", { score: 0, level: 1 }));
      expect(r.value?.name).toBe("press");
      const playKey = r.value as Action.Action;
      r = step(ok(playKey));

      // act → sight (no action from stepIdle act, handleIdle returns then re-enters)
      // After act without action, handleIdle returns; solver re-enters handleIdle
      // which starts with event undefined → noop
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("playing", { score: 10, level: 1 }));
      expect(r.value?.name).toBe("press");
      r = step(ok(r.value as Action.Action));

      // game over
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("result", { score: 30, level: 1 }));
      expect(r.value).toEqual(Action.noop); // freeTalk
      expect(
        actions.filter(
          // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
          (a) => a.name === "click" && (a as any).target?.id === "btn-retry",
        ),
      ).toHaveLength(0);

      // still free-talking
      r = step(idleAt("result", { score: 30, level: 1 }));
      expect(r.value).toEqual(Action.noop);

      // window elapsed
      fakeNow += 1000;
      r = step(idleAt("result", { score: 30, level: 1 }));
      expect(r.value).toEqual(Action.clickByElementId("btn-retry"));
      r = step(ok(Action.clickByElementId("btn-retry")));

      // after retry act → sight → playing again
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("playing", { score: 0, level: 1 }));
      expect(r.value?.name).toBe("press");

      // Consent click and player name fill must happen before the first start click
      const clickedId = (a: Action.Action): string | undefined =>
        a.name === "click" && a.target.type === "id" ? a.target.id : undefined;
      const consentIndex = actions.findIndex(
        (a) => clickedId(a) === "consent-accept",
      );
      const fillIndex = actions.findIndex(
        (a: Action.Action) =>
          a.name === "fill" && a.on.selector === PLAYER_NAME_TARGET.selector,
      );
      const startIndex = actions.findIndex((a) => clickedId(a) === "btn-start");
      expect(consentIndex).toBeGreaterThanOrEqual(0);
      expect(fillIndex).toBeGreaterThan(consentIndex);
      expect(startIndex).toBeGreaterThan(fillIndex);
      const fillAction = actions[fillIndex];
      expect(fillAction?.name).toBe("fill");
      if (fillAction?.name === "fill")
        expect(fillAction.value).toBe(PLAYER_NAME);

      // Must have: open, start, at least one press, retry
      expect(actions.some((a) => a.name === "open")).toBe(true);
      expect(
        actions.some(
          // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
          (a) => a.name === "click" && (a as any).target?.id === "btn-start",
        ),
      ).toBe(true);
      expect(actions.some((a) => a.name === "press")).toBe(true);
      expect(
        actions.some(
          // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
          (a) => a.name === "click" && (a as any).target?.id === "btn-retry",
        ),
      ).toBe(true);
    } finally {
      Date.now = realNow;
    }
  });

  it("does not skip start when open fails then succeeds path stays on open", () => {
    const gen = solver({ type: "initialize" });
    const first = gen.next();
    expect(first.value).toEqual(Action.open(getGameHomeUrl()));
    const stay = gen.next({
      name: "result",
      succeeded: false,
      action: Action.open(getGameHomeUrl()),
      // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
    } as any);
    // failed open keeps initialize; may yield open again or same phase without action
    // stepInitialize open failure returns same phase open without advancing
    // handleInitialize: no action + event set + same phase → return state (stuck until outer re-run)
    // Actually looking at handleInitialize - if !out.action and event !== undefined && s.phase === prevPhase, return s
    // So generator ends handleInitialize with initialize open - outer while loops and re-enters handleInitialize
    // which starts with event undefined → open again
    expect(stay.done).toBe(false);
    if (!stay.done) {
      // re-entered initialize → open again
      expect(stay.value).toEqual(Action.open(getGameHomeUrl()));
    }
  });

  it("never fills the player name during frozen RTMPS VRT capture", () => {
    // Same environment as tests/vrt-rtmps/capture-rtmps.sh: keep the committed
    // baseline unchanged by holding the blank title screen without name input.
    process.env.VIGILANT_FIESTA_VRT_FREEZE = "1";
    process.env.VIGILANT_FIESTA_TITLE_DWELL_MS = "120000";
    const gen = solver({ type: "initialize" });
    const actions: Action.Action[] = [];
    // biome-ignore lint/suspicious/noExplicitAny: test-only partial state/action cast
    const step = (event?: any) => {
      const r = event === undefined ? gen.next() : gen.next(event);
      if (!r.done && r.value) actions.push(r.value as Action.Action);
      return r;
    };

    let r = step();
    expect(r.value).toEqual(Action.open(getGameHomeUrl()));
    r = step(ok(Action.open(getGameHomeUrl())));
    expect(r.value).toEqual(Action.noop);
    r = step(idleAt("title", { consentRequired: true }));
    expect(r.value).toEqual(Action.clickByElementId("consent-accept"));
    r = step(ok(Action.clickByElementId("consent-accept")));

    // Repeated title sights, as the real browser loop delivers them.
    for (let i = 0; i < 3; i++) {
      expect(r.value).toEqual(Action.noop);
      r = step(idleAt("title", { consentRequired: false }));
    }
    expect(r.value).toEqual(Action.noop);
    expect(actions.some((a) => a.name === "fill")).toBe(false);
    expect(actions.some((a) => a.name === "press")).toBe(false);
  });
});
