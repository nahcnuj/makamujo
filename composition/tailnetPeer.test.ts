import { describe, expect, it } from "bun:test";
import { readTailnetPeerStatus, resolveTailnetStatusPath } from "./tailnetPeer";

const statusJson = JSON.stringify({
  Peer: {
    "x162-43-32-60.tailc6ec6a.ts.net.": {
      HostName: "vps",
      DNSName: "vps.example.ts.net.",
      Online: true,
      SSH: true,
    },
  },
});

describe("resolveTailnetStatusPath", () => {
  it("resolves a path inside RUNNER_TEMP", () => {
    expect(
      resolveTailnetStatusPath({
        RUNNER_TEMP: "/home/runner/work/_temp",
        TAILNET_STATUS_PATH: "tailnet-status.json",
      }),
    ).toBe("/home/runner/work/_temp/tailnet-status.json");
  });

  it("rejects missing env values and paths outside RUNNER_TEMP", () => {
    expect(resolveTailnetStatusPath({})).toBeUndefined();
    expect(
      resolveTailnetStatusPath({
        RUNNER_TEMP: "/home/runner/work/_temp",
        TAILNET_STATUS_PATH: "../outside.json",
      }),
    ).toBeUndefined();
    expect(
      resolveTailnetStatusPath({
        RUNNER_TEMP: "/home/runner/work/_temp",
        TAILNET_STATUS_PATH: "/etc/passwd",
      }),
    ).toBeUndefined();
  });
});

describe("readTailnetPeerStatus", () => {
  it("reads the streaming host's peer state from the status snapshot", () => {
    const warnings: string[] = [];
    const peer = readTailnetPeerStatus(
      {
        RUNNER_TEMP: "/home/runner/work/_temp",
        TAILNET_STATUS_PATH: "tailnet-status.json",
      },
      "vps.example.ts.net",
      () => statusJson,
      { warn: (...args) => warnings.push(args.join(" ")) },
    );
    expect(peer).toEqual({
      host: "vps.example.ts.net.",
      online: true,
      ssh: true,
    });
    expect(warnings).toEqual([]);
  });

  it("returns undefined and warns when the snapshot cannot be read", () => {
    const warnings: string[] = [];
    const peer = readTailnetPeerStatus(
      {
        RUNNER_TEMP: "/home/runner/work/_temp",
        TAILNET_STATUS_PATH: "tailnet-status.json",
      },
      "vps.example.ts.net",
      () => {
        throw new Error("ENOENT");
      },
      { warn: (...args) => warnings.push(args.join(" ")) },
    );
    expect(peer).toBeUndefined();
    expect(warnings.join(" ")).toContain("ENOENT");
  });
});
