import { describe, expect, it } from "bun:test";
import { RECOVERY_SERVICES } from "./broadcastFreezeWatchdog";
import {
  buildRemoteRestartCommand,
  createRemoteStreamRecovery,
  DELIVERED_STREAM_RECOVERY_SERVICES,
  shouldRecoverDeliveredStream,
} from "./streamRecovery";

describe("DELIVERED_STREAM_RECOVERY_SERVICES", () => {
  it("mirrors the deepest watchdog rung without restarting the app server", () => {
    expect(DELIVERED_STREAM_RECOVERY_SERVICES).toEqual(
      RECOVERY_SERVICES.browserAndBroadcastStack.filter(
        (service) => service !== "makamujo-screen.service",
      ),
    );
    expect(DELIVERED_STREAM_RECOVERY_SERVICES).not.toContain(
      "makamujo-screen.service",
    );
  });
});

/** The evidence shape of the 2026-12-17 stream-unhealthy incident. */
const frozenProgram = {
  audioPlaying: true,
  videoPlaying: false,
  gameScreenPlaying: false,
  videoCurrentTimeStart: 23.242251,
  videoCurrentTimeEnd: 33.313874,
  videoMinFps: 0,
  gameMinFps: 0,
};

describe("shouldRecoverDeliveredStream", () => {
  it("recovers a measured freeze while audio and the media clock advance", () => {
    expect(shouldRecoverDeliveredStream(frozenProgram)).toBe(true);
  });

  it("does not recover when the picture regions were not measured", () => {
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoMinFps: undefined,
        gameMinFps: undefined,
      }),
    ).toBe(false);
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoPlaying: undefined,
      }),
    ).toBe(false);
  });

  it("does not recover a silent or stalled player", () => {
    expect(
      shouldRecoverDeliveredStream({ ...frozenProgram, audioPlaying: false }),
    ).toBe(false);
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoCurrentTimeEnd: frozenProgram.videoCurrentTimeStart,
      }),
    ).toBe(false);
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoCurrentTimeEnd: undefined,
      }),
    ).toBe(false);
  });

  it("does not restart the host for a healthy moving picture", () => {
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoPlaying: true,
        gameScreenPlaying: true,
      }),
    ).toBe(false);
  });
});

describe("buildRemoteRestartCommand", () => {
  it("uses the trimmed user, key and host for a systemd restart", () => {
    const { command, args } = buildRemoteRestartCommand({
      host: "streaming.example.ts.net",
      user: "  root  ",
      keyPath: "/home/runner/.ssh/id_deploy",
      service: "makamujo-obs.service",
      sshTimeoutMs: 10_000,
    });
    expect(command).toBe("ssh");
    expect(args).toEqual([
      "-i",
      "/home/runner/.ssh/id_deploy",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "root@streaming.example.ts.net",
      "systemctl restart makamujo-obs.service",
    ]);
  });

  it("falls back to root and omits the key option when there is no key", () => {
    const { args } = buildRemoteRestartCommand({
      host: "streaming.example.ts.net",
      user: "   ",
      service: "makamujo-xvfb.service",
    });
    expect(args).not.toContain("-i");
    expect(args).toContain("root@streaming.example.ts.net");
    expect(args.at(-1)).toBe("systemctl restart makamujo-xvfb.service");
  });
});

describe("createRemoteStreamRecovery", () => {
  it("restarts the display, browser and OBS in order with a settle gap", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const recover = createRemoteStreamRecovery({
      host: "streaming.example.ts.net",
      command: async (_command, args) => {
        calls.push(args.at(-1) ?? "");
        return { stdout: "", stderr: "" };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await recover();

    expect(calls).toEqual(
      DELIVERED_STREAM_RECOVERY_SERVICES.map(
        (service) => `systemctl restart ${service}`,
      ),
    );
    expect(sleeps).toEqual([3_000, 3_000]);
  });

  it("keeps restarting after one unit fails and reports the failure", async () => {
    const calls: string[] = [];
    const recover = createRemoteStreamRecovery({
      host: "streaming.example.ts.net",
      command: async (_command, args) => {
        const service = args.at(-1) ?? "";
        calls.push(service);
        if (service.includes("makamujo-browser")) {
          throw new Error("Unit not found");
        }
        return { stdout: "", stderr: "" };
      },
      sleep: async () => {},
    });

    await expect(recover()).rejects.toThrow("Unit not found");
    expect(calls).toHaveLength(DELIVERED_STREAM_RECOVERY_SERVICES.length);
  });
});
