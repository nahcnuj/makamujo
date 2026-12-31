/**
 * Turns the raw stderr of a failed SSH probe into an actionable diagnosis.
 *
 * `ssh-unreachable` used to report only the error text and "check the host
 * console / power state". That leaves the operator guessing: a TCP timeout on
 * the tailnet address, an sshd that accepts the socket but never sends its
 * banner, and a bad deploy user all look identical in the alert. Classifying
 * the failure and adding the Tailscale peer state makes the incident
 * actionable without giving the CI job any new way to reach a dead host.
 *
 * Everything here is pure. `tailscale status` and `ssh` stay behind the ports
 * of `remoteHealthCheck.ts`, so the classification is testable without a host.
 */

export type SshFailureKind =
  | "banner-timeout"
  | "tcp-timeout"
  | "connection-refused"
  | "connection-closed"
  | "dns-failure"
  | "authentication"
  | "host-key"
  | "tailnet-policy"
  | "unknown";

/** One concrete next step per failure class, for the human-facing alert. */
export const SSH_FAILURE_GUIDANCE: Record<SshFailureKind, string> = {
  "banner-timeout":
    "port 22 answered but sshd sent no banner: the host may be wedged or overloaded. Check the provider console; after a reboot verify sshd and tailscaled.",
  "tcp-timeout":
    "no answer on port 22: check the host power state and its last seen time in the Tailscale admin console.",
  "connection-refused":
    "the host answered on the network but refused port 22: check that sshd is running, that it listens on port 22, and that no firewall is rejecting the connection.",
  "connection-closed":
    "the SSH connection was closed before authentication completed (for example, during key exchange): check sshd / tailscaled health and host load; if it repeats, inspect the host console.",
  "dns-failure":
    "the tailnet name did not resolve: check tailscaled on the host and the Tailscale admin console before retrying.",
  authentication:
    "the host answered SSH but rejected the deploy credentials: check VPS_SSH_USER and VPS_SSH_PRIVATE_KEY.",
  "host-key":
    "the host key changed: check the provider console / Tailscale device list before accepting a new key.",
  "tailnet-policy":
    "Tailscale SSH denied the connection: Tailscale SSH ignores the -i deploy key. Either grant the CI identity (tag:ci) in the tailnet SSH ACL/policy, or run `tailscale set --ssh=false` from the host console so sshd authenticates with VPS_SSH_PRIVATE_KEY (CD cannot apply 0_tailscale.yml until SSH is restored). Once SSH works again, `makamujo-tailscale-ssh-off.timer` keeps Tailscale SSH disabled locally so the lockout cannot recur.",
  unknown: "unclassified SSH failure; inspect the raw error below.",
};

/**
 * SSH failures that no subsequent connection attempt can work around: every
 * probe / `systemctl restart` goes over the same SSH identity and host, so a
 * Tailscale policy denial, bad credentials, changed host key, or unresolvable
 * tailnet name repeats identically. Stopping after the first denial keeps the
 * diagnosis short and avoids burning the workflow's time budget.
 */
export const PERMANENT_SSH_FAILURE_KINDS: ReadonlySet<SshFailureKind> = new Set(
  ["tailnet-policy", "authentication", "host-key", "dns-failure"],
);

/**
 * True when an error carries an SSH-layer signature, as opposed to stderr
 * from `systemctl` on the host (which can also mention "Permission denied").
 */
export const looksLikeSshFailure = (message: string): boolean =>
  /ssh:|tailscale:|known hosts|host key|could not resolve hostname|permission denied \(/i.test(
    message,
  );

/** True when an error is a non-transient SSH access failure. */
export const isPermanentSshFailure = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (
    looksLikeSshFailure(message) &&
    PERMANENT_SSH_FAILURE_KINDS.has(classifySshFailure(message))
  );
};

/**
 * Classify an SSH failure from its stderr. Banner timeouts must be checked
 * first: they also contain "Connection timed out" and the port 22 address.
 */
export const classifySshFailure = (error: string): SshFailureKind => {
  const text = error.toLowerCase();
  if (text.includes("banner exchange")) return "banner-timeout";
  if (
    text.includes("could not resolve hostname") ||
    text.includes("name or service not known") ||
    text.includes("temporary failure in name resolution")
  ) {
    return "dns-failure";
  }
  if (
    text.includes("tailnet policy does not permit") ||
    (text.includes("tailscale:") && text.includes("not permit"))
  ) {
    return "tailnet-policy";
  }
  if (
    text.includes("permission denied") ||
    text.includes("authentication failed") ||
    text.includes("load key")
  ) {
    return "authentication";
  }
  if (
    text.includes("host key verification failed") ||
    text.includes("remote host identification has changed")
  ) {
    return "host-key";
  }
  if (text.includes("connection refused")) return "connection-refused";
  if (
    text.includes("connection closed") ||
    text.includes("connection reset") ||
    text.includes("kex_exchange") ||
    text.includes("broken pipe")
  ) {
    return "connection-closed";
  }
  if (
    text.includes("connection timed out") ||
    text.includes("no route to host") ||
    text.includes("timed out")
  ) {
    return "tcp-timeout";
  }
  return "unknown";
};

/** The Tailscale peer fields the alert needs from `tailscale status --json`. */
export interface TailnetPeerState {
  host: string;
  online: boolean;
  lastSeen?: string;
  os?: string;
  /** Whether the node advertises Tailscale SSH (`tailscale status --json` `SSH`). */
  ssh?: boolean;
}

/**
 * `tailscale status --json` reports this epoch zero for peers that have
 * never synced, so it is not a real last-seen value.
 */
const TAILNET_ZERO_LAST_SEEN = "0001-01-01T00:00:00Z";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const peerMatchesHost = (
  peer: Record<string, unknown>,
  host: string,
): boolean => {
  const target = host.trim().toLowerCase().split(".")[0] ?? "";
  if (target.length === 0) return false;
  return ["HostName", "DNSName"].some((key) => {
    const name = peer[key];
    if (typeof name !== "string") return false;
    return name.toLowerCase().split(".")[0] === target;
  });
};

const peerEntries = (peers: unknown): unknown[] => {
  if (Array.isArray(peers)) return peers;
  if (isRecord(peers)) return Object.values(peers);
  return [];
};

/**
 * Find the streaming host in `tailscale status --json`. Malformed or partial
 * output is not an incident of its own, so it simply yields no peer state.
 */
export const parseTailnetPeer = (
  json: string,
  host: string,
): TailnetPeerState | undefined => {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!isRecord(parsed)) return undefined;
    const peer = peerEntries(parsed.Peer).find(
      (candidate) => isRecord(candidate) && peerMatchesHost(candidate, host),
    );
    if (!isRecord(peer)) return undefined;
    const name =
      typeof peer.DNSName === "string"
        ? peer.DNSName
        : typeof peer.HostName === "string"
          ? peer.HostName
          : host;
    const lastSeen =
      typeof peer.LastSeen === "string" &&
      peer.LastSeen !== TAILNET_ZERO_LAST_SEEN
        ? peer.LastSeen
        : undefined;
    const os = typeof peer.OS === "string" ? peer.OS : undefined;
    const ssh = typeof peer.SSH === "boolean" ? peer.SSH : undefined;
    return {
      host: name,
      online: peer.Online === true,
      ...(lastSeen === undefined ? {} : { lastSeen }),
      ...(os === undefined ? {} : { os }),
      ...(ssh === undefined ? {} : { ssh }),
    };
  } catch {
    return undefined;
  }
};

const guidanceFor = (kind: SshFailureKind, peer?: TailnetPeerState): string => {
  if (kind === "tcp-timeout" && peer?.online === true) {
    return "no answer on port 22, but the tailnet peer is online: check sshd, firewall rules, and the host console; the tailnet route may also be stale.";
  }
  if (kind === "connection-closed" && peer?.online === true) {
    return "the SSH connection dropped before authentication completed, but the tailnet peer is online: check sshd / tailscaled health and host load; if it repeats, inspect the host console.";
  }
  if (kind === "tailnet-policy" && peer?.online === true) {
    const state =
      peer.ssh === true
        ? "the node still advertises Tailscale SSH, so the tailnet ACL is denying tag:ci"
        : peer.ssh === false
          ? "the node no longer advertises Tailscale SSH, so check that sshd accepts VPS_SSH_PRIVATE_KEY over the tailnet"
          : "the tailnet peer is online, so the host is up and this is an SSH ACL/identity denial rather than a power or network failure";
    return `${state}: ${SSH_FAILURE_GUIDANCE["tailnet-policy"]}`;
  }
  return SSH_FAILURE_GUIDANCE[kind];
};

/** Extra alert lines that tell the operator what to check first. */
export const formatSshDiagnosis = (
  kind: SshFailureKind,
  peer?: TailnetPeerState,
): string => {
  const lines = [`Diagnosis: ${kind}: ${guidanceFor(kind, peer)}`];
  if (peer !== undefined) {
    const seen =
      peer.lastSeen === undefined || peer.lastSeen === TAILNET_ZERO_LAST_SEEN
        ? ""
        : ` (last seen ${peer.lastSeen})`;
    const ssh =
      peer.ssh === undefined
        ? ""
        : peer.ssh
          ? " (Tailscale SSH on)"
          : " (Tailscale SSH off)";
    lines.push(
      `Tailnet peer ${peer.host}: ${peer.online ? "online" : "offline"}${seen}${ssh}`,
    );
  }
  return lines.join("\n");
};
