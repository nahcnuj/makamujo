import { describe, expect, it } from "bun:test";
import type { HealthAlert } from "../lib/application/healthNotification";
import {
  buildSshArgs,
  createSshProbe,
  DEFAULT_REMOTE_SERVICE_UNITS,
  type RemoteCommand,
  type RemoteProbeResult,
  runRemoteHealthCheck,
} from "./remoteHealthCheck";

const silentLog = { warn: () => {}, error: () => {} };

describe("createSshProbe", () => {
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const command: RemoteCommand = async (name, args) => {
    calls.push({ command: name, args });
    if (args.at(-1) === "true") return { stdout: "", stderr: "" };
    return { stdout: `${DEFAULT_REMOTE_SERVICE_UNITS[2] ?? ""}\n`, stderr: "" };
  };

  it("uses the deploy key and a bounded connect timeout", async () => {
    calls.length = 0;
    const probe = createSshProbe({
      host: "vps.example",
      user: "deploy",
      keyPath: "/home/runner/.ssh/id_deploy",
      command,
    });
    await probe();

    expect(calls).toHaveLength(2);
    expect(calls[0]?.command).toBe("ssh");
    expect(calls[0]?.args).toContain("-i");
    expect(calls[0]?.args).toContain("/home/runner/.ssh/id_deploy");
    expect(calls[0]?.args).toContain("ConnectTimeout=10");
    expect(calls[0]?.args).toContain("deploy@vps.example");
  });

  it("defaults to root when the configured user is blank", async () => {
    calls.length = 0;
    const probe = createSshProbe({
      host: "vps.example",
      user: "   ",
      keyPath: "/home/runner/.ssh/id_deploy",
      command,
    });
    await probe();

    expect(calls[0]?.args).toContain("root@vps.example");
  });

  it("reports an unreachable host when ssh fails", async () => {
    const probe = createSshProbe({
      host: "vps.example",
      command: async () => {
        throw new Error("ssh: connect timed out");
      },
    });
    expect(await probe()).toEqual({
      reachable: false,
      error: "ssh: connect timed out",
      failureKind: "tcp-timeout",
      inactiveServices: [],
    });
  });

  it("lists inactive units from the remote systemctl output", async () => {
    const probe = createSshProbe({ host: "vps.example", command });
    const result = await probe();
    expect(result.reachable).toBe(true);
    expect(result.inactiveServices).toEqual(["makamujo-obs.service"]);
  });

  it("treats an unreadable service state as an anomaly", async () => {
    const probe = createSshProbe({
      host: "vps.example",
      command: async (_name, args) => {
        if (args.at(-1) === "true") return { stdout: "", stderr: "" };
        throw new Error("systemctl not found");
      },
    });
    const result = await probe();
    expect(result.reachable).toBe(true);
    expect(result.error).toContain("systemctl not found");
    expect(result.inactiveServices).toEqual([...DEFAULT_REMOTE_SERVICE_UNITS]);
  });
});

describe("runRemoteHealthCheck", () => {
  const healthy: RemoteProbeResult = {
    reachable: true,
    inactiveServices: [],
  };

  it("stays quiet when the host and all units are healthy", async () => {
    const alerts: HealthAlert[] = [];
    const slept: number[] = [];
    const result = await runRemoteHealthCheck({
      probe: async () => healthy,
      notify: async (alert) => {
        alerts.push(alert);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: silentLog,
    });

    expect(result.ok).toBe(true);
    expect(alerts).toEqual([]);
    expect(slept).toEqual([]);
  });

  it("retries a transient miss before declaring an incident", async () => {
    const alerts: HealthAlert[] = [];
    const slept: number[] = [];
    const results: RemoteProbeResult[] = [
      { reachable: false, error: "timeout", inactiveServices: [] },
      healthy,
    ];
    const result = await runRemoteHealthCheck({
      probe: async () => results.shift() ?? healthy,
      notify: async (alert) => {
        alerts.push(alert);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: silentLog,
    });

    expect(result.ok).toBe(true);
    expect(slept).toEqual([5_000]);
    expect(alerts).toEqual([]);
  });

  it("notifies once when SSH stays unreachable", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      host: "vps.example",
      attempts: 2,
      retryDelayMs: 1,
      sleep: async () => {},
      probe: async () => ({
        reachable: false,
        error: "connect timed out",
        inactiveServices: [],
      }),
      notify: async (alert) => {
        alerts.push(alert);
      },
      now: () => 1_000,
      log: silentLog,
    });

    expect(result.ok).toBe(false);
    expect(result.kind).toBe("ssh-unreachable");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.summary).toContain("vps.example");
    expect(alerts[0]?.detail).toContain("CD cannot deploy");
    expect(alerts[0]?.detail).toContain("Diagnosis: tcp-timeout:");
    expect(alerts[0]?.detectedAtMs).toBe(1_000);
  });

  it("adds the failure class and tailnet peer state to an unreachable alert", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      host: "vps.example",
      attempts: 1,
      probe: async () => ({
        reachable: false,
        error: "Connection timed out during banner exchange",
        failureKind: "banner-timeout",
        inactiveServices: [],
      }),
      tailnetPeer: {
        host: "vps.example",
        online: false,
        lastSeen: "2026-12-17T18:20:00Z",
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
      log: silentLog,
    });

    expect(result.kind).toBe("ssh-unreachable");
    expect(alerts[0]?.detail).toContain("Diagnosis: banner-timeout:");
    expect(alerts[0]?.detail).toContain("Tailnet peer vps.example: offline");
    expect(alerts[0]?.detail).toContain("last seen 2026-12-17T18:20:00Z");
  });

  it("stops retrying a tailnet policy denial and reports the actionable diagnosis", async () => {
    const alerts: HealthAlert[] = [];
    const slept: number[] = [];
    let probes = 0;
    const policyDenial =
      "Warning: Permanently added 'x162-43-32-60.tailc6ec6a.ts.net' (ED25519) to the list of known hosts.\ntailscale: tailnet policy does not permit you to SSH to this node";

    const result = await runRemoteHealthCheck({
      host: "x162-43-32-60.tailc6ec6a.ts.net",
      attempts: 3,
      retryDelayMs: 5_000,
      probe: async () => {
        probes += 1;
        return { reachable: false, error: policyDenial, inactiveServices: [] };
      },
      tailnetPeer: {
        host: "x162-43-32-60.tailc6ec6a.ts.net.",
        online: true,
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: silentLog,
    });

    expect(probes).toBe(1);
    expect(slept).toEqual([]);
    expect(result.kind).toBe("ssh-unreachable");
    expect(alerts).toHaveLength(1);
    expect(alerts[0]?.detail).toContain("Diagnosis: tailnet-policy:");
    expect(alerts[0]?.detail).toContain("tag:ci");
    expect(alerts[0]?.detail).toContain(
      "Tailnet peer x162-43-32-60.tailc6ec6a.ts.net.: online",
    );
  });

  it("includes the peer's Tailscale SSH state in a policy denial alert", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      host: "x162-43-32-60.tailc6ec6a.ts.net",
      attempts: 1,
      probe: async () => ({
        reachable: false,
        error:
          "tailscale: tailnet policy does not permit you to SSH to this node",
        inactiveServices: [],
      }),
      tailnetPeer: {
        host: "x162-43-32-60.tailc6ec6a.ts.net.",
        online: true,
        ssh: true,
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
      log: silentLog,
    });

    expect(result.kind).toBe("ssh-unreachable");
    expect(alerts[0]?.detail).toContain("still advertises Tailscale SSH");
    expect(alerts[0]?.detail).toContain("(Tailscale SSH on)");
  });

  it("reports inactive app units even though SSH works", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      host: "vps.example",
      attempts: 1,
      probe: async () => ({
        reachable: true,
        inactiveServices: ["makamujo-obs.service"],
      }),
      notify: async (alert) => {
        alerts.push(alert);
      },
      log: silentLog,
    });

    expect(result.kind).toBe("service-down");
    expect(alerts[0]?.detail).toContain("makamujo-obs.service");
  });

  it("survives a thrown probe and still reports the incident", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      attempts: 1,
      probe: async () => {
        throw new Error("runner exploded");
      },
      notify: async (alert) => {
        alerts.push(alert);
      },
      log: silentLog,
    });

    expect(result.ok).toBe(false);
    expect(alerts[0]?.detail).toContain("runner exploded");
  });
});

describe("buildSshArgs", () => {
  it("uses the trimmed user, deploy key and a bounded connect timeout", () => {
    const args = buildSshArgs({
      host: "vps.example",
      user: " deploy ",
      keyPath: "/home/runner/.ssh/id_deploy",
      sshTimeoutMs: 25_000,
    });
    expect(args).toEqual([
      "-i",
      "/home/runner/.ssh/id_deploy",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=25",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "deploy@vps.example",
    ]);
  });

  it("defaults to root without a key", () => {
    expect(buildSshArgs({ host: "vps.example" })).toEqual([
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=10",
      "-o",
      "StrictHostKeyChecking=no",
      "-o",
      "UserKnownHostsFile=/dev/null",
      "root@vps.example",
    ]);
  });
});
