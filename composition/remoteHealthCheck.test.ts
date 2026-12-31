import { describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HealthAlert } from "../lib/application/healthNotification";
import {
  buildServiceStateScript,
  buildSshArgs,
  createSshProbe,
  DEFAULT_REMOTE_SERVICE_UNITS,
  DEPLOY_MARKER_MAX_AGE_MS,
  DEPLOY_MARKER_PATH,
  DEPLOY_MARKER_PREFIX,
  parseDeployMarker,
  type RemoteCommand,
  type RemoteProbeResult,
  runRemoteHealthCheck,
} from "./remoteHealthCheck";

const silentLog = { warn: () => {}, error: () => {} };
const epochSeconds = 1_767_194_400; // 2026-01-01T12:00:00Z
const nowMs = epochSeconds * 1_000 + 30_000;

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
      deployInProgress: false,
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
    expect(result.deployInProgress).toBe(false);
  });

  it("marks a fresh CD deploy window from the marker read over SSH", async () => {
    const scripts: string[] = [];
    const probe = createSshProbe({
      host: "vps.example",
      now: () => nowMs,
      command: async (_name, args) => {
        if (args.at(-1) === "true") return { stdout: "", stderr: "" };
        scripts.push(args.at(-1) ?? "");
        return {
          stdout: `${DEFAULT_REMOTE_SERVICE_UNITS.join("\n")}\n${DEPLOY_MARKER_PREFIX} ${epochSeconds}\n`,
          stderr: "",
        };
      },
    });
    const result = await probe();
    expect(result.reachable).toBe(true);
    expect(result.inactiveServices).toEqual([...DEFAULT_REMOTE_SERVICE_UNITS]);
    expect(result.deployInProgress).toBe(true);
    expect(scripts[0]).toContain(`cat '${DEPLOY_MARKER_PATH}'`);
  });

  it("does not treat a stale CD marker as an active deploy window", async () => {
    const staleSeconds =
      epochSeconds - Math.ceil(DEPLOY_MARKER_MAX_AGE_MS / 1000) - 1;
    const probe = createSshProbe({
      host: "vps.example",
      now: () => nowMs,
      command: async (_name, args) => {
        if (args.at(-1) === "true") return { stdout: "", stderr: "" };
        return {
          stdout: `${DEFAULT_REMOTE_SERVICE_UNITS[0]}\n${DEPLOY_MARKER_PREFIX} ${staleSeconds}\n`,
          stderr: "",
        };
      },
    });
    const result = await probe();
    expect(result.deployInProgress).toBe(false);
    expect(result.inactiveServices).toEqual([DEFAULT_REMOTE_SERVICE_UNITS[0]]);
  });
});

describe("CD deploy window contract", () => {
  it("reads the unit states and the deploy marker in a single SSH command", () => {
    const script = buildServiceStateScript();
    expect(script).toContain("systemctl is-active --quiet");
    expect(script).toContain(`cat '${DEPLOY_MARKER_PATH}'`);
    expect(script).toContain(DEPLOY_MARKER_PREFIX);
  });

  it("prints a parseable marker line from a real shell marker file", () => {
    const dir = mkdtempSync(join(tmpdir(), "makamujo-deploy-marker-"));
    try {
      const markerPath = join(dir, "deploy-in-progress");
      writeFileSync(markerPath, `${epochSeconds}\n`, "utf8");
      const stdout = execFileSync("sh", [
        "-c",
        buildServiceStateScript(DEFAULT_REMOTE_SERVICE_UNITS, markerPath),
      ]).toString();
      expect(parseDeployMarker(stdout, nowMs)).toEqual({
        active: true,
        startedAtMs: epochSeconds * 1_000,
      });
      rmSync(markerPath);
      expect(
        parseDeployMarker(
          execFileSync("sh", [
            "-c",
            buildServiceStateScript(DEFAULT_REMOTE_SERVICE_UNITS, markerPath),
          ]).toString(),
          nowMs,
        ),
      ).toEqual({ active: false, startedAtMs: undefined });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parses a fresh marker and ignores missing or malformed ones", () => {
    expect(
      parseDeployMarker(`${DEPLOY_MARKER_PREFIX} ${epochSeconds}\n`, nowMs),
    ).toEqual({
      active: true,
      startedAtMs: epochSeconds * 1_000,
    });
    expect(parseDeployMarker(`${DEPLOY_MARKER_PREFIX} \n`, nowMs)).toEqual({
      active: false,
      startedAtMs: undefined,
    });
    expect(
      parseDeployMarker(`${DEFAULT_REMOTE_SERVICE_UNITS[0]}\n`, nowMs),
    ).toEqual({ active: false, startedAtMs: undefined });
    expect(
      parseDeployMarker(`${DEPLOY_MARKER_PREFIX} not-a-timestamp\n`, nowMs),
    ).toEqual({ active: false, startedAtMs: undefined });
    expect(
      parseDeployMarker(
        `${DEPLOY_MARKER_PREFIX} ${epochSeconds}\n`,
        nowMs + DEPLOY_MARKER_MAX_AGE_MS,
      ).active,
    ).toBe(false);
    expect(
      parseDeployMarker(
        `${DEPLOY_MARKER_PREFIX} ${epochSeconds + 3600}\n`,
        nowMs,
      ).active,
    ).toBe(false);
  });

  it("writes the marker before stopping app units and clears it in always", () => {
    const playbook = readFileSync("ansible/playbooks/2_makamujo.yml", "utf8");
    const markerTask = playbook.indexOf(
      "name: Mark CD deploy window for the remote health check",
    );
    const stopTask = playbook.indexOf(
      "name: Stop makamujo app units before infra restart",
    );
    const startTask = playbook.indexOf(
      "name: Enable and start makamujo app units",
    );
    const clearTask = playbook.indexOf("name: Clear CD deploy window marker");
    const restoreTask = playbook.indexOf(
      "name: Restore makamujo app units after a failed deploy",
    );

    expect(markerTask).toBeGreaterThan(-1);
    expect(stopTask).toBeGreaterThan(markerTask);
    expect(startTask).toBeGreaterThan(stopTask);
    expect(restoreTask).toBeGreaterThan(startTask);
    expect(clearTask).toBeGreaterThan(restoreTask);
    expect(playbook.slice(markerTask, stopTask)).toContain(DEPLOY_MARKER_PATH);
    expect(playbook.slice(markerTask, stopTask)).toContain(
      "lookup('pipe', 'date +%s')",
    );
    expect(playbook.slice(stopTask, clearTask)).toContain("always:");
    expect(playbook.slice(startTask)).toContain(DEPLOY_MARKER_PATH);
    expect(playbook.slice(restoreTask, clearTask)).toContain("state: started");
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

  it("does not report service-down during a marked CD deploy window", async () => {
    const alerts: HealthAlert[] = [];
    const slept: number[] = [];
    const result = await runRemoteHealthCheck({
      host: "vps.example",
      attempts: 3,
      probe: async () => ({
        reachable: true,
        inactiveServices: [...DEFAULT_REMOTE_SERVICE_UNITS],
        deployInProgress: true,
      }),
      notify: async (alert) => {
        alerts.push(alert);
      },
      sleep: async (ms) => {
        slept.push(ms);
      },
      log: silentLog,
    });

    expect(result.ok).toBe(true);
    expect(result.kind).toBeUndefined();
    expect(alerts).toEqual([]);
    expect(slept).toEqual([]);
  });

  it("still reports an unreadable service state during a deploy window", async () => {
    const alerts: HealthAlert[] = [];
    const result = await runRemoteHealthCheck({
      host: "vps.example",
      attempts: 1,
      probe: async () => ({
        reachable: true,
        error: "could not read the service states: ssh closed",
        inactiveServices: [...DEFAULT_REMOTE_SERVICE_UNITS],
        deployInProgress: true,
      }),
      notify: async (alert) => {
        alerts.push(alert);
      },
      log: silentLog,
    });

    expect(result.ok).toBe(false);
    expect(result.kind).toBe("service-down");
    expect(alerts).toHaveLength(1);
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
