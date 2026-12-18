import { describe, expect, it } from "bun:test";
import {
  CONFIRMATION_DELAY_MS,
  createStreamHealthConfirmer,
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
  blackScreen: false,
};

describe("isWarmupSignature", () => {
  it("recognises the 5 fps picture measured right after CD restarted the units", () => {
    expect(isWarmupSignature(incident1820)).toBe(true);
  });

  it("does not defer the emergency black-screen case", () => {
    expect(
      isWarmupSignature({
        ...incident1820,
        blackScreen: true,
        videoMinFps: 0,
        gameMinFps: 0,
      }),
    ).toBe(false);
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
        return false;
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: true,
      recovered: false,
      delayMs: CONFIRMATION_DELAY_MS,
    });
    expect(slept).toEqual([CONFIRMATION_DELAY_MS]);
    expect(checks).toBe(1);
  });

  it("skips reporting and recovery when the second picture recovered", async () => {
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      sleep: async () => undefined,
      runCheck: async () => true,
    });

    expect(await confirm()).toEqual({
      act: false,
      reconfirmed: true,
      recovered: true,
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("acts at once, without waiting, when the failure cannot be warm-up", async () => {
    let checks = 0;
    const confirm = createStreamHealthConfirmer({
      evidence: { ...incident1820, blackScreen: true },
      sleep: async () => {
        throw new Error("a decisive failure must not wait");
      },
      runCheck: async () => {
        checks += 1;
        return true;
      },
    });

    expect(await confirm()).toEqual({
      act: true,
      reconfirmed: false,
      recovered: false,
      delayMs: 0,
    });
    expect(checks).toBe(0);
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
      delayMs: CONFIRMATION_DELAY_MS,
    });
  });

  it("honours a shorter delay in tests", async () => {
    const slept: number[] = [];
    const confirm = createStreamHealthConfirmer({
      evidence: incident1820,
      delayMs: 10,
      sleep: async (ms) => {
        slept.push(ms);
      },
      runCheck: async () => false,
    });

    await confirm();
    expect(slept).toEqual([10]);
  });
});
