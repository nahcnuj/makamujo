import { afterEach, describe, expect, it, jest } from "bun:test";
import { readFileSync } from "node:fs";
import type { HealthAlert } from "../lib/application/healthNotification";
import {
  type CompositeFreezeRecovery,
  type CompositeFreezeState,
  createCompositeFreezeState,
} from "../lib/domain/broadcasting/CompositeFreezePolicy";
import {
  type BroadcastFreezeWatchdogOptions,
  DEGRADED_CYCLES_REQUIRED,
  measureWithTimeout,
  RECOVERY_SERVICES,
  resolveBroadcastFreezeWatchdogEnv,
  restartServices,
  startBroadcastFreezeWatchdog,
} from "./broadcastFreezeWatchdog";
import type { PictureMotion } from "./watchPageBrowser";

const moving: PictureMotion = {
  comparedFrames: 60,
  changedFrames: 100,
  windowMs: 3_000,
  tainted: false,
  sawAdvertisement: false,
  clockAdvancedSeconds: 3,
};

const still: PictureMotion = {
  comparedFrames: 60,
  changedFrames: 1,
  windowMs: 3_000,
  tainted: false,
  sawAdvertisement: false,
  clockAdvancedSeconds: 3,
};

/** 非黒だが 5 fps しか動かない劣化映像（#1863 の崩れかけの状態）。 */
const degraded: PictureMotion = {
  comparedFrames: 60,
  changedFrames: 15,
  windowMs: 3_000,
  tainted: false,
  sawAdvertisement: false,
  clockAdvancedSeconds: 3,
  sampledFrames: 60,
  blackFrames: 0,
};

/**
 * 番組終了の一枚絵: 合成出力も media clock も止まっている。放映外とみなされ、
 * 静止として数えない（`isOnAirFromClock` が false）。
 */
const offAirStill: PictureMotion = {
  ...moving,
  clockAdvancedSeconds: 0,
};

const silentLog = { log: () => {}, warn: () => {}, error: () => {} };

/** 短い周期で 1 tick ごとに指定された measurement を返す差し替え。 */
const createWatcherOptions = (
  measurements: (PictureMotion | undefined)[],
  overrides: Partial<BroadcastFreezeWatchdogOptions> = {},
): BroadcastFreezeWatchdogOptions & {
  recoveries: CompositeFreezeRecovery[];
} => {
  const recoveries: CompositeFreezeRecovery[] = [];
  return {
    recoveries,
    measurePictureMotion: async () => measurements.shift(),
    recover: async (recovery) => {
      recoveries.push(recovery);
    },
    log: silentLog,
    // 最初の tick は即座に回る。テストは直後の tick を 1 回待つ。
    ...overrides,
  };
};

const waitTick = async () => {
  await Bun.sleep(10);
};

describe("resolveBroadcastFreezeWatchdogEnv", () => {
  it("keeps the documented defaults", () => {
    const resolved = resolveBroadcastFreezeWatchdogEnv({});
    // The 3s measurement window is far shorter than the check cycle. A full
    // minute between checks let a black picture reach viewers for up to a
    // minute before the watchdog even looked (2026-12-14 朝).
    expect(resolved.intervalMs).toBe(20_000);
    expect(resolved.measurementTimeoutMs).toBe(180_000);
    // One zero-fps window already proves the composite stalled; waiting for
    // more cycles only delayed the recovery (issue #989).
    expect(resolved.config.cyclesRequired).toBe(1);
    // Long enough for the deeper rungs to settle, short enough to climb the
    // ladder in about a minute instead of three.
    expect(resolved.config.recoveryCooldownMs).toBe(30_000);
    expect(resolved.unrecoveredAlertMs).toBe(120_000);
    expect(resolved.prolongedAnomalyAlertMs).toBe(300_000);
    expect(resolved.anomalyAlertRepeatMs).toBe(300_000);
  });

  it("honors the environment overrides", () => {
    const resolved = resolveBroadcastFreezeWatchdogEnv({
      BROADCAST_FREEZE_CHECK_INTERVAL_MS: "10000",
      BROADCAST_FREEZE_MEASUREMENT_TIMEOUT_MS: "5000",
      BROADCAST_FREEZE_CYCLES: "5",
      BROADCAST_FREEZE_RECOVERY_COOLDOWN_MS: "30000",
      BROADCAST_FREEZE_UNRECOVERED_ALERT_MS: "90000",
      BROADCAST_FREEZE_PROLONGED_ALERT_MS: "60000",
      BROADCAST_FREEZE_ALERT_REPEAT_MS: "120000",
    });
    expect(resolved.intervalMs).toBe(10_000);
    expect(resolved.measurementTimeoutMs).toBe(5_000);
    expect(resolved.config.cyclesRequired).toBe(5);
    expect(resolved.config.recoveryCooldownMs).toBe(30_000);
    expect(resolved.unrecoveredAlertMs).toBe(90_000);
    expect(resolved.prolongedAnomalyAlertMs).toBe(60_000);
    expect(resolved.anomalyAlertRepeatMs).toBe(120_000);
  });

  it("allows the measurement more time than one advertisement wait", () => {
    // 広告待ち (90s) + 計測可能な <video> 待ち (30s) + 窓 (3s) より短いと、
    // 正常な測定まで打ち切って streak が永久に伸びない。
    expect(resolveBroadcastFreezeWatchdogEnv({}).measurementTimeoutMs).toBe(
      180_000,
    );
  });
});

describe("startBroadcastFreezeWatchdog", () => {
  it("recovers the moment a single window measures a genuinely broken still", async () => {
    // The measurement window (3s) is far shorter than the check cycle, and the
    // program keeps moving unless the composite stalled, so one still window
    // is a stall — not a transient that needs several cycles to confirm.
    // NOTE: a rendered non-black still (menu/title hold) is ambiguous and must
    // NOT trigger recovery (see the ambiguous-still test below). This case uses
    // a black still, which is an unambiguous failure.
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions([moving, blackStill], {
      intervalMs: 5,
      config: { cyclesRequired: 1, recoveryCooldownMs: 60_000 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual(["obs"]);
  });

  it("does not recover a rendered non-black still picture (ambiguous: menu/title hold)", async () => {
    // 2026-12-16: the delivered picture sat on the menu for minutes (a legit
    // static screen) while the watch-page motion looked identical to a real
    // non-black freeze. Recovering on this restarts obs/xorg/browser/the
    // broadcast server and loops the stream through black/menu with no game
    // progress. A rendered, non-black, frame-producing still is ambiguous, so
    // the watchdog must only log it and MUST NOT recover.
    const menuStill: PictureMotion = {
      comparedFrames: 60,
      changedFrames: 0,
      windowMs: 3_000,
      tainted: false,
      sawAdvertisement: false,
      clockAdvancedSeconds: 3,
      sampledFrames: 60,
      blackFrames: 0,
    };
    const options = createWatcherOptions([menuStill, menuStill, menuStill], {
      intervalMs: 5,
      config: { cyclesRequired: 1, recoveryCooldownMs: 0 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual([]);
  });

  it("does not restart the stack for a slowly animating non-black picture under load", async () => {
    // 2026-12-30 (#1863) wanted early recovery before collapse to black, but on
    // the GPU-less VPS degraded frames are usually CPU starvation. Restarting
    // OBS/xorg/browser/screen adds load and caused restart storms (2027-01-01:
    // 96 restarts, 161 reloads; 2027-01-02 still degraded). Log only; a real
    // collapse (black / 0fps / unresponsive) is still recovered by the tests
    // below.
    const warnings: string[] = [];
    const options = createWatcherOptions(
      [
        ...Array<PictureMotion>(DEGRADED_CYCLES_REQUIRED).fill(degraded),
        moving,
        ...Array<PictureMotion>(DEGRADED_CYCLES_REQUIRED).fill(degraded),
      ],
      {
        intervalMs: 5,
        config: { cyclesRequired: 1, recoveryCooldownMs: 0 },
        log: { ...silentLog, warn: (...args) => warnings.push(args.join(" ")) },
      },
    );
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let i = 0; i < DEGRADED_CYCLES_REQUIRED * 2 + 1; i++) {
      await waitTick();
    }
    watchdog.stop();

    expect(options.recoveries).toEqual([]);
    expect(
      warnings.some(
        (m) => m.includes("degraded") && m.includes("skipping recovery"),
      ),
    ).toBe(true);
  });

  it("does not advance the recovery ladder during a long degraded streak", async () => {
    // Skipping degraded recoveries must also leave the persisted ladder where
    // it was: when the picture finally collapses to black, recovery still
    // starts at the gentlest rung (`obs`) instead of jumping straight to
    // xorg/browser/screen restarts after minutes of skipped recoveries.
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions(
      [
        ...Array<PictureMotion>(DEGRADED_CYCLES_REQUIRED * 3).fill(degraded),
        blackStill,
        blackStill,
      ],
      {
        intervalMs: 5,
        config: { cyclesRequired: 1, recoveryCooldownMs: 60_000 },
      },
    );
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let i = 0; i < DEGRADED_CYCLES_REQUIRED * 3 + 2; i++) {
      await waitTick();
    }
    watchdog.stop();

    expect(options.recoveries).toEqual(["obs"]);
  });

  it("does not recover on a brief degraded spell under load that recovers on its own", async () => {
    // 2027-01-01: 高負荷で 10〜16 fps に落ちる窓が続いても、回復ラングが
    // フルスタックを再起動するとさらに負荷が上がるループになる。しきい値
    // 未満の連続なら再起動しない。
    const options = createWatcherOptions(
      [
        ...Array<PictureMotion>(DEGRADED_CYCLES_REQUIRED - 1).fill(degraded),
        moving,
        moving,
      ],
      { intervalMs: 5, config: { cyclesRequired: 1, recoveryCooldownMs: 0 } },
    );
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let i = 0; i < DEGRADED_CYCLES_REQUIRED + 1; i++) {
      await waitTick();
    }
    watchdog.stop();

    expect(options.recoveries).toEqual([]);
  });

  it("recovers on the first genuinely broken still cycle with the default config", async () => {
    // Guards the default itself: leaving `cyclesRequired` at its old 3 held the
    // recovery back for minutes while the scheduled health check kept raising
    // the issue (issue #989). Uses a black still (unambiguous failure); a
    // rendered non-black still is ambiguous and must not trigger recovery.
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions([blackStill, moving, moving], {
      intervalMs: 5,
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual(["obs"]);
  });

  it("recovers an almost black picture whose media clock stopped", async () => {
    // 2026-12-14 朝: 配信が黒いまま hls.js の再生も止まり、media clock は
    // 進まない。黒画面のノイズでわずかな「動き」が出ても、放映外の一枚絵と
    // 区別して回復対象にする。
    const black: PictureMotion = {
      ...still,
      changedFrames: 2,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions([black], {
      intervalMs: 5,
      config: { cyclesRequired: 1, recoveryCooldownMs: 60_000 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual(["obs"]);
  });

  it("recovers a video-only black picture while the media clock advances", async () => {
    // 2026-12-14 夜: 音声と media clock は進むのに映像トラックが 1 枚も
    // 描画されない。#1770 の黒判定は sampledFrames >= 2 を要求するため窓は
    // 判定不能になり、回復が走らず黒画面が 13 分以上続いた。
    const audioOnlyBlack: PictureMotion = {
      comparedFrames: 0,
      changedFrames: 0,
      windowMs: 3_000,
      tainted: false,
      sawAdvertisement: false,
      clockAdvancedSeconds: 3,
      sampledFrames: 0,
      blackFrames: 0,
    };
    const options = createWatcherOptions([audioOnlyBlack], {
      intervalMs: 5,
      config: { cyclesRequired: 1, recoveryCooldownMs: 60_000 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual(["obs"]);
  });

  it("reports when the deepest rung has not restored the picture", async () => {
    // The picture has already survived the first rung; the next still window
    // takes the deepest rung but the anchor shows it has been stalled for a
    // while. That is the state operators need to find in the journal: the
    // watchdog is not quietly retrying a lost cause. Uses a black still
    // (unambiguous failure) so the ladder actually climbs.
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const errors: string[] = [];
    const options = createWatcherOptions([blackStill, blackStill, blackStill], {
      intervalMs: 5,
      unrecoveredAlertMs: 25,
      config: { cyclesRequired: 1, recoveryCooldownMs: 0 },
      stateStore: {
        load: () => ({
          stillCycles: 0,
          recoveryIndex: 1,
          lastRecoveryAtMs: undefined,
          stalledSinceMs: Date.now() - 1_000,
        }),
        save: () => {},
      },
      log: { ...silentLog, error: (...args) => errors.push(args.join(" ")) },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 4; tick++) {
      await waitTick();
    }
    watchdog.stop();

    expect(options.recoveries).toContain("browserAndBroadcastStack");
    expect(
      errors.some((line) => line.includes("has stayed black / still")),
    ).toBe(true);
  });

  it("does not report an unrecovered freeze once the picture moves", async () => {
    const errors: string[] = [];
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions([moving, blackStill], {
      intervalMs: 5,
      unrecoveredAlertMs: 25,
      stateStore: {
        load: () => ({
          stillCycles: 0,
          recoveryIndex: 1,
          lastRecoveryAtMs: undefined,
          stalledSinceMs: Date.now() - 1_000,
        }),
        save: () => {},
      },
      log: { ...silentLog, error: (...args) => errors.push(args.join(" ")) },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 4; tick++) {
      await waitTick();
    }
    watchdog.stop();

    // The moving window resets the stall anchor, so the following still is
    // new and has not been failing for the alert threshold yet.
    expect(
      errors.some((line) => line.includes("has stayed black / still")),
    ).toBe(false);
  });

  it("counts consecutive recovery command failures in the log", async () => {
    const errors: string[] = [];
    const recoveries: CompositeFreezeRecovery[] = [];
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions([blackStill, blackStill, blackStill], {
      intervalMs: 5,
      config: { cyclesRequired: 1, recoveryCooldownMs: 0 },
      recover: async (recovery) => {
        recoveries.push(recovery);
        if (recoveries.length <= 2) {
          throw new Error("systemctl restart failed");
        }
      },
      log: { ...silentLog, error: (...args) => errors.push(args.join(" ")) },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 4; tick++) {
      await waitTick();
    }
    watchdog.stop();

    expect(errors.some((line) => line.includes("1 consecutive failure"))).toBe(
      true,
    );
    expect(errors.some((line) => line.includes("2 consecutive failure"))).toBe(
      true,
    );
  });

  it("never recovers while the picture keeps moving", async () => {
    const options = createWatcherOptions([moving, moving, moving], {
      intervalMs: 5,
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    expect(options.recoveries).toEqual([]);
  });

  it("does not count unmeasurable cycles as still", async () => {
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions(
      [blackStill, undefined, blackStill, blackStill],
      {
        intervalMs: 5,
        config: { cyclesRequired: 3, recoveryCooldownMs: 60_000 },
      },
    );
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    await waitTick();
    await waitTick();
    watchdog.stop();

    // 静止 x2（周期をまたいで連続しない）+ unknown: まだ必要回数に届かない。
    expect(options.recoveries).toEqual([]);
  });

  it("keeps climbing the ladder when a cycle could not be measured", async () => {
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const options = createWatcherOptions(
      [blackStill, undefined, blackStill, blackStill, blackStill],
      {
        intervalMs: 5,
        // 前プロセスが `obs` を打ち終えた直後の状態。cron の再起動で観測が
        // 1 周期飛んでも、ラングは `obs` に戻らない。
        stateStore: {
          load: () => ({
            stillCycles: 0,
            recoveryIndex: 1,
            lastRecoveryAtMs: Date.now() - 60_000,
            stalledSinceMs: undefined,
          }),
          save: () => {},
        },
        config: { cyclesRequired: 3, recoveryCooldownMs: 0 },
      },
    );
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 6; tick++) {
      await waitTick();
    }
    watchdog.stop();

    expect(options.recoveries).toEqual(["xorgAndObs"]);
  });

  it("persists the policy state after every cycle", async () => {
    const saved: CompositeFreezeState[] = [];
    const options = createWatcherOptions([still, still], {
      intervalMs: 5,
      config: { cyclesRequired: 3, recoveryCooldownMs: 60_000 },
      stateStore: {
        load: () => createCompositeFreezeState(),
        save: (state) => saved.push(structuredClone(state)),
      },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    await waitTick();
    watchdog.stop();

    // 静止が 2 周期分。以降の周期は測定が尽きて unknown になるが、ここでは
    // 保存されることだけを見ている。
    expect(saved.slice(0, 2)).toEqual([
      {
        stillCycles: 1,
        recoveryIndex: 0,
        lastRecoveryAtMs: undefined,
        stalledSinceMs: expect.any(Number),
        recoveriesRun: 0,
      },
      {
        stillCycles: 2,
        recoveryIndex: 0,
        lastRecoveryAtMs: undefined,
        stalledSinceMs: expect.any(Number),
        recoveriesRun: 0,
      },
    ]);
  });

  it("breaks the still streak at an off-air cycle without erasing the ladder", async () => {
    // 3 周期目だけ放映外（media clock が進まない一枚絵）。放映中かは測定した
    // `PictureMotion` の clock から導くので、台本は measurement で組む。
    const measurements = [still, still, offAirStill, still, still, still];
    const saved: CompositeFreezeState[] = [];
    const options = createWatcherOptions(measurements, {
      intervalMs: 5,
      stateStore: {
        load: () => createCompositeFreezeState(),
        save: (state) => saved.push(structuredClone(state)),
      },
      config: { cyclesRequired: 3, recoveryCooldownMs: 60_000 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 6; tick++) {
      await waitTick();
    }
    watchdog.stop();

    // 放映外の周期は streak を断つ（番組終了後の一枚絵を静止として数えない）
    // が、ラングは消さない。静止は放映外のあとから数え直し、`obs` を 1 度だけ
    // 打って、クールダウンで次のラングは待つ。
    expect(options.recoveries).toEqual(["obs"]);
    expect(saved).toContainEqual({
      stillCycles: 0,
      recoveryIndex: 0,
      lastRecoveryAtMs: undefined,
      stalledSinceMs: undefined,
      recoveriesRun: 0,
    });
  });

  it("keeps the resumed ladder across the off-air startup tick", async () => {
    // サーバーは cron に 11 分ごとに殺され start される。起動直後の最初の tick
    // は配信ページの開設が間に合わず測定できない（clock も読めない）ため
    // `unknown` になる。ここで永続化された状態を消すと、ラングが毎回 `obs` に
    // 戻って deep な回復が一度も打てない（issue #927）。
    const measurements: (PictureMotion | undefined)[] = [
      undefined,
      still,
      still,
      still,
      still,
    ];
    const options = createWatcherOptions(measurements, {
      intervalMs: 5,
      // 前プロセスが `obs` を打ち終えた直後の状態を引き継いで起動した想定。
      stateStore: {
        load: () => ({
          stillCycles: 0,
          recoveryIndex: 1,
          lastRecoveryAtMs: undefined,
          stalledSinceMs: undefined,
        }),
        save: () => {},
      },
      config: { cyclesRequired: 3, recoveryCooldownMs: 60_000 },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 6; tick++) {
      await waitTick();
    }
    watchdog.stop();

    // 起動直後の測定不能 tick を挟んでも、次に打たれるのは 2 番目のラング。
    expect(options.recoveries).toEqual(["xorgAndObs"]);
  });

  it("stops measuring after stop()", async () => {
    const measurements: (PictureMotion | undefined)[] = [];
    const options = createWatcherOptions([], {
      measurePictureMotion: async () => {
        measurements.push(moving);
        return moving;
      },
      intervalMs: 5,
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await waitTick();
    const measuredAtStop = measurements.length;
    watchdog.stop();
    await Bun.sleep(30);

    expect(measurements.length).toBe(measuredAtStop);
  });

  it("logs a measurement that throws and keeps the watchdog alive", async () => {
    // tick の外へ例外を漏らすと Bun の unhandled rejection になり、以降の周期が
    // 静かに止まる。回復の機会が失われるので、失敗を記録して次の周期を続ける
    // （issue #931）。
    const errors: string[] = [];
    let calls = 0;
    const options = createWatcherOptions([], {
      measurePictureMotion: async () => {
        calls += 1;
        if (calls === 1) {
          throw new Error("measurement exploded");
        }
        return moving;
      },
      intervalMs: 5,
      log: { ...silentLog, error: (...args) => errors.push(args.join(" ")) },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 4; tick++) {
      await waitTick();
    }
    watchdog.stop();

    expect(errors.some((line) => line.includes("measurement exploded"))).toBe(
      true,
    );
    // 最初の失敗で止まらず、以降の周期も測定している。
    expect(calls).toBeGreaterThan(1);
  });

  it("maps each recovery rung to the systemd units it restarts", () => {
    // :10 の実体は ansible が導入する makamujo-xvfb.service。ここを
    // リポジトリ同梱の xorg10.service にすると本番に unit が無く、
    // systemctl restart が失敗してラングが進まない。
    expect(RECOVERY_SERVICES.obs).toEqual(["makamujo-obs.service"]);
    expect(RECOVERY_SERVICES.xorgAndObs).toEqual([
      "makamujo-xvfb.service",
      "makamujo-obs.service",
    ]);
    // 最深ラングは ansible が束ねるアプリ三連（screen / browser / obs）+
    // xvfb。配信サーバ makamujo-screen.service を落とさないと、そこで起因する
    // 合成出力の静止が回復しない。watchdog 自身がこの unit のプロセスの中で
    // 動くので、再起動すると残りの unit に届かなくなる。リストの最後に置く
    // ことで、他の unit の再起動が済んでから自プロセスが落ちる。
    // 表示 (xvfb) はブラウザ / OBS / 配信サーバより先に戻す: 後から Xorg を
    // 落とすと、再起動したブラウザが表示を失ったまま残って静止が続く。
    expect(RECOVERY_SERVICES.browserAndBroadcastStack).toEqual([
      "makamujo-xvfb.service",
      "makamujo-browser.service",
      "makamujo-obs.service",
      // リストの最後: 再起動すると watchdog 自身のプロセスが落ちる。
      "makamujo-screen.service",
    ]);
  });

  it("times out a measurement that never resolves and keeps recovering", async () => {
    // レンダラが固まると page.evaluate はいつまでも帰らない。上限が無いと
    // tick が `ticking` のまま残り、以降の周期がすべて素通りして回復が永久に
    // 走らない（外からの健康チェックだけが停止を検知し続ける）。
    const warnings: string[] = [];
    let calls = 0;
    const options = createWatcherOptions([], {
      measurePictureMotion: () => {
        calls += 1;
        if (calls === 1) {
          return new Promise<PictureMotion | undefined>(() => {});
        }
        return Promise.resolve(still);
      },
      measurementTimeoutMs: 25,
      intervalMs: 5,
      config: { cyclesRequired: 3, recoveryCooldownMs: 60_000 },
      log: { ...silentLog, warn: (...args) => warnings.push(args.join(" ")) },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    await Bun.sleep(120);
    watchdog.stop();

    expect(calls).toBeGreaterThan(1);
    expect(warnings.some((line) => line.includes("did not finish"))).toBe(true);
    expect(options.recoveries).toEqual(["obs"]);
  });

  it("does not bind the watchdog's own host unit to a unit a rung restarts first", () => {
    // systemd の Requires= は明示的な restart も伝播する（systemd.unit(5)）。
    // screen が makamujo-xvfb.service を Requires= していると、xorgAndObs
    // ラング（xvfb → obs）の xvfb 再起動の時点で screen も再起動され、その中
    // で動く watchdog が落ちて、そのあとに並ぶ makamujo-obs.service の再起動が
    // まったく実行されない。X の再起動の後に settle をはさんで OBS を作り直す
    // 一手しか、XSHM 側で固まった合成出力を回復する手段はないので、ここが欠け
    // ると回復ラングを上がっても停止は直らない（2026-10-21 06:25 の停止: 音声
    // は流れ続け、映像全体とゲーム画面部分が 0 fps のまま外部検知に繰り返し
    // 捉えられた）。深いラングの中で自プロセスを落とす unit は screen（リスト
    // の最後）だけにするため、ここは Wants= にして伝播を断つ。
    const unit = readFileSync("etc/systemd/makamujo-screen.service", "utf8");
    const unitSection = unit.slice(0, unit.indexOf("[Service]"));

    // Requires= で xvfb を束縛しない: 伝播で screen が落ちるから。
    expect(unitSection).not.toMatch(
      /^(?!#).*Requires=.*makamujo-xvfb\.service/m,
    );
    // ただし起動時には引き続き :10 を束ねて、その順に開く。
    expect(unitSection).toMatch(/^Wants=makamujo-xvfb\.service$/m);
    expect(unitSection).toMatch(/^After=.*makamujo-xvfb\.service/m);
  });
});

describe("prolonged anomaly notification", () => {
  const menuStill: PictureMotion = {
    comparedFrames: 60,
    changedFrames: 0,
    windowMs: 3_000,
    tainted: false,
    sawAdvertisement: false,
    clockAdvancedSeconds: 3,
    sampledFrames: 60,
    blackFrames: 0,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("reports a menu static only after it has lasted long enough, without recovering", async () => {
    // 2026-12-16: an ambiguous still was silently logged and nobody was told,
    // so the stream sat on the menu for hours. Recovery is still withheld (it
    // loops through black / menu), but a human must be paged.
    let nowMs = 1_000;
    jest.spyOn(Date, "now").mockImplementation(() => nowMs);
    const alerts: HealthAlert[] = [];
    const options = createWatcherOptions([], {
      intervalMs: 5,
      measurePictureMotion: async () => menuStill,
      prolongedAnomalyAlertMs: 300_000,
      anomalyAlertRepeatMs: 300_000,
      notify: async (alert) => {
        alerts.push(alert);
      },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);

    await waitTick();
    expect(alerts).toHaveLength(0);

    nowMs = 301_000;
    await waitTick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.kind).toBe("prolonged-static");
    expect(alerts[0]?.summary).toContain("300s");

    // One uninterrupted run is reported at most once per repeat window.
    await waitTick();
    expect(alerts).toHaveLength(1);
    expect(options.recoveries).toEqual([]);
    watchdog.stop();
  });

  it("starts a fresh window after the picture moves again", async () => {
    let nowMs = 1_000;
    jest.spyOn(Date, "now").mockImplementation(() => nowMs);
    let measurement: PictureMotion = menuStill;
    const alerts: HealthAlert[] = [];
    const options = createWatcherOptions([], {
      intervalMs: 5,
      measurePictureMotion: async () => measurement,
      prolongedAnomalyAlertMs: 300_000,
      anomalyAlertRepeatMs: 300_000,
      notify: async (alert) => {
        alerts.push(alert);
      },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);

    // Establish the anchor at the original time before jumping forward.
    await waitTick();
    expect(alerts).toHaveLength(0);

    nowMs = 301_000;
    await waitTick();
    expect(alerts).toHaveLength(1);

    measurement = moving;
    await waitTick();

    measurement = menuStill;
    nowMs = 400_000;
    await waitTick();
    expect(alerts).toHaveLength(1);
    nowMs = 701_000;
    await waitTick();
    expect(alerts).toHaveLength(2);
    watchdog.stop();
  });

  it("alerts immediately when a persisted anomaly anchor is already old", async () => {
    const nowMs = 601_000;
    jest.spyOn(Date, "now").mockImplementation(() => nowMs);
    const alerts: HealthAlert[] = [];
    const options = createWatcherOptions([], {
      intervalMs: 5,
      measurePictureMotion: async () => menuStill,
      prolongedAnomalyAlertMs: 300_000,
      anomalyAlertRepeatMs: 300_000,
      anomalyAlertStateStore: {
        load: () => ({ sinceMs: 1_000, lastAlertAtMs: undefined }),
        save: () => {},
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);

    await waitTick();
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.summary).toContain("600s");
    watchdog.stop();
  });

  it("notifies humans when the deepest rung cannot restore the picture", async () => {
    const blackStill: PictureMotion = {
      ...still,
      changedFrames: 0,
      comparedFrames: 60,
      clockAdvancedSeconds: 0,
      sampledFrames: 60,
      blackFrames: 60,
    };
    const alerts: HealthAlert[] = [];
    const options = createWatcherOptions([blackStill, blackStill, blackStill], {
      intervalMs: 5,
      unrecoveredAlertMs: 25,
      config: { cyclesRequired: 1, recoveryCooldownMs: 0 },
      stateStore: {
        load: () => ({
          stillCycles: 0,
          recoveryIndex: 1,
          lastRecoveryAtMs: undefined,
          stalledSinceMs: Date.now() - 1_000,
        }),
        save: () => {},
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
    });
    const watchdog = startBroadcastFreezeWatchdog(options);
    for (let tick = 0; tick < 4; tick++) {
      await waitTick();
    }
    watchdog.stop();

    expect(alerts.some((alert) => alert.kind === "unrecovered-freeze")).toBe(
      true,
    );
  });
});

describe("measureWithTimeout", () => {
  it("returns the measurement when it resolves in time", async () => {
    const result = await measureWithTimeout(async () => still, 1_000);
    expect(result).toEqual({ timedOut: false, motion: still });
  });

  it("passes through an unmeasurable (undefined) result", async () => {
    const result = await measureWithTimeout(async () => undefined, 1_000);
    expect(result).toEqual({ timedOut: false, motion: undefined });
  });

  it("reports a timeout when the measurement never resolves", async () => {
    const result = await measureWithTimeout(
      () => new Promise<PictureMotion | undefined>(() => {}),
      10,
    );
    expect(result).toEqual({ timedOut: true });
  });
});

describe("restartServices", () => {
  it("restarts every unit in order, settling between them", async () => {
    const restarted: string[] = [];
    const slept: number[] = [];

    await restartServices(
      ["a.service", "b.service", "c.service"],
      async (service) => {
        restarted.push(service);
      },
      3_000,
      async (ms) => {
        slept.push(ms);
      },
    );

    expect(restarted).toEqual(["a.service", "b.service", "c.service"]);
    // 最後の unit の後は待たない。
    expect(slept).toEqual([3_000, 3_000]);
  });

  it("keeps going past a failing unit and reports the failures together", async () => {
    const restarted: string[] = [];

    const failure = restartServices(
      ["missing.service", "makamujo-obs.service"],
      async (service) => {
        restarted.push(service);
        if (service === "missing.service") {
          throw new Error(`systemctl restart ${service} failed`);
        }
      },
      0,
      async () => {},
    );

    // 途中の失敗で残りの unit を諦めると、古い unit 名ひとつでラングが
    // 何もしなくなる。失敗しても次の unit は試す。
    await expect(failure).rejects.toThrow("missing.service");
    expect(restarted).toEqual(["missing.service", "makamujo-obs.service"]);
  });

  it("resolves when every unit restarts", async () => {
    await expect(
      restartServices(
        ["makamujo-obs.service"],
        async () => {},
        0,
        async () => {},
      ),
    ).resolves.toBeUndefined();
  });
});
