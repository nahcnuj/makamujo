import { describe, expect, it } from "bun:test";
import {
  classifyMeasurement,
  didAudioDecodedBytesReset,
  didPlaybackStall,
  formatJst,
  GAME_MIN_FPS,
  isAudioPlaying,
  isCapturableMediaSource,
  isFpsAboveThreshold,
  isInAdContainer,
  isMeasurementUnusable,
  isOverallOk,
  isProgramNotOnAir,
  isVideoReady,
  type MotionSample,
  type MotionSamples,
  measurementFailurePhenomenon,
  measurementRetryReason,
  type PlaybackMeasurement,
  PROGRAM_START_SKEW_TOLERANCE_MS,
  parseScheduledStartJst,
  shouldReMeasure,
  summarizeFps,
  toErrorResult,
  VIDEO_MIN_FPS,
  type VideoState,
  waitForMeasurableVideo,
  waitForPlaybackStart,
  wasAdvertisementShown,
} from "./check-stream.ts";

describe("formatJst", () => {
  it("formats date in JST with correct format", () => {
    const date = new Date("2024-01-15T12:30:45.000Z");
    const result = formatJst(date);
    expect(result).toBe("2024-01-15 21:30:45");
  });

  it("handles different months correctly", () => {
    const date = new Date("2024-12-25T00:00:00.000Z");
    const result = formatJst(date);
    expect(result).toBe("2024-12-25 09:00:00");
  });
});

describe("isAudioPlaying", () => {
  it("returns false when decoded bytes do not increase", () => {
    expect(isAudioPlaying(0, 0)).toBe(false);
    expect(isAudioPlaying(100, 100)).toBe(false);
  });

  it("returns true when decoded bytes increase", () => {
    expect(isAudioPlaying(0, 1)).toBe(true);
    expect(isAudioPlaying(100, 250)).toBe(true);
  });
});

describe("didAudioDecodedBytesReset", () => {
  it("flags a counter that went backwards (the element was replaced)", () => {
    // Observed when the player rebuilt its media element mid-check:
    // the start and end probes watched different elements.
    expect(didAudioDecodedBytesReset(14129, 7690)).toBe(true);
  });

  it("accepts a counter that held still or advanced", () => {
    expect(didAudioDecodedBytesReset(0, 0)).toBe(false);
    expect(didAudioDecodedBytesReset(100, 100)).toBe(false);
    expect(didAudioDecodedBytesReset(100, 250)).toBe(false);
  });
});

describe("didPlaybackStall", () => {
  it("flags a window whose media clock failed to advance", () => {
    // Observed in issue #908: the settle wait handed the sampler a player
    // that had just been rebuilt, its clock parked on the startup frame, and
    // the static picture was judged as a stopped broadcast.
    expect(didPlaybackStall(0, 0)).toBe(true);
    expect(didPlaybackStall(120, 120.05)).toBe(true);
    expect(didPlaybackStall(10, 11.9)).toBe(true);
  });

  it("flags a media clock that went backwards", () => {
    expect(didPlaybackStall(10, 5)).toBe(true);
  });

  it("accepts a window that advanced past the warm-up floor", () => {
    // A stream freeze downstream of the player still delivers segments, so a
    // healthy clock keeps moving; only a local stall parks it.
    expect(didPlaybackStall(0, 2)).toBe(false);
    expect(didPlaybackStall(0, 10)).toBe(false);
    expect(didPlaybackStall(120, 131.4)).toBe(false);
  });
});

describe("shouldReMeasure", () => {
  const motionOf = (
    tainted: boolean,
    samples: MotionSample[],
  ): MotionSamples => ({
    tainted,
    elapsedMs: 10_000,
    samples,
    sawAdvertisement: false,
  });
  const twoSamples: MotionSample[] = [
    { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    { elapsedMs: 16, wholeChanged: true, gameChanged: true },
  ];

  it("accepts a window with enough frames and a stable counter", () => {
    expect(shouldReMeasure(motionOf(false, twoSamples), 0, 100)).toBe(false);
  });

  it("rejects a window that captured too few frames", () => {
    expect(shouldReMeasure(motionOf(false, []), 0, 100)).toBe(true);
    const oneSample: MotionSample[] = [
      { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    ];
    expect(shouldReMeasure(motionOf(false, oneSample), 0, 100)).toBe(true);
  });

  it("rejects a window whose canvas read failed", () => {
    expect(shouldReMeasure(motionOf(true, twoSamples), 0, 100)).toBe(true);
  });

  it("rejects a window whose decoded-audio counter went backwards", () => {
    expect(shouldReMeasure(motionOf(false, twoSamples), 14129, 7690)).toBe(
      true,
    );
  });
});

describe("isMeasurementUnusable", () => {
  const probe = (decodedAudioBytes: number, currentTime = 0): VideoState => ({
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime,
    decodedAudioBytes,
  });
  const motionOf = (
    tainted: boolean,
    samples: MotionSample[],
  ): MotionSamples => ({
    tainted,
    elapsedMs: 10_000,
    samples,
    sawAdvertisement: false,
  });
  const twoSamples: MotionSample[] = [
    { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    { elapsedMs: 16, wholeChanged: true, gameChanged: true },
  ];
  const measurementOf = (
    motion: MotionSamples,
    decodedAudioBytesStart: number,
    decodedAudioBytesEnd: number,
    currentTimeStart = 0,
    currentTimeEnd = 10,
  ): PlaybackMeasurement => ({
    startProbe: probe(decodedAudioBytesStart, currentTimeStart),
    motion,
    endProbe: probe(decodedAudioBytesEnd, currentTimeEnd),
  });

  it("rejects a window whose closing probe found no video", () => {
    // The live element was replaced by an advertisement (cross-origin) or
    // the player rebuilt it, so the window cannot be judged.
    expect(isMeasurementUnusable(null)).toBe(true);
  });

  it("accepts a window with enough frames and a stable counter", () => {
    expect(
      isMeasurementUnusable(measurementOf(motionOf(false, twoSamples), 0, 100)),
    ).toBe(false);
  });

  it("rejects a window that captured too few frames", () => {
    expect(
      isMeasurementUnusable(measurementOf(motionOf(false, []), 0, 100)),
    ).toBe(true);
  });

  it("rejects a window whose canvas read failed", () => {
    expect(
      isMeasurementUnusable(measurementOf(motionOf(true, twoSamples), 0, 100)),
    ).toBe(true);
  });

  it("rejects a window whose decoded-audio counter went backwards", () => {
    expect(
      isMeasurementUnusable(
        measurementOf(motionOf(false, twoSamples), 14129, 7690),
      ),
    ).toBe(true);
  });

  it("rejects a window whose media clock never advanced", () => {
    // The rebuilt player reports ready while still painting its startup
    // frame; judging that static picture would report a healthy stream as
    // stopped, so the window is discarded and re-measured instead.
    expect(
      isMeasurementUnusable(
        measurementOf(motionOf(false, twoSamples), 1035, 50_000, 120, 120.05),
      ),
    ).toBe(true);
  });
});

describe("wasAdvertisementShown", () => {
  const motionOf = (sawAdvertisement: boolean): MotionSamples => ({
    tainted: false,
    elapsedMs: 10_000,
    samples: [{ elapsedMs: 0, wholeChanged: false, gameChanged: false }],
    sawAdvertisement,
  });

  it("flags a window during which an advertisement played", () => {
    // A signed-out viewer gets pre-roll/mid-roll ads, and the live picture is
    // frozen while one plays, so the recorded motion does not describe the
    // program and the window must be discarded.
    expect(wasAdvertisementShown(motionOf(true))).toBe(true);
  });

  it("accepts a window with no advertisement", () => {
    expect(wasAdvertisementShown(motionOf(false))).toBe(false);
  });
});

describe("isMeasurementUnusable and advertisements", () => {
  // An advertisement is not a reason to reload the player (a reload triggers
  // a fresh pre-roll ad), so `isMeasurementUnusable` deliberately ignores it;
  // the caller waits the ad out using `wasAdvertisementShown` instead.
  it("does not treat an advertisement alone as unusable", () => {
    const measurement: PlaybackMeasurement = {
      startProbe: {
        found: true,
        videoWidth: 640,
        readyState: 2,
        paused: false,
        currentTime: 0,
        decodedAudioBytes: 0,
      },
      motion: {
        tainted: false,
        elapsedMs: 10_000,
        samples: [
          { elapsedMs: 0, wholeChanged: false, gameChanged: false },
          { elapsedMs: 16, wholeChanged: false, gameChanged: false },
        ],
        sawAdvertisement: true,
      },
      endProbe: {
        found: true,
        videoWidth: 640,
        readyState: 2,
        paused: false,
        currentTime: 10,
        decodedAudioBytes: 100,
      },
    };
    expect(isMeasurementUnusable(measurement)).toBe(false);
  });
});

describe("video and game FPS thresholds", () => {
  it("uses 24 fps for the whole video and the game screen", () => {
    expect(VIDEO_MIN_FPS).toBe(24);
    expect(GAME_MIN_FPS).toBe(24);
  });
});

describe("isVideoReady", () => {
  const advancing = { videoWidth: 640, readyState: 2, paused: false };

  it("rejects a player that has not decoded a frame yet", () => {
    // Right after waitForSelector("video") the element is attached but empty.
    expect(isVideoReady({ ...advancing, videoWidth: 0 })).toBe(false);
    expect(isVideoReady({ ...advancing, readyState: 1 })).toBe(false);
    expect(isVideoReady({ ...advancing, readyState: 0 })).toBe(false);
  });

  it("rejects a paused player", () => {
    expect(isVideoReady({ ...advancing, paused: true })).toBe(false);
  });

  it("accepts a decoded, advancing player", () => {
    expect(isVideoReady(advancing)).toBe(true);
    expect(isVideoReady({ ...advancing, readyState: 4 })).toBe(true);
    expect(isVideoReady({ ...advancing, videoWidth: 1280 })).toBe(true);
  });
});

describe("waitForMeasurableVideo", () => {
  const ready: VideoState = {
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime: 0,
    decodedAudioBytes: 0,
  };
  const absent: VideoState = {
    found: false,
    videoWidth: 0,
    readyState: 0,
    paused: true,
    currentTime: 0,
    decodedAudioBytes: 0,
  };
  const paused: VideoState = { ...ready, paused: true };

  /** Controllable clock + sleep so the wait never runs in real time. */
  const createClock = () => {
    let currentMs = 0;
    const sleeps: number[] = [];
    return {
      now: () => currentMs,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        currentMs += ms;
      },
      sleeps,
    };
  };

  it("returns the first probe when the video is already measurable", async () => {
    const clock = createClock();
    let taken = 0;

    const state = await waitForMeasurableVideo({
      probe: async () => {
        taken += 1;
        return ready;
      },
      timeoutMs: 1_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(state).toEqual(ready);
    expect(taken).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("keeps polling while the player re-attaches after an advertisement", async () => {
    // The live media source comes back a moment after the last ad frame;
    // measuring in that gap found no video and reported it as disappeared.
    const clock = createClock();
    let taken = 0;

    const state = await waitForMeasurableVideo({
      probe: async () => {
        taken += 1;
        return taken < 3 ? absent : ready;
      },
      timeoutMs: 1_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(state).toEqual(ready);
    expect(taken).toBe(3);
    expect(clock.sleeps).toEqual([100, 100]);
  });

  it("gives up at the deadline and hands back the unready probe", async () => {
    const clock = createClock();
    let taken = 0;

    const state = await waitForMeasurableVideo({
      probe: async () => {
        taken += 1;
        return absent;
      },
      timeoutMs: 250,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    // The caller measures anyway (or reports the failure) rather than hanging.
    expect(state).toEqual(absent);
    expect(isVideoReady(state)).toBe(false);
    expect(taken).toBe(4);
    expect(clock.sleeps).toEqual([100, 100, 100]);
  });

  it("treats a player left paused behind an advertisement as not ready", async () => {
    const clock = createClock();
    let taken = 0;

    const state = await waitForMeasurableVideo({
      probe: async () => {
        taken += 1;
        return paused;
      },
      timeoutMs: 0,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(state).toEqual(paused);
    expect(isVideoReady(state)).toBe(false);
    expect(taken).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("waits for the media clock to advance when asked", async () => {
    // The freshly rebuilt player reports ready while still painting its
    // startup frame; the wait has to outlast that static picture.
    const clock = createClock();
    let taken = 0;
    const advancing = [
      { ...ready, currentTime: 120 },
      { ...ready, currentTime: 120.5 },
      { ...ready, currentTime: 123 },
    ];

    const state = await waitForMeasurableVideo({
      probe: async () => {
        const next = advancing[Math.min(taken, advancing.length - 1)] ?? ready;
        taken += 1;
        return next;
      },
      timeoutMs: 1_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    expect(state.currentTime).toBe(123);
    expect(taken).toBe(3);
    expect(clock.sleeps).toEqual([100, 100]);
  });

  it("restarts the advance wait when the clock goes backwards", async () => {
    const clock = createClock();
    let taken = 0;
    const rebuilt = [
      { ...ready, currentTime: 50 },
      { ...ready, currentTime: 1 },
      { ...ready, currentTime: 3.5 },
    ];

    const state = await waitForMeasurableVideo({
      probe: async () => {
        const next = rebuilt[Math.min(taken, rebuilt.length - 1)] ?? ready;
        taken += 1;
        return next;
      },
      timeoutMs: 1_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    // The backwards probe reset the base, so 1 -> 3.5 is the measured advance.
    expect(state.currentTime).toBe(3.5);
    expect(taken).toBe(3);
  });

  it("hands back a ready but stalled probe at the deadline", async () => {
    // The caller measures anyway; the measurement's own stall check then
    // discards the window instead of judging the static picture.
    const clock = createClock();
    let taken = 0;
    const stalled = { ...ready, currentTime: 120 };

    const state = await waitForMeasurableVideo({
      probe: async () => {
        taken += 1;
        return stalled;
      },
      timeoutMs: 250,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    expect(state).toEqual(stalled);
    expect(isVideoReady(state)).toBe(true);
    expect(taken).toBe(4);
    expect(clock.sleeps).toEqual([100, 100, 100]);
  });

  it("restarts the advance wait when the player drops out mid-wait", async () => {
    const clock = createClock();
    let taken = 0;
    const recovering = [
      { ...ready, currentTime: 10 },
      absent,
      { ...ready, currentTime: 11 },
      { ...ready, currentTime: 13 },
    ];

    const state = await waitForMeasurableVideo({
      probe: async () => {
        const next =
          recovering[Math.min(taken, recovering.length - 1)] ?? ready;
        taken += 1;
        return next;
      },
      timeoutMs: 1_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    // The dropout reset the base to 11, so 13 clears the 2-second floor.
    expect(state.currentTime).toBe(13);
    expect(taken).toBe(4);
    expect(clock.sleeps).toEqual([100, 100, 100]);
  });
});

describe("waitForPlaybackStart", () => {
  const ready: VideoState = {
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime: 0,
    decodedAudioBytes: 0,
  };
  const absent: VideoState = {
    found: false,
    videoWidth: 0,
    readyState: 0,
    paused: true,
    currentTime: 0,
    decodedAudioBytes: 0,
  };

  /** Controllable clock + sleep so the wait never runs in real time. */
  const createClock = () => {
    let currentMs = 0;
    const sleeps: number[] = [];
    return {
      now: () => currentMs,
      sleep: async (ms: number) => {
        sleeps.push(ms);
        currentMs += ms;
      },
      sleeps,
    };
  };

  it("returns started once the live video is playing", async () => {
    const clock = createClock();
    let probes = 0;

    const outcome = await waitForPlaybackStart({
      probe: async () => {
        probes += 1;
        return ready;
      },
      probeAdvertisement: async () => false,
      timeoutMs: 1_000,
      advertisementTimeoutMs: 10_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome.started).toBe(true);
    expect(outcome.advertisementPlaying).toBe(false);
    expect(probes).toBe(1);
    expect(clock.sleeps).toEqual([]);
  });

  it("waits for the media clock to advance when asked", async () => {
    const clock = createClock();
    let probes = 0;
    const advancing = [
      { ...ready, currentTime: 120 },
      { ...ready, currentTime: 120.5 },
      { ...ready, currentTime: 123 },
    ];

    const outcome = await waitForPlaybackStart({
      probe: async () => {
        const next = advancing[Math.min(probes, advancing.length - 1)] ?? ready;
        probes += 1;
        return next;
      },
      probeAdvertisement: async () => false,
      timeoutMs: 1_000,
      advertisementTimeoutMs: 10_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    expect(outcome.started).toBe(true);
    expect(outcome.state.currentTime).toBe(123);
    expect(probes).toBe(3);
  });

  it("does not count advertisement time against the playback deadline", async () => {
    // A pre-roll longer than the playback timeout used to read as "playback
    // never started" (issue #919); the wait has to outlast the advertisement.
    const clock = createClock();
    const advertisementUntilMs = 600;

    const outcome = await waitForPlaybackStart({
      probe: async () => ready,
      probeAdvertisement: async () => clock.now() < advertisementUntilMs,
      timeoutMs: 300,
      advertisementTimeoutMs: 10_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome.started).toBe(true);
    expect(outcome.advertisementPlaying).toBe(false);
    expect(clock.now()).toBeGreaterThan(300);
  });

  it("gives up with the advertisement flag when an ad does not end", async () => {
    const clock = createClock();

    const outcome = await waitForPlaybackStart({
      probe: async () => absent,
      probeAdvertisement: async () => true,
      timeoutMs: 1_000,
      advertisementTimeoutMs: 250,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome.started).toBe(false);
    expect(outcome.advertisementPlaying).toBe(true);
  });

  it("gives up without the advertisement flag when playback never starts", async () => {
    const clock = createClock();

    const outcome = await waitForPlaybackStart({
      probe: async () => absent,
      probeAdvertisement: async () => false,
      timeoutMs: 250,
      advertisementTimeoutMs: 10_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
    });

    expect(outcome.started).toBe(false);
    expect(outcome.advertisementPlaying).toBe(false);
    expect(clock.sleeps).toEqual([100, 100, 100]);
  });

  it("restarts the warm-up when the player drops out mid-wait", async () => {
    const clock = createClock();
    let probes = 0;
    const recovering = [
      { ...ready, currentTime: 10 },
      absent,
      { ...ready, currentTime: 11 },
      { ...ready, currentTime: 13 },
    ];

    const outcome = await waitForPlaybackStart({
      probe: async () => {
        const next =
          recovering[Math.min(probes, recovering.length - 1)] ?? ready;
        probes += 1;
        return next;
      },
      probeAdvertisement: async () => false,
      timeoutMs: 1_000,
      advertisementTimeoutMs: 10_000,
      pollMs: 100,
      sleep: clock.sleep,
      now: clock.now,
      requireAdvanceSeconds: 2,
    });

    // The dropout reset the base to 11, so 13 clears the 2-second floor.
    expect(outcome.started).toBe(true);
    expect(outcome.state.currentTime).toBe(13);
  });
});

describe("isFpsAboveThreshold", () => {
  it("treats the threshold itself as safe", () => {
    expect(isFpsAboveThreshold(24, VIDEO_MIN_FPS)).toBe(true);
    expect(isFpsAboveThreshold(24, GAME_MIN_FPS)).toBe(true);
  });

  it("passes only when the minimum fps meets or exceeds the threshold", () => {
    expect(isFpsAboveThreshold(24.5, VIDEO_MIN_FPS)).toBe(true);
    expect(isFpsAboveThreshold(0, GAME_MIN_FPS)).toBe(false);
    expect(isFpsAboveThreshold(24.5, GAME_MIN_FPS)).toBe(true);
  });
});

describe("isOverallOk", () => {
  it("returns false if any check fails", () => {
    expect(isOverallOk(false, true, true)).toBe(false);
    expect(isOverallOk(true, false, true)).toBe(false);
    expect(isOverallOk(true, true, false)).toBe(false);
    expect(isOverallOk(false, false, false)).toBe(false);
  });

  it("returns true only when all three checks pass", () => {
    expect(isOverallOk(true, true, true)).toBe(true);
  });
});

describe("summarizeFps", () => {
  const sample = (elapsedMs: number, changed: boolean): MotionSample => ({
    elapsedMs,
    wholeChanged: changed,
    gameChanged: changed,
  });

  /** One changed frame every 100ms for the whole window. */
  const steadySamples = (
    windowMs: number,
    intervalMs: number,
  ): MotionSample[] => {
    const samples: MotionSample[] = [];
    for (let t = 0; t < windowMs; t += intervalMs) {
      samples.push(sample(t, true));
    }
    return samples;
  };

  it("reports zero fps for empty or still input", () => {
    expect(summarizeFps([], (s) => s.wholeChanged, 1000, 10000)).toEqual({
      minFps: 0,
      avgFps: 0,
      changedFrames: 0,
      comparedFrames: 0,
    });
    const still = steadySamples(10000, 100).map((s) => ({
      ...s,
      wholeChanged: false,
    }));
    expect(summarizeFps(still, (s) => s.wholeChanged, 1000, 10000)).toEqual({
      minFps: 0,
      avgFps: 0,
      changedFrames: 0,
      comparedFrames: 100,
    });
  });

  it("measures ten fps for one changed frame every 100ms", () => {
    const summary = summarizeFps(
      steadySamples(10000, 100),
      (s) => s.wholeChanged,
      1000,
      10000,
    );
    expect(summary.minFps).toBe(10);
    expect(summary.avgFps).toBe(10);
    expect(summary.changedFrames).toBe(100);
    expect(summary.comparedFrames).toBe(100);
  });

  it("exposes a one-second freeze as a zero minimum", () => {
    const samples = steadySamples(10000, 100).map((s) =>
      s.elapsedMs >= 4000 && s.elapsedMs < 5000
        ? { ...s, wholeChanged: false }
        : s,
    );
    const summary = summarizeFps(samples, (s) => s.wholeChanged, 1000, 10000);
    expect(summary.minFps).toBe(0);
    expect(summary.avgFps).toBe(9);
    expect(summary.changedFrames).toBe(90);
  });

  it("summarises a single region picked from each sample", () => {
    const samples = steadySamples(10000, 100).map((s, index) => ({
      ...s,
      gameChanged: index % 2 === 0,
    }));
    const summary = summarizeFps(samples, (s) => s.gameChanged, 1000, 10000);
    expect(summary.minFps).toBe(5);
    expect(summary.avgFps).toBe(5);
    expect(summary.changedFrames).toBe(50);
  });

  it("ignores samples recorded past the window", () => {
    const samples = [...steadySamples(10000, 100), sample(12000, true)];
    const summary = summarizeFps(samples, (s) => s.wholeChanged, 1000, 10000);
    expect(summary.changedFrames).toBe(100);
    expect(summary.comparedFrames).toBe(100);
  });
});

describe("30 fps delivery drop tolerance", () => {
  // The streaming profile publishes 30 fps, and the health check requires at
  // least 24 changed frames in every one-second bucket. That leaves room for
  // six dropped frames per second, which is the margin the environment tuning
  // protects: isolated misses stay healthy, while sustained drops still fail.
  const delivery = (droppedPerSecond: number): MotionSample[] => {
    const framesPerSecond = 30;
    const samples: MotionSample[] = [];
    for (let second = 0; second < 10; second += 1) {
      for (let frame = 0; frame < framesPerSecond; frame += 1) {
        const changed = frame >= droppedPerSecond;
        samples.push({
          elapsedMs: second * 1000 + (frame * 1000) / framesPerSecond,
          wholeChanged: changed,
          gameChanged: changed,
        });
      }
    }
    return samples;
  };

  it("keeps a 30 fps broadcast healthy when six frames per second drop", () => {
    const summary = summarizeFps(
      delivery(6),
      (s) => s.wholeChanged,
      1000,
      10000,
    );
    expect(summary.minFps).toBe(24);
    expect(isFpsAboveThreshold(summary.minFps, VIDEO_MIN_FPS)).toBe(true);
  });

  it("reports a 30 fps broadcast that loses seven frames per second", () => {
    const summary = summarizeFps(
      delivery(7),
      (s) => s.wholeChanged,
      1000,
      10000,
    );
    expect(summary.minFps).toBe(23);
    expect(isFpsAboveThreshold(summary.minFps, VIDEO_MIN_FPS)).toBe(false);
  });
});

describe("isCapturableMediaSource", () => {
  const origin = "https://live.nicovideo.jp";

  it("accepts the same-origin blob stream", () => {
    expect(
      isCapturableMediaSource(
        "blob:https://live.nicovideo.jp/5ff1666b-b664-423f-a456-00051a39e9e8",
        origin,
      ),
    ).toBe(true);
  });

  it("rejects a cross-origin advertisement video", () => {
    // Observed on the watch page: a mid-stream ad is a plain cross-origin
    // file, and drawing it taints the sampling canvas.
    expect(
      isCapturableMediaSource(
        "https://gcdn.2mdn.net/videoplayback/id/21b88bf5e807721e/itag/344/source/web_video_ads/file.mp4",
        origin,
      ),
    ).toBe(false);
  });

  it("accepts an element that has not loaded a source yet", () => {
    expect(isCapturableMediaSource("", origin)).toBe(true);
  });

  it("accepts a same-origin http source", () => {
    expect(
      isCapturableMediaSource(
        "https://live.nicovideo.jp/assets/sample.mp4",
        origin,
      ),
    ).toBe(true);
  });

  it("accepts data and mediastream sources", () => {
    expect(isCapturableMediaSource("data:video/mp4;base64,AAAA", origin)).toBe(
      true,
    );
    expect(isCapturableMediaSource("mediastream:abc", origin)).toBe(true);
  });

  it("rejects an unparseable source", () => {
    expect(isCapturableMediaSource("http://[invalid", origin)).toBe(false);
  });
});

describe("toErrorResult", () => {
  it("produces a failing result so the workflow can still file an issue", () => {
    const result = toErrorResult(
      new Error("Timeout 30000ms exceeded"),
      "2024-01-15 21:30:45",
    );
    expect(result.ok).toBe(false);
    expect(result.timestampJst).toBe("2024-01-15 21:30:45");
    expect(result.phenomena).toEqual([
      "チェック中に想定外のエラーが発生しました: Timeout 30000ms exceeded",
    ]);
    expect(result.details).toEqual({
      audioPlaying: false,
      videoPlaying: false,
      gameScreenPlaying: false,
    });
  });

  it("stringifies non-Error throwables", () => {
    const result = toErrorResult("boom", "2024-01-15 21:30:45");
    expect(result.ok).toBe(false);
    expect(result.phenomena).toEqual([
      "チェック中に想定外のエラーが発生しました: boom",
    ]);
  });
});

describe("isInAdContainer", () => {
  it("flags sticky advertisement surfaces", () => {
    expect(isInAdContainer("___ad-sticky-video___KZcuJ")).toBe(true);
    expect(isInAdContainer("_ap_apex_ad")).toBe(true);
    expect(isInAdContainer("apex")).toBe(true);
  });

  it("accepts the live program surface", () => {
    expect(isInAdContainer("___dlive-player___J_ZVV")).toBe(false);
    expect(isInAdContainer("___video___mddiR")).toBe(false);
    expect(isInAdContainer(null)).toBe(false);
    expect(isInAdContainer(undefined)).toBe(false);
  });
});

describe("parseScheduledStartJst", () => {
  it("parses the scheduled start from the issue #1843 watch page title", () => {
    expect(
      parseScheduledStartJst(
        "【Mathch-Three】滅茶苦茶なゲーム実況【自作ゲーム】 - 2026/12/26(土) 4:30開始 - ニコニコ生放送",
      ),
    ).toBe(Date.parse("2026-12-25T19:30:00.000Z"));
  });

  it("accepts single-digit and zero-padded hours", () => {
    expect(
      parseScheduledStartJst("昼 - 2026/12/20(日) 0:00開始 - ニコニコ生放送"),
    ).toBe(Date.parse("2026-12-19T15:00:00.000Z"));
    expect(parseScheduledStartJst("夜 - 2026/01/02(金) 23:05開始")).toBe(
      Date.parse("2026-01-02T14:05:00.000Z"),
    );
  });

  it("returns undefined when the title has no valid scheduled start", () => {
    expect(parseScheduledStartJst("some other title")).toBeUndefined();
    expect(parseScheduledStartJst("2026/13/01(木) 4:30開始")).toBeUndefined();
    expect(parseScheduledStartJst("2026/12/26(土) 25:00開始")).toBeUndefined();
  });
});

describe("isProgramNotOnAir", () => {
  const startMs = Date.parse("2026-12-25T19:30:00.000Z"); // 2026-12-26 04:30 JST
  const checkedAtMs = Date.parse("2026-12-25T19:20:21.000Z"); // 04:20:21 JST
  const title1843 =
    "【Mathch-Three】滅茶苦茶なゲーム実況【自作ゲーム】 - 2026/12/26(土) 4:30開始 - ニコニコ生放送";

  it("recognises the pre-start window from issue #1843", () => {
    expect(isProgramNotOnAir({ pageTitle: title1843 }, checkedAtMs)).toBe(true);
  });

  it("recognises a future start from embedded program data", () => {
    expect(isProgramNotOnAir({ startTimeMs: startMs }, checkedAtMs)).toBe(true);
  });

  it("trusts an explicit non-ON_AIR status", () => {
    expect(isProgramNotOnAir({ status: "STANDBY" }, checkedAtMs)).toBe(true);
    expect(isProgramNotOnAir({ status: "ENDED" }, checkedAtMs)).toBe(true);
  });

  it("does not skip a program that is ON_AIR even before its scheduled start", () => {
    expect(
      isProgramNotOnAir(
        {
          status: "ON_AIR",
          pageTitle: title1843,
          startTimeMs: startMs,
        },
        checkedAtMs,
      ),
    ).toBe(false);
  });

  it("does not skip once the scheduled start has passed", () => {
    expect(
      isProgramNotOnAir(
        { pageTitle: title1843 },
        startMs + PROGRAM_START_SKEW_TOLERANCE_MS + 1,
      ),
    ).toBe(false);
  });

  it("allows clock skew around the scheduled start", () => {
    expect(
      isProgramNotOnAir(
        { pageTitle: title1843 },
        startMs - PROGRAM_START_SKEW_TOLERANCE_MS,
      ),
    ).toBe(false);
  });

  it("fails closed when no on-air signal is available", () => {
    expect(isProgramNotOnAir({}, checkedAtMs)).toBe(false);
    expect(
      isProgramNotOnAir({ pageTitle: "no schedule in title" }, checkedAtMs),
    ).toBe(false);
  });
});

describe("measurementRetryReason", () => {
  const probe = (decodedAudioBytes: number, currentTime = 0): VideoState => ({
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime,
    decodedAudioBytes,
  });
  const motionOf = (
    tainted: boolean,
    samples: MotionSample[],
    sawAdvertisement = false,
  ): MotionSamples => ({
    tainted,
    elapsedMs: 10_000,
    samples,
    sawAdvertisement,
  });
  const twoSamples: MotionSample[] = [
    { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    { elapsedMs: 16, wholeChanged: true, gameChanged: true },
  ];
  const measurementOf = (
    motion: MotionSamples,
    decodedAudioBytesStart: number,
    decodedAudioBytesEnd: number,
    currentTimeStart = 0,
    currentTimeEnd = 10,
  ): PlaybackMeasurement => ({
    startProbe: probe(decodedAudioBytesStart, currentTimeStart),
    motion,
    endProbe: probe(decodedAudioBytesEnd, currentTimeEnd),
  });

  it("flags a measurement whose video disappeared before the closing probe", () => {
    // Historically the check gave up here and failed the whole run; the
    // caller reloads and re-measures instead.
    expect(measurementRetryReason(null)).toBe("video-disappeared");
  });

  it("prefers the advertisement reason over an unusable window", () => {
    expect(
      measurementRetryReason(measurementOf(motionOf(false, [], true), 0, 100)),
    ).toBe("advertisement");
  });

  it("flags a window that captured too few frames", () => {
    expect(
      measurementRetryReason(measurementOf(motionOf(false, []), 0, 100)),
    ).toBe("unusable");
  });

  it("flags a window whose canvas read failed", () => {
    expect(
      measurementRetryReason(measurementOf(motionOf(true, twoSamples), 0, 100)),
    ).toBe("unusable");
  });

  it("flags a window whose decoded-audio counter went backwards", () => {
    expect(
      measurementRetryReason(
        measurementOf(motionOf(false, twoSamples), 14129, 7690),
      ),
    ).toBe("unusable");
  });

  it("flags a window whose media clock never advanced", () => {
    expect(
      measurementRetryReason(
        measurementOf(motionOf(false, twoSamples), 0, 100, 120, 120.05),
      ),
    ).toBe("unusable");
  });

  it("returns null for a judgeable window", () => {
    expect(
      measurementRetryReason(
        measurementOf(motionOf(false, twoSamples), 0, 100),
      ),
    ).toBeNull();
  });
});

describe("classifyMeasurement", () => {
  const probe = (decodedAudioBytes: number, currentTime = 0): VideoState => ({
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime,
    decodedAudioBytes,
  });
  const twoSamples: MotionSample[] = [
    { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    { elapsedMs: 16, wholeChanged: true, gameChanged: true },
  ];
  const measurementOf = (
    overrides: {
      tainted?: boolean;
      samples?: MotionSample[];
      sawAdvertisement?: boolean;
      decodedAudioBytesStart?: number;
      decodedAudioBytesEnd?: number;
      currentTimeStart?: number;
      currentTimeEnd?: number;
    } = {},
  ): PlaybackMeasurement => ({
    startProbe: probe(
      overrides.decodedAudioBytesStart ?? 0,
      overrides.currentTimeStart ?? 0,
    ),
    motion: {
      tainted: overrides.tainted ?? false,
      elapsedMs: 10_000,
      samples: overrides.samples ?? twoSamples,
      sawAdvertisement: overrides.sawAdvertisement ?? false,
    },
    endProbe: probe(
      overrides.decodedAudioBytesEnd ?? 100,
      overrides.currentTimeEnd ?? 10,
    ),
  });

  it("hands a judgeable window back for the audio/FPS judgement", () => {
    const measurement = measurementOf();
    expect(classifyMeasurement(measurement)).toEqual({
      kind: "judgeable",
      measurement,
    });
  });

  it("reports a run whose video never became capturable as unhealthy", () => {
    expect(classifyMeasurement(null)).toEqual({
      kind: "anomaly",
      phenomenon: "チェック中にビデオ要素が消失しました",
    });
  });

  it("reports advertisement-exhausted runs as unhealthy", () => {
    expect(
      classifyMeasurement(measurementOf({ sawAdvertisement: true })),
    ).toEqual({
      kind: "anomaly",
      phenomenon: "広告の再生中に測定されました",
    });
  });

  it("reports unusable-window runs as unhealthy", () => {
    expect(classifyMeasurement(measurementOf({ samples: [] }))).toEqual({
      kind: "anomaly",
      phenomenon: "映像全体のフレームを取得できませんでした",
    });
    expect(classifyMeasurement(measurementOf({ tainted: true }))).toEqual({
      kind: "anomaly",
      phenomenon: "映像全体のフレームを取得できませんでした",
    });
    expect(
      classifyMeasurement(
        measurementOf({
          decodedAudioBytesStart: 14129,
          decodedAudioBytesEnd: 7690,
        }),
      ),
    ).toEqual({
      kind: "anomaly",
      phenomenon: "測定中にプレイヤーのメディア要素が置き換わりました",
    });
    expect(
      classifyMeasurement(
        measurementOf({ currentTimeStart: 120, currentTimeEnd: 120.05 }),
      ),
    ).toEqual({
      kind: "anomaly",
      phenomenon: "プレイヤーの再生位置が進みませんでした",
    });
  });
});

describe("measurementFailurePhenomenon", () => {
  const probe = (decodedAudioBytes: number, currentTime = 0): VideoState => ({
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime,
    decodedAudioBytes,
  });
  const twoSamples: MotionSample[] = [
    { elapsedMs: 0, wholeChanged: true, gameChanged: true },
    { elapsedMs: 16, wholeChanged: true, gameChanged: true },
  ];
  const measurementWith = (
    samples: MotionSample[],
    decodedAudioBytesStart: number,
    decodedAudioBytesEnd: number,
    sawAdvertisement = false,
    currentTimeStart = 0,
    currentTimeEnd = 10,
  ): PlaybackMeasurement => ({
    startProbe: probe(decodedAudioBytesStart, currentTimeStart),
    motion: {
      tainted: false,
      elapsedMs: 10_000,
      samples,
      sawAdvertisement,
    },
    endProbe: probe(decodedAudioBytesEnd, currentTimeEnd),
  });

  it("reports the video element disappearing", () => {
    expect(measurementFailurePhenomenon("video-disappeared", null)).toBe(
      "チェック中にビデオ要素が消失しました",
    );
  });

  it("reports a window measured during an advertisement", () => {
    const measurement = measurementWith(twoSamples, 0, 100, true);
    expect(measurementFailurePhenomenon("advertisement", measurement)).toBe(
      "広告の再生中に測定されました",
    );
  });

  it("reports unavailable frames for a window without frames", () => {
    const measurement = measurementWith([], 0, 100);
    expect(measurementFailurePhenomenon("unusable", measurement)).toBe(
      "映像全体のフレームを取得できませんでした",
    );
  });

  it("reports the rebuilt media element when the audio counter reset", () => {
    const measurement = measurementWith(twoSamples, 14129, 7690);
    expect(measurementFailurePhenomenon("unusable", measurement)).toBe(
      "測定中にプレイヤーのメディア要素が置き換わりました",
    );
  });

  it("reports a stalled media clock", () => {
    // The player kept painting one frame while its clock never moved, so the
    // window says nothing about the broadcast itself.
    const measurement = measurementWith(twoSamples, 0, 100, false, 120, 120.05);
    expect(measurementFailurePhenomenon("unusable", measurement)).toBe(
      "プレイヤーの再生位置が進みませんでした",
    );
  });
});

describe("normalized stream (issue resolution)", () => {
  const probe = (decodedAudioBytes: number, currentTime = 0): VideoState => ({
    found: true,
    videoWidth: 640,
    readyState: 2,
    paused: false,
    currentTime,
    decodedAudioBytes,
  });

  /** 30 fpsで動く画面のサンプル（10秒間、300フレーム） */
  const healthySamples: MotionSample[] = Array.from(
    { length: 300 },
    (_, i) => ({
      elapsedMs: i * 33,
      wholeChanged: true,
      gameChanged: true,
    }),
  );

  const healthyMeasurement: PlaybackMeasurement = {
    startProbe: probe(0, 0),
    motion: {
      tainted: false,
      elapsedMs: 10_000,
      samples: healthySamples,
      sawAdvertisement: false,
    },
    endProbe: probe(50_000, 10),
  };

  it("classifies a healthy stream as judgeable", () => {
    expect(classifyMeasurement(healthyMeasurement)).toEqual({
      kind: "judgeable",
      measurement: healthyMeasurement,
    });
  });

  it("reports audio playing when decoded bytes increase", () => {
    const { startProbe, endProbe } = healthyMeasurement;
    expect(
      isAudioPlaying(startProbe.decodedAudioBytes, endProbe.decodedAudioBytes),
    ).toBe(true);
  });

  it("reports video FPS above threshold for a moving picture", () => {
    const videoFps = summarizeFps(
      healthyMeasurement.motion.samples,
      (s) => s.wholeChanged,
      1_000,
      10_000,
    );
    expect(isFpsAboveThreshold(videoFps.minFps, VIDEO_MIN_FPS)).toBe(true);
  });

  it("reports game FPS above threshold for a moving game screen", () => {
    const gameFps = summarizeFps(
      healthyMeasurement.motion.samples,
      (s) => s.gameChanged,
      1_000,
      10_000,
    );
    expect(isFpsAboveThreshold(gameFps.minFps, GAME_MIN_FPS)).toBe(true);
  });

  it("reports overall ok when all three checks pass", () => {
    const { startProbe, motion, endProbe } = healthyMeasurement;
    const audioPlaying = isAudioPlaying(
      startProbe.decodedAudioBytes,
      endProbe.decodedAudioBytes,
    );
    const videoFps = summarizeFps(
      motion.samples,
      (s) => s.wholeChanged,
      1_000,
      10_000,
    );
    const gameFps = summarizeFps(
      motion.samples,
      (s) => s.gameChanged,
      1_000,
      10_000,
    );
    const videoPlaying = isFpsAboveThreshold(videoFps.minFps, VIDEO_MIN_FPS);
    const gameScreenPlaying = isFpsAboveThreshold(gameFps.minFps, GAME_MIN_FPS);
    expect(isOverallOk(audioPlaying, videoPlaying, gameScreenPlaying)).toBe(
      true,
    );
  });
});
