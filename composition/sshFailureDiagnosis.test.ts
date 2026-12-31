import { describe, expect, it } from "bun:test";
import {
  classifySshFailure,
  formatSshDiagnosis,
  isPermanentSshFailure,
  parseTailnetPeer,
} from "./sshFailureDiagnosis";

describe("classifySshFailure", () => {
  it("classifies a banner timeout before the generic timeout text", () => {
    const error =
      "Connection timed out during banner exchange\nConnection to 100.115.123.122 port 22 timed out";
    expect(classifySshFailure(error)).toBe("banner-timeout");
  });

  it("classifies a plain TCP timeout", () => {
    expect(
      classifySshFailure("Connection to 100.115.123.122 port 22 timed out"),
    ).toBe("tcp-timeout");
  });

  it("classifies a connection refused separately from a timeout", () => {
    expect(
      classifySshFailure(
        "ssh: connect to host 100.115.123.122 port 22: Connection refused",
      ),
    ).toBe("connection-refused");
  });

  it("classifies a connection closed/reset before auth as connection-closed", () => {
    expect(
      classifySshFailure("Connection closed by 100.115.123.122 port 22"),
    ).toBe("connection-closed");
    expect(
      classifySshFailure(
        "kex_exchange_identification: Connection closed by remote host",
      ),
    ).toBe("connection-closed");
    expect(
      classifySshFailure("Connection reset by 100.115.123.122 port 22"),
    ).toBe("connection-closed");
  });

  it("classifies DNS, credential and host-key failures", () => {
    expect(
      classifySshFailure(
        "ssh: Could not resolve hostname vps: Name or service not known",
      ),
    ).toBe("dns-failure");
    expect(classifySshFailure("root@vps: Permission denied (publickey).")).toBe(
      "authentication",
    );
    expect(classifySshFailure("Host key verification failed.")).toBe(
      "host-key",
    );
  });

  it("classifies a Tailscale SSH policy rejection", () => {
    expect(
      classifySshFailure(
        "Warning: Permanently added 'x162-43-32-60.tailc6ec6a.ts.net' (ED25519) to the list of known hosts.\r\ntailscale: tailnet policy does not permit you to SSH to this node\nConnection closed by 100.115.123.122 port 22",
      ),
    ).toBe("tailnet-policy");
  });

  it("leaves unrelated errors unclassified", () => {
    expect(classifySshFailure("runner exploded")).toBe("unknown");
  });
});

describe("parseTailnetPeer", () => {
  const status = JSON.stringify({
    Peer: {
      "nodekey:other": {
        HostName: "other-box",
        DNSName: "other-box.tailc6ec6a.ts.net.",
        Online: true,
      },
      "nodekey:target": {
        HostName: "x162-43-32-60",
        DNSName: "x162-43-32-60.tailc6ec6a.ts.net.",
        Online: false,
        LastSeen: "2026-12-17T18:20:00Z",
        OS: "linux",
      },
    },
  });

  it("finds the host by its tailnet name and keeps the useful fields", () => {
    expect(parseTailnetPeer(status, "x162-43-32-60.tailc6ec6a.ts.net")).toEqual(
      {
        host: "x162-43-32-60.tailc6ec6a.ts.net.",
        online: false,
        lastSeen: "2026-12-17T18:20:00Z",
        os: "linux",
      },
    );
  });

  it("reads whether the peer advertises Tailscale SSH", () => {
    const withSsh = JSON.stringify({
      Peer: {
        "nodekey:target": {
          HostName: "x162-43-32-60",
          DNSName: "x162-43-32-60.tailc6ec6a.ts.net.",
          Online: true,
          SSH: true,
        },
      },
    });
    const withoutSsh = JSON.stringify({
      Peer: {
        "nodekey:target": {
          HostName: "x162-43-32-60",
          DNSName: "x162-43-32-60.tailc6ec6a.ts.net.",
          Online: true,
          SSH: false,
        },
      },
    });
    expect(
      parseTailnetPeer(withSsh, "x162-43-32-60.tailc6ec6a.ts.net")?.ssh,
    ).toBe(true);
    expect(
      parseTailnetPeer(withoutSsh, "x162-43-32-60.tailc6ec6a.ts.net")?.ssh,
    ).toBe(false);
  });

  it("omits the epoch zero last seen value", () => {
    const zeroSeen = JSON.stringify({
      Peer: {
        "nodekey:target": {
          HostName: "x162-43-32-60",
          DNSName: "x162-43-32-60.tailc6ec6a.ts.net.",
          Online: true,
          LastSeen: "0001-01-01T00:00:00Z",
        },
      },
    });
    expect(
      parseTailnetPeer(zeroSeen, "x162-43-32-60.tailc6ec6a.ts.net"),
    ).toEqual({
      host: "x162-43-32-60.tailc6ec6a.ts.net.",
      online: true,
    });
  });

  it("treats missing or malformed status as no peer state", () => {
    expect(parseTailnetPeer("not json", "vps.example")).toBeUndefined();
    expect(parseTailnetPeer("{}", "vps.example")).toBeUndefined();
    expect(parseTailnetPeer(status, "unknown.example")).toBeUndefined();
  });
});

describe("formatSshDiagnosis", () => {
  it("includes actionable guidance and the peer state when known", () => {
    const line = formatSshDiagnosis("banner-timeout", {
      host: "vps.example",
      online: true,
    });
    expect(line).toContain("Diagnosis: banner-timeout:");
    expect(line).toContain("sshd sent no banner");
    expect(line).toContain("Tailnet peer vps.example: online");
  });

  it("works without a peer state", () => {
    expect(formatSshDiagnosis("tcp-timeout")).toContain("power state");
  });

  it("tempers tcp-timeout guidance when the tailnet peer is online", () => {
    const line = formatSshDiagnosis("tcp-timeout", {
      host: "vps.example",
      online: true,
    });
    expect(line).toContain("Diagnosis: tcp-timeout:");
    expect(line).toContain("tailnet peer is online");
    expect(line).toContain("sshd");
    expect(line).toContain("Tailnet peer vps.example: online");
    expect(line).not.toContain("check the host power state");
  });

  it("tempers connection-closed guidance when the tailnet peer is online", () => {
    const line = formatSshDiagnosis("connection-closed", {
      host: "vps.example",
      online: true,
    });
    expect(line).toContain("Diagnosis: connection-closed:");
    expect(line).toContain("tailnet peer is online");
    expect(line).toContain("sshd");
    expect(line).toContain("Tailnet peer vps.example: online");
  });

  it("gives CI-specific remedies for a tailnet policy denial on an online peer", () => {
    const line = formatSshDiagnosis("tailnet-policy", {
      host: "vps.example",
      online: true,
    });
    expect(line).toContain("Diagnosis: tailnet-policy:");
    expect(line).toContain("tailnet peer is online");
    expect(line).toContain("tag:ci");
    expect(line).toContain("tailnet SSH ACL/policy");
    expect(line).toContain("do not disable Tailscale SSH");
    expect(line).toContain("tasks/ensure_tailscale_ssh_on.yml");
    expect(line).not.toContain("tailscale set --ssh=false");
    expect(line).not.toContain("makamujo-tailscale-ssh-off.timer");
    expect(line).not.toContain("still advertises Tailscale SSH");
  });

  it("reports the node's Tailscale SSH advertisement in the diagnosis", () => {
    const on = formatSshDiagnosis("tailnet-policy", {
      host: "vps.example",
      online: true,
      ssh: true,
    });
    expect(on).toContain("still advertises Tailscale SSH");
    expect(on).toContain("Tailnet peer vps.example: online (Tailscale SSH on)");

    const off = formatSshDiagnosis("tailnet-policy", {
      host: "vps.example",
      online: true,
      ssh: false,
    });
    expect(off).toContain("no longer advertises Tailscale SSH");
    expect(off).toContain("tailscale set --ssh=true");
    expect(off).toContain(
      "Tailnet peer vps.example: online (Tailscale SSH off)",
    );
  });
});

describe("isPermanentSshFailure", () => {
  const policyDenial =
    "Warning: Permanently added 'x162-43-32-60.tailc6ec6a.ts.net' (ED25519) to the list of known hosts.\r\ntailscale: tailnet policy does not permit you to SSH to this node\nConnection closed by 100.115.123.122 port 22";

  it("flags SSH-layer access denials that cannot be retried usefully", () => {
    expect(isPermanentSshFailure(policyDenial)).toBe(true);
    expect(
      isPermanentSshFailure("root@vps: Permission denied (publickey)."),
    ).toBe(true);
    expect(isPermanentSshFailure("Host key verification failed.")).toBe(true);
    expect(
      isPermanentSshFailure(
        "ssh: Could not resolve hostname vps: Name or service not known",
      ),
    ).toBe(true);
  });

  it("leaves transient network errors and host-side systemctl errors retryable", () => {
    expect(
      isPermanentSshFailure("Connection timed out during banner exchange"),
    ).toBe(false);
    expect(
      isPermanentSshFailure(
        "ssh: connect to host vps port 22: Connection timed out",
      ),
    ).toBe(false);
    expect(isPermanentSshFailure("systemctl: Permission denied")).toBe(false);
  });
});
