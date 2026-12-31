import { describe, expect, it } from "bun:test";
import {
  CONFIRMATION_DELAY_MS,
  createStreamHealthConfirmer,
  FPS_RECOVERY_MIN_GAIN,
  INTERMITTENT_COLLAPSE_MIN_AVG_FPS,
  isIntermittentCollapse,
  isRecoveringWarmup,
  isSlowButAliveWarmup,
  isWarmupSignature,
} from "./streamHealthConfirmation";

/** The measured 5 fps picture from issue #1820 (checked at 19:09:41 JST). */
const incident1820 = {
  audioPlaying: true,
  videoPlaying: false,
  gameScreenPlaying: false,
  videoCurrentTimeStart: 21.836314,
  videoCurrentTimeEnd: 31.86425,
  videoMinFps: 5,
  gameMinFps: 5,
  videoAvgFps: 6.6,
  gameAvgFps: 6.7,
  blackScreen: false,
};

/** The first (1 fps) and second (5 fps) measurements from issue #1822. */
const incident1822First = {
  audioPlaying: true,
  videoPlaying: false,
  gameScreenPlaying: false,
  videoCurrentTimeStart: 22.660683,
  videoCurrentTimeEnd: 32.700747,
  videoMinFps: 1,
  gameMinFps: 1,
  videoAvgFps: 2.3,
  gameAvgFps: 2.3,
  blackScreen: false,
};

const incident1822Second = {
  ...incident1822First,
  videoCurrentTimeStart: 23.410884,
  videoCurrentTimeEnd: 33.454785,
  videoMinFps: 5,
  gameMinFps: 5,
  videoAvgFps: 6.6,
  gameAvgFps: 6.7,
};

/**
 * The 03:21 picture from issue #1828: `check-stream.ts` flagged a black screen
 * because of a zero minimum bucket, but both regions still changed frames.
 */
const incident1828 = {
  ...incident1820,
  blackScreen: true,
  videoCurrentTimeStart: 21.255063,
  videoCurrentTimeEnd: 31.294692,
  videoMinFps: 0,
  gameMinFps: 0,
  videoAvgFps: 1.2,
  gameAvgFps: 0.9,
};

/**
 * The 15:49 first / 15:53 confirmation measurements on 2026-12-30. The
 * confirmation averaged ~18 changed fps in both regions yet had an empty
 * one-second bucket in both; 21 minutes later the stream collapsed to a full
 * black screen (#1869).
 */
const incident1869First = {
  ...incident1820,
  blackScreen: false,
  videoCurrentTimeStart: 22.52883,
  videoCurrentTimeEnd: 32.584344,
  videoMinFps: 1,
  gameMinFps: 1,
  videoAvgFps: 3.6,
  gameAvgFps: 3.6,
};

const incident1869Confirmation = {
  ...incident1869First,
  blackScreen: true,
  videoCurrentTimeStart: 25.2,
  videoCurrentTimeEnd: 35.3,
  videoMinFps: 0,
  gameMinFps: 0,
  videoAvgFps: 18.3,
  gameAvgFps: 18.7,
};

/**
 * The 15:17 first / 15:20 confirmation measurements on 2026-12-31. The
 * confirmation lost a whole one-second bucket in both regions while averaging
 * 6.8 / 7.2 fps; deferred as "slow but alive", it was followed by two more
 * deferrals and a full 0 / 0 black screen at 15:55 (#1892).
 */
const incident1892First = {
  ...incident1820,
  videoCurrentTimeStart: 21.740929,
  videoCurrentTimeEnd: 31.753089,
  videoMinFps: 4,
  gameMinFps: 4,
  videoAvgFps: 17.5,
  gameAvgFps: 19.2,
  blackScreen: false,
};

const incident1892Confirmation = {
  ...incident1892First,
  videoCurrentTimeStart: 20.886767,
  videoCurrentTimeEnd: 30.919008,
  videoMinFps: 0,
  gameMinFps: 0,
  videoAvgFps: 6.8,
  gameAvgFps: 7.2,
  blackScreen: true,
};

/**
 * The 21:49 JST measurement on 2026-12-31 (#1896): audio and the media clock
 * kept advancing, but both regions delivered 0 changed frames for the whole
 * window and the picture was black. This is a total collapse, not warm-up or a
 * slow ramp, so it must be acted on immediately.
 */
const incident1896 = {
  ...incident1820,
  videoCurrentTimeStart: 19.422065,
  videoCurrentTimeEnd: 29.446148,
  videoMinFps: 0,
  gameMinFps: 0,
  videoAvgFps: 0,
  gameAvgFps: 0,
  blackScreen: true,
};

describe("isWarmupSignature", () => {
  it("recognises the 5 fps picture measured right after CD restarted the units", () => {
    expect(isWarmupSignature(incident1820)).toBe(true);
  });

  it("does not defer a collapsed black screen with no measured frames", () => {
    expect(
      isWarmupSignature({
        ...incident1820,
        blackScreen: true,
        videoMinFps: 0,
        gameMinFps: 0,
        videoAvgFps: 0,
        gameAvgFps: 0,
      }),
    ).toBe(false);
  });

  it("defers a black-screen flag that still measured frame changes (issue #1828)", () => {
    expect(
      isWarmupSignature({
        ...incident1820,
        blackScreen: true,
        videoMinFps: 0,
        gameMinFps: 0,
        videoAvgFps: 1.2,
        gameAvgFps: 0.9,
      }),
    ).toBe(true);
  });

  it("rejects a total 0/0 fps black collapse (issue #1896)", () => {
    expect(isWarmupSignature(incident1896)).toBe(false);
  });

  it("does not defer silence, a stalled clock or an unmeasured picture", () => {
    expect(isWarmupSignature({ ...incident1820, audioPlaying: false })).toBe(
      false,
    );
    expect(
      isWarmupSignature({ ...incident1820, videoCurrentTimeEnd: 21.9 }),
    ).toBe(false);
    expect(isWarmupSignature({ audioPlaying: true })).toBe(false);
  });

  it("does not defer a picture that already meets the fps floor", () => {
    expect(
      isWarmupSignature({
        ...incident1820,
        videoPlaying: true,
        gameScreenPlaying: true,
        videoMinFps: 24,
        gameMinFps: 24,
      }),
    ).toBe(false);
  });
});

describe("isRecoveringWarmup", () => {
  it("recognises the 1 -> 5 fps recovery measured in issue #1822", () => {
    expect(isRecoveringWarmup(incident1822First, incident1822Second)).toBe(
      true,
    );
  });

  it("does not defer a flat or worsening picture", () => {
    expect(isRecoveringWarmup(incident1820, incident1820)).toBe(false);
    expect(isRecoveringWarmup(incident1822Second, incident1822First)).toBe(
      false,
    );
  });

  it("does not defer a gain below the noise floor", () => {
    expect(
      isRecoveringWarmup(incident1820, {
        ...incident1820,
        videoAvgFps: incident1820.videoAvgFps + FPS_RECOVERY_MIN_GAIN - 1,
        gameAvgFps: incident1820.gameAvgFps + FPS_RECOVERY_MIN_GAIN - 1,
      }),
    ).toBe(false);
  });

  it("does not defer when only one region improved", () => {
    expect(
      isRecoveringWarmup(incident1820, {
        ...incident1820,
        gameAvgFps: incident1820.gameAvgFps,
      }),
    ).toBe(false);
  });

  it("does not defer a picture whose averages were not measured", () => {
    expect(
      isRecoveringWarmup(incident1822First, {
        ...incident1822Second,
        videoAvgFps: undefined,
      }),
    ).toBe(false);
  });

  it("does not defer a second picture that collapsed to a real black screen", () => {
    expect(
      isRecoveringWarmup(incident1822First, {
        ...incident1822Second,
        blackScreen: true,
        videoMinFps: 0,
        gameMinFps: 0,
        videoAvgFps: 0,
        gameAvgFps: 0,
      }),
    ).toBe(false);
  });

  it("does not defer a second picture with intermittent total freezes (issue #1869)", () => {
    expect(
      isRecoveringWarmup(incident1869First, incident1869Confirmation),
    ).toBe(false);
  });

  it("does not defer a confirmation that dropped into empty buckets (issue #1892)", () => {
    expect(
      isRecoveringWarmup(incident1892First, incident1892Confirmation),
    ).toBe(false);
  });
});

describe("isSlowButAliveWarmup", () => {
  it("recognises the flat 3-5 fps picture measured in issue #1826 as alive", () => {
    expect(
      isSlowButAliveWarmup({
        ...incident1820,
        videoMinFps: 3,
        gameMinFps: 3,
        videoAvgFps: 5.3,
        gameAvgFps: 5.4,
      }),
    ).toBe(true);
  });

  it("does not defer a collapsed near-zero picture", () => {
    expect(
      isSlowButAliveWarmup({
        ...incident1820,
        videoMinFps: 0,
        gameMinFps: 0,
        videoAvgFps: 0.1,
        gameAvgFps: 0.1,
      }),
    ).toBe(false);
  });

  it("recognises the black-screen flag with measured frame changes (issue #1828)", () => {
    expect(isSlowButAliveWarmup(incident1828)).toBe(true);
  });

  it("does not defer an unchanged black-screen flag with no measured frames", () => {
    expect(
      isSlowButAliveWarmup({
        ...incident1828,
        videoAvgFps: 0,
        gameAvgFps: 0,
      }),
    ).toBe(false);
  });

  it("defers an empty bucket that still averaged changed frames without the flag", () => {
    expect(
      isSlowButAliveWarmup({
        ...incident1828,
        blackScreen: false,
        videoMinFps: 0,
        gameMinFps: 9,
        videoAvgFps: 1.2,
        gameAvgFps: 5.3,
      }),
    ).toBe(true);
  });

  it("does not defer an average at the frame-production boundary", () => {
    expect(
      isSlowButAliveWarmup({
        ...incident1828,
        videoAvgFps: 0.49,
        gameAvgFps: 0.9,
      }),
    ).toBe(false);
  });

  it("does not defer when averages are missing", () => {
    expect(
      isSlowButAliveWarmup({ ...incident1820, videoAvgFps: undefined }),
    ).toBe(false);
  });

  it("does not defer a high-average picture with an empty bucket in both regions (issue #1869)", () => {
    expect(isSlowButAliveWarmup(incident1869Confirmation)).toBe(false);
  });

  it("does not defer a mid-range average with an empty bucket in both regions (issue #1892)", () => {
    expect(isSlowButAliveWarmup(incident1892Confirmation)).toBe(false);
  });

  it("does not defer a non-warmup failure", () => {
    expect(isSlowButAliveWarmup({ ...incident1820, audioPlaying: false })).toBe(
      false,
    );
    expect(
      isSlowButAliveWarmup({
        ...incident1820,
        videoCurrentTimeEnd: 21.9,
      }),
    ).toBe(false);
  });
});

describe("isIntermittentCollapse", () => {
  it("recognises the 0/18.3 confirmation that preceded the #1869 black collapse", () => {
    expect(isIntermittentCollapse(incident1869Confirmation)).toBe(true);
    expect(
      isIntermittentCollapse({
        ...incident1869Confirmation,
        videoAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS,
        gameAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS,
      }),
    ).toBe(true);
  });

  it("recognises the 0/6.8 confirmation that preceded the #1892 black collapse", () => {
    expect(isIntermittentCollapse(incident1892Confirmation)).toBe(true);
    expect(
      isIntermittentCollapse({
        ...incident1892Confirmation,
        videoAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS,
        gameAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS,
      }),
    ).toBe(true);
  });

  it("does not classify a slow low-average picture as an intermittent collapse", () => {
    expect(isIntermittentCollapse(incident1828)).toBe(false);
    expect(
      isIntermittentCollapse({
        ...incident1869Confirmation,
        videoAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS - 0.1,
      }),
    ).toBe(false);
    expect(
      isIntermittentCollapse({
        ...incident1869Confirmation,
        gameAvgFps: INTERMITTENT_COLLAPSE_MIN_AVG_FPS - 0.1,
      }),
    ).toBe(false);
  });

  it("requires both regions to have an empty bucket", () => {
    expect(
      isIntermittentCollapse({ ...incident1869Confirmation, gameMinFps: 1 }),
    ).toBe(false);
    expect(
      isIntermittentCollapse({ ...incident1869Confirmation, videoMinFps: 1 }),
    ).toBe(false);
  });

  it("fails closed when an average is missing or negative", () => {
    expect(
      isIntermittentCollapse({
        ...incident1869Confirmation,
        videoAvgFps: undefined,
      }),
    ).toBe(false);
    expect(
      isIntermittentCollapse({ ...incident1869Confirmation, gameAvgFps: -1 }),
    ).toBe(false);
  });
});

describe("createStreamHealthConfirmer", () => {
  it("waits out the warm-up window and reports only if the picture is still bad", async () => {
    const slept: number[] = [];
    let checks = 0;
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      sleep: async (ms) => {
        slept.push(ms);
      },
      runCheck: async () => {
        checks += 1;
        return { healthy: false };
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
    expect(slept).toEqual([CONFIRMATION_DELAY_MS]);
    expect(checks).toBe(1);
  });

  it("skips reporting and recovery when the second picture recovered", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      sleep: async () => undefined,
      runCheck: async () => ({ healthy: true }),
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: true,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("skips reporting and recovery when the second picture is still recovering", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1822First,
      sleep: async () => undefined,
      runCheck: async () => ({
        healthy: false,
        evidence: incident1822Second,
      }),
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: false,
      recovering: true,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("reports when the re-measured picture is flat and collapsed (not alive)", async () => {
    const collapsed = {
      ...incident1820,
      videoMinFps: 0,
      gameMinFps: 0,
      videoAvgFps: 0.2,
      gameAvgFps: 0.2,
    };
    const confirm = createStreamHealthConfirmer({
      evidence: collapsed,
      sleep: async () => undefined,
      runCheck: async () => ({ healthy: false, evidence: collapsed }),
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("defers a flat but alive slow picture (issue #1826) instead of restarting", async () => {
    const incident1826 = {
      ...incident1820,
      videoMinFps: 3,
      gameMinFps: 3,
      videoAvgFps: 5.3,
      gameAvgFps: 5.4,
    };
    const confirm = createStreamHealthConfirmer({
      evidence: incident1826,
      sleep: async () => undefined,
      runCheck: async () => ({ healthy: false, evidence: incident1826 }),
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: false,
      recovering: true,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("acts at once, without waiting, when the failure cannot be warm-up", async () => {
    let checks = 0;
    const confirm = createStreamHealthConfirmer({
      evidence: { ...incident1820, audioPlaying: false },
      sleep: async () => {
        throw new Error("a decisive failure must not wait");
      },
      runCheck: async () => {
        checks += 1;
        return { healthy: true };
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: false,
      recovered: false,
      recovering: false,
      delayMs: 0,
    });
    expect(checks).toBe(0);
  });

  it("acts at once on a collapsed black screen", async () => {
    let checks = 0;
    const confirm = createStreamHealthConfirmer({
      evidence: {
        ...incident1828,
        videoAvgFps: 0,
        gameAvgFps: 0,
      },
      sleep: async () => {
        throw new Error("a collapsed picture must not wait");
      },
      runCheck: async () => {
        checks += 1;
        return { healthy: true };
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: false,
      recovered: false,
      recovering: false,
      delayMs: 0,
    });
    expect(checks).toBe(0);
  });

  it("confirms the slow black-screen-flagged picture from issue #1828 before acting", async () => {
    const slept: number[] = [];
    const confirm = createStreamHealthConfirmer({
      evidence: incident1828,
      sleep: async (ms) => {
        slept.push(ms);
      },
      // A next measurement below the floor but without an empty bucket:
      // restarting would only put the encoder back at the start of the ramp.
      runCheck: async () => ({
        healthy: false,
        evidence: {
          ...incident1828,
          blackScreen: false,
          videoMinFps: 3,
          gameMinFps: 3,
          videoAvgFps: 5.3,
          gameAvgFps: 5.3,
        },
      }),
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: false,
      recovering: true,
      delayMs: CONFIRMATION_DELAY_MS,
    });
    expect(slept).toEqual([CONFIRMATION_DELAY_MS]);
  });

  it("defers a repeated black-screen flag that still measured frame changes", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1828,
      sleep: async () => undefined,
      runCheck: async () => ({ healthy: false, evidence: incident1828 }),
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: false,
      recovering: true,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("reports when the confirmation of a black-screen flag collapsed to no frames", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1828,
      sleep: async () => undefined,
      runCheck: async () => ({
        healthy: false,
        evidence: {
          ...incident1828,
          videoAvgFps: 0,
          gameAvgFps: 0,
        },
      }),
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("fails open when the confirmation check throws", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      sleep: async () => undefined,
      runCheck: async () => {
        throw new Error("playwright crashed");
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("does not defer an intermittent collapse that improved its average (issue #1869)", async () => {
    expect(
      isRecoveringWarmup(incident1869First, incident1869Confirmation),
    ).toBe(false);
    expect(isSlowButAliveWarmup(incident1869Confirmation)).toBe(false);

    const confirm = createStreamHealthConfirmer({
      evidence: incident1869First,
      sleep: async () => undefined,
      runCheck: async () => ({
        healthy: false,
        evidence: incident1869Confirmation,
      }),
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("reports a mid-range intermittent collapse instead of deferring it (issue #1892)", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1892First,
      sleep: async () => undefined,
      runCheck: async () => ({
        healthy: false,
        evidence: incident1892Confirmation,
      }),
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      recovering: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("acts immediately on a total 0/0 fps black collapse (issue #1896)", async () => {
    let checks = 0;
    const confirm = createStreamHealthConfirmer({
      evidence: incident1896,
      sleep: async () => {
        throw new Error("should not wait for a total collapse");
      },
      runCheck: async () => {
        checks += 1;
        return { healthy: false };
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: false,
      recovered: false,
      recovering: false,
      delayMs: 0,
    });
    expect(checks).toBe(0);
  });

  it("honours a shorter delay in tests", async () => {
    const slept: number[] = [];
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      delayMs: 10,
      sleep: async (ms) => {
        slept.push(ms);
      },
      runCheck: async () => ({ healthy: false }),
    });

    await confirm();
    expect(slept).toEqual([10]);
  });
});
