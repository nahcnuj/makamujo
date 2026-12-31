import { describe, expect, it } from "bun:test";
import { RECOVERY_SERVICES } from "./broadcastFreezeWatchdog";
import {
  ALLOWED_SERVICE_DOWN_UNITS,
  buildRemoteRestartCommand,
  buildServiceDownPrerequisitesCommand,
  createRemoteStreamRecovery,
  createServiceDownRecovery,
  DELIVERED_STREAM_RECOVERY_SERVICES,
  formatRemoteRecoveryDiagnosis,
  isPermanentSshFailure,
  SERVICE_DOWN_APP_UNITS,
  SERVICE_DOWN_INFRA_UNITS,
  shouldRecoverDeliveredStream,
} from "./streamRecovery";

describe("DELIVERED_STREAM_RECOVERY_SERVICES", () => {
  it("mirrors the deepest watchdog rung, including the app server", () => {
    expect(DELIVERED_STREAM_RECOVERY_SERVICES).toEqual(
      RECOVERY_SERVICES.browserAndBroadcastStack,
    );
    expect(DELIVERED_STREAM_RECOVERY_SERVICES).toContain(
      "makamujo-screen.service",
    );
    expect(
      DELIVERED_STREAM_RECOVERY_SERVICES[
        DELIVERED_STREAM_RECOVERY_SERVICES.length - 1
      ],
    ).toBe("makamujo-screen.service");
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

  it("recovers a degraded non-black picture when playback is unhealthy but advancing", () => {
    // 2026-12-17 23:36 JST incident (#1810): audio and clock advanced, but
    // both regions delivered only ~7-12 fps (below the 24 fps floor), so the
    // picture was unhealthy without being a total freeze.
    expect(
      shouldRecoverDeliveredStream({
        audioPlaying: true,
        videoPlaying: false,
        gameScreenPlaying: false,
        videoCurrentTimeStart: 20.733673,
        videoCurrentTimeEnd: 30.756497,
        videoMinFps: 7,
        gameMinFps: 7,
      }),
    ).toBe(true);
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
        videoMinFps: 30,
        gameMinFps: 30,
      }),
    ).toBe(false);
  });

  it("recovers when one measured region is unhealthy and the other is healthy", () => {
    expect(
      shouldRecoverDeliveredStream({
        ...frozenProgram,
        videoPlaying: false,
        gameScreenPlaying: true,
        videoMinFps: 7,
        gameMinFps: 30,
      }),
    ).toBe(true);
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
  it("restarts the display, browser, OBS and screen in order with a settle gap", async () => {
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
    expect(sleeps).toEqual([3_000, 3_000, 3_000]);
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

  it("stops after the first tailnet policy denial instead of retrying every unit", async () => {
    // Observed on 2026-12-27 04:36 JST (issue #1847): all four systemctl
    // restarts failed with the same tailnet policy rejection, producing eight
    // doomed SSH connections and an unclassified wall of raw stderr.
    const calls: string[] = [];
    const sleeps: number[] = [];
    const recover = createRemoteStreamRecovery({
      host: "streaming.example.ts.net",
      command: async (_command, args) => {
        calls.push(args.at(-1) ?? "");
        throw new Error(
          "Warning: Permanently added 'streaming.example.ts.net' (ED25519) to the list of known hosts.\n" +
            "tailscale: tailnet policy does not permit you to SSH to this node\n" +
            "Connection closed by 100.115.123.122 port 22",
        );
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await expect(recover()).rejects.toThrow("tailnet policy does not permit");
    expect(calls).toEqual([
      `systemctl restart ${DELIVERED_STREAM_RECOVERY_SERVICES[0]}`,
    ]);
    expect(sleeps).toEqual([]);
  });
});

describe("service-down recovery", () => {
  it("allows only the shared infrastructure and watched app units", () => {
    expect([...ALLOWED_SERVICE_DOWN_UNITS]).toEqual([
      ...SERVICE_DOWN_INFRA_UNITS,
      ...SERVICE_DOWN_APP_UNITS,
    ]);
  });

  it("clears failed state and starts prerequisites with the deploy key", () => {
    const { command, args } = buildServiceDownPrerequisitesCommand({
      host: "streaming.example.ts.net",
      user: "  root  ",
      keyPath: "/home/runner/.ssh/id_deploy",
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
      "systemctl reset-failed makamujo-xvfb.service makamujo-pipewire.service && systemctl start makamujo-xvfb.service makamujo-pipewire.service",
    ]);
  });

  it("ensures prerequisites before restarting inactive app units in boot order", async () => {
    const calls: string[] = [];
    const sleeps: number[] = [];
    const recover = createServiceDownRecovery({
      host: "streaming.example.ts.net",
      services: [
        "makamujo-obs.service",
        "makamujo-screen.service",
        "makamujo-pipewire.service",
      ],
      command: async (_command, args) => {
        calls.push(args.at(-1) ?? "");
        return { stdout: "", stderr: "" };
      },
      sleep: async (ms) => {
        sleeps.push(ms);
      },
    });

    await recover();

    expect(calls).toEqual([
      "systemctl reset-failed makamujo-xvfb.service makamujo-pipewire.service && systemctl start makamujo-xvfb.service makamujo-pipewire.service",
      "systemctl restart makamujo-screen.service",
      "systemctl restart makamujo-obs.service",
    ]);
    expect(sleeps).toEqual([3_000]);
  });

  it("still restarts app units when prerequisites hit a non-SSH error", async () => {
    const calls: string[] = [];
    const recover = createServiceDownRecovery({
      host: "streaming.example.ts.net",
      services: ["makamujo-screen.service"],
      command: async (_command, args) => {
        const remote = args.at(-1) ?? "";
        calls.push(remote);
        if (remote.startsWith("systemctl reset-failed")) {
          throw new Error("Failed to start makamujo-pipewire.service");
        }
        return { stdout: "", stderr: "" };
      },
      sleep: async () => {},
    });

    await expect(recover()).rejects.toThrow(
      "Failed to start makamujo-pipewire.service",
    );
    expect(calls).toEqual([
      "systemctl reset-failed makamujo-xvfb.service makamujo-pipewire.service && systemctl start makamujo-xvfb.service makamujo-pipewire.service",
      "systemctl restart makamujo-screen.service",
    ]);
  });

  it("aborts before app restarts on a permanent SSH denial", async () => {
    const calls: string[] = [];
    const recover = createServiceDownRecovery({
      host: "streaming.example.ts.net",
      services: ["makamujo-screen.service"],
      command: async (_command, args) => {
        calls.push(args.at(-1) ?? "");
        throw new Error("tailscale: tailnet policy does not permit you to SSH");
      },
      sleep: async () => {},
    });

    await expect(recover()).rejects.toThrow("tailnet policy does not permit");
    expect(calls).toEqual([
      "systemctl reset-failed makamujo-xvfb.service makamujo-pipewire.service && systemctl start makamujo-xvfb.service makamujo-pipewire.service",
    ]);
  });
});

describe("isPermanentSshFailure", () => {
  it("flags SSH access denials that repeat for every unit", () => {
    expect(
      isPermanentSshFailure(
        new Error("tailscale: tailnet policy does not permit you to SSH"),
      ),
    ).toBe(true);
    expect(isPermanentSshFailure("Permission denied (publickey)")).toBe(true);
    expect(isPermanentSshFailure("Host key verification failed.")).toBe(true);
    expect(isPermanentSshFailure("could not resolve hostname")).toBe(true);
  });

  it("does not flag transient or non-SSH failures", () => {
    expect(isPermanentSshFailure("Unit not found")).toBe(false);
    expect(isPermanentSshFailure("Connection timed out")).toBe(false);
    // Remote systemctl can print "Permission denied" without an SSH-layer
    // rejection; the next unit may still be restartable.
    expect(
      isPermanentSshFailure("Failed to restart obs.service: Permission denied"),
    ).toBe(false);
  });
});

describe("formatRemoteRecoveryDiagnosis", () => {
  it("classifies the tailnet policy denial with actionable guidance", () => {
    const diagnosis = formatRemoteRecoveryDiagnosis(
      new Error(
        "tailscale: tailnet policy does not permit you to SSH to this node",
      ),
    );
    expect(diagnosis).toContain("tailnet-policy");
    expect(diagnosis).toContain("tailnet SSH ACL/policy");
    expect(diagnosis).toContain("tag:ci");
  });

  it("includes the tailnet peer state when the workflow captured it", () => {
    const diagnosis = formatRemoteRecoveryDiagnosis(
      new Error(
        "tailscale: tailnet policy does not permit you to SSH to this node",
      ),
      { host: "vps.example.ts.net.", online: true, ssh: true },
    );
    expect(diagnosis).toContain("still advertises Tailscale SSH");
    expect(diagnosis).toContain(
      "Tailnet peer vps.example.ts.net.: online (Tailscale SSH on)",
    );
    expect(diagnosis).toContain("do not disable Tailscale SSH");
    expect(diagnosis).not.toContain("tailscale set --ssh=false");
  });

  it("returns undefined for non-SSH errors", () => {
    expect(formatRemoteRecoveryDiagnosis(new Error("Unit not found"))).toBe(
      undefined,
    );
    expect(
      formatRemoteRecoveryDiagnosis(
        new Error("Failed to restart obs.service: Permission denied"),
      ),
    ).toBe(undefined);
  });
});
