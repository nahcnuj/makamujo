/**
 * Read the best-effort `tailscale status --json` snapshot captured by the
 * health workflow. Both the reachability probe and the delivered-stream
 * recovery use this so a blocked recovery reports the same Tailscale peer
 * state as an `ssh-unreachable` alert (issue #1861). Malformed or missing
 * snapshots never become an incident of their own.
 */

import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseTailnetPeer, type TailnetPeerState } from "./sshFailureDiagnosis";

/** Keep the status path inside `RUNNER_TEMP`, matching GitHub's file command. */
export const resolveTailnetStatusPath = (
  env: Record<string, string | undefined>,
): string | undefined => {
  const raw = env.TAILNET_STATUS_PATH;
  const base = env.RUNNER_TEMP;
  if (
    raw === undefined ||
    raw.trim().length === 0 ||
    base === undefined ||
    base.trim().length === 0
  ) {
    return undefined;
  }
  const root = resolve(base);
  const resolved = resolve(root, raw);
  const rel = relative(root, resolved);
  if (
    rel.length === 0 ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel)
  ) {
    return undefined;
  }
  return resolved;
};

/** Parse the streaming host's peer entry from the workflow's status snapshot. */
export const readTailnetPeerStatus = (
  env: Record<string, string | undefined>,
  host: string,
  readFile: (path: string) => string = (path) => readFileSync(path, "utf8"),
  log?: Pick<Console, "warn">,
): TailnetPeerState | undefined => {
  const path = resolveTailnetStatusPath(env);
  if (path === undefined) return undefined;
  try {
    return parseTailnetPeer(readFile(path), host);
  } catch (error) {
    log?.warn?.(
      "[WARN] could not read the tailnet peer state:",
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
};
