/**
 * The resident comment browser owns the shared persistent profile and publishes
 * its local CDP endpoint so `bin/x/reserve.ts` can attach instead of opening the
 * same profile a second time.
 *
 * The endpoint lives under `var/` and is only ever `127.0.0.1`. A stale file is
 * ignored unless it names the same profile, its server process is alive, and the
 * profile's `DevToolsActivePort` still matches the published port/path.
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { isProcessAlive, readDevToolsActivePort } from "./chromium";

export const COMMENT_BROWSER_CDP_ENDPOINT_BASENAME =
  "niconama-comment-browser.json";

export const COMMENT_BROWSER_CDP_HOST = "127.0.0.1" as const;

export type CommentBrowserCdpEndpoint = {
  version: 1;
  /** The Bun server process that owns the browser; used to drop stale files. */
  serverPid: number;
  /** Absolute profile directory the published browser has open. */
  profileDir: string;
  host: typeof COMMENT_BROWSER_CDP_HOST;
  port: number;
  browserWSPath: string;
};

export const defaultCommentBrowserCdpEndpointPath = (
  cwd: string = process.cwd(),
): string => resolve(cwd, "var", COMMENT_BROWSER_CDP_ENDPOINT_BASENAME);

export const parseCommentBrowserCdpEndpoint = (
  raw: unknown,
): CommentBrowserCdpEndpoint | undefined => {
  if (raw === null || typeof raw !== "object") {
    return undefined;
  }
  const value = raw as Record<string, unknown>;
  const { version, serverPid, profileDir, host, port, browserWSPath } = value;
  if (
    version !== 1 ||
    !Number.isInteger(serverPid) ||
    (serverPid as number) <= 0 ||
    typeof profileDir !== "string" ||
    profileDir.length === 0 ||
    host !== COMMENT_BROWSER_CDP_HOST ||
    !Number.isInteger(port) ||
    (port as number) <= 0 ||
    (port as number) > 65_535 ||
    typeof browserWSPath !== "string" ||
    !browserWSPath.startsWith("/devtools/browser/")
  ) {
    return undefined;
  }
  return {
    version: 1,
    serverPid: serverPid as number,
    profileDir,
    host: COMMENT_BROWSER_CDP_HOST,
    port: port as number,
    browserWSPath,
  };
};

export const readCommentBrowserCdpEndpoint = (
  endpointPath: string,
): CommentBrowserCdpEndpoint | undefined => {
  if (!existsSync(endpointPath)) {
    return undefined;
  }
  try {
    return parseCommentBrowserCdpEndpoint(
      JSON.parse(readFileSync(endpointPath, "utf8")),
    );
  } catch {
    return undefined;
  }
};

export const writeCommentBrowserCdpEndpoint = (
  endpointPath: string,
  endpoint: CommentBrowserCdpEndpoint,
): void => {
  mkdirSync(dirname(endpointPath), { recursive: true });
  writeFileSync(endpointPath, `${JSON.stringify(endpoint, null, 2)}\n`, {
    mode: 0o600,
  });
};

export const removeCommentBrowserCdpEndpoint = (endpointPath: string): void => {
  rmSync(endpointPath, { force: true });
};

/** The published endpoint belongs to this profile. */
export const isCommentBrowserEndpointForProfile = (
  endpoint: CommentBrowserCdpEndpoint,
  profileDir: string,
): boolean => resolve(endpoint.profileDir) === resolve(profileDir);

/**
 * Whether a *live* resident browser is expected to own `profileDir`.
 *
 * Unlike {@link resolveCommentBrowserCdpEndpoint}, the `DevToolsActivePort`
 * match is deliberately ignored. If the server process is alive and published
 * this profile, the profile is in use: `reserve.ts` must try to attach (and
 * surface a connection failure) instead of launching a standalone browser
 * against the same profile. The port can be momentarily stale while the
 * resident browser recreates itself.
 */
export type CommentBrowserCdpEndpointPresence =
  | { live: false }
  | { live: true; endpoint: CommentBrowserCdpEndpoint };

export const inspectCommentBrowserCdpEndpoint = (
  endpointPath: string,
  profileDir: string,
): CommentBrowserCdpEndpointPresence => {
  const endpoint = readCommentBrowserCdpEndpoint(endpointPath);
  if (
    endpoint === undefined ||
    !isCommentBrowserEndpointForProfile(endpoint, profileDir) ||
    !isProcessAlive(endpoint.serverPid)
  ) {
    return { live: false };
  }
  return { live: true, endpoint };
};

/**
 * Resolve a *usable* endpoint for `profileDir`, or `undefined` when the file is
 * missing, stale, belongs to another profile, or points at a different browser.
 */
export const resolveCommentBrowserCdpEndpoint = (
  endpointPath: string,
  profileDir: string,
): CommentBrowserCdpEndpoint | undefined => {
  const endpoint = readCommentBrowserCdpEndpoint(endpointPath);
  if (
    endpoint === undefined ||
    !isCommentBrowserEndpointForProfile(endpoint, profileDir) ||
    !isProcessAlive(endpoint.serverPid)
  ) {
    return undefined;
  }
  const active = readDevToolsActivePort(profileDir);
  if (
    active === undefined ||
    active.port !== endpoint.port ||
    active.browserWSPath !== endpoint.browserWSPath
  ) {
    return undefined;
  }
  return endpoint;
};
