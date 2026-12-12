import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMMENT_BROWSER_CDP_ENDPOINT_BASENAME,
  COMMENT_BROWSER_CDP_HOST,
  type CommentBrowserCdpEndpoint,
  defaultCommentBrowserCdpEndpointPath,
  inspectCommentBrowserCdpEndpoint,
  isCommentBrowserEndpointForProfile,
  parseCommentBrowserCdpEndpoint,
  readCommentBrowserCdpEndpoint,
  removeCommentBrowserCdpEndpoint,
  resolveCommentBrowserCdpEndpoint,
  writeCommentBrowserCdpEndpoint,
} from "./commentBrowserEndpoint";

const createProfile = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "comment-profile-"));
  writeFileSync(
    join(dir, "DevToolsActivePort"),
    "41234\n/devtools/browser/abc-123\n",
  );
  return dir;
};

const endpointFor = (
  overrides: Partial<CommentBrowserCdpEndpoint> = {},
): CommentBrowserCdpEndpoint => ({
  version: 1,
  serverPid: process.pid,
  profileDir: "/profile",
  host: COMMENT_BROWSER_CDP_HOST,
  port: 41_234,
  browserWSPath: "/devtools/browser/abc-123",
  ...overrides,
});

describe("comment browser CDP endpoint", () => {
  it("publishes the file under var/", () => {
    expect(defaultCommentBrowserCdpEndpointPath("/srv/makamujo")).toBe(
      `/srv/makamujo/var/${COMMENT_BROWSER_CDP_ENDPOINT_BASENAME}`,
    );
  });

  it("only accepts a loopback endpoint for a plausible browser", () => {
    expect(parseCommentBrowserCdpEndpoint(endpointFor())).toEqual(
      endpointFor(),
    );
    expect(
      parseCommentBrowserCdpEndpoint({ ...endpointFor(), host: "0.0.0.0" }),
    ).toBeUndefined();
    expect(
      parseCommentBrowserCdpEndpoint(endpointFor({ port: 70_000 })),
    ).toBeUndefined();
    expect(
      parseCommentBrowserCdpEndpoint(
        endpointFor({ browserWSPath: "http://example.com" }),
      ),
    ).toBeUndefined();
    expect(parseCommentBrowserCdpEndpoint(null)).toBeUndefined();
  });

  it("round-trips the endpoint file and removes it again", () => {
    const dir = mkdtempSync(join(tmpdir(), "comment-endpoint-"));
    try {
      const endpointPath = join(dir, COMMENT_BROWSER_CDP_ENDPOINT_BASENAME);
      const endpoint = endpointFor();
      expect(readCommentBrowserCdpEndpoint(endpointPath)).toBeUndefined();

      writeCommentBrowserCdpEndpoint(endpointPath, endpoint);
      expect(readCommentBrowserCdpEndpoint(endpointPath)).toEqual(endpoint);

      removeCommentBrowserCdpEndpoint(endpointPath);
      expect(readCommentBrowserCdpEndpoint(endpointPath)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("only matches the profile the browser was launched with", () => {
    const endpoint = endpointFor({ profileDir: "/profile/one" });
    expect(isCommentBrowserEndpointForProfile(endpoint, "/profile/one")).toBe(
      true,
    );
    expect(isCommentBrowserEndpointForProfile(endpoint, "/profile/two")).toBe(
      false,
    );
  });

  it("resolves the endpoint only while the same browser is alive", () => {
    const profileDir = createProfile();
    const dir = mkdtempSync(join(tmpdir(), "comment-endpoint-resolve-"));
    try {
      const endpointPath = join(dir, COMMENT_BROWSER_CDP_ENDPOINT_BASENAME);
      const endpoint = endpointFor({
        profileDir,
        serverPid: process.pid,
      });
      writeCommentBrowserCdpEndpoint(endpointPath, endpoint);
      expect(
        resolveCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toEqual(endpoint);

      // Another profile must not be handed this browser.
      expect(
        resolveCommentBrowserCdpEndpoint(endpointPath, `${profileDir}-other`),
      ).toBeUndefined();

      // A stale process PID makes the whole file stale.
      writeCommentBrowserCdpEndpoint(endpointPath, {
        ...endpoint,
        serverPid: 2_147_483_647,
      });
      expect(
        resolveCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toBeUndefined();

      // A different DevToolsActivePort means this is a different browser
      // instance than the published one.
      writeFileSync(
        join(profileDir, "DevToolsActivePort"),
        "41235\n/devtools/browser/other\n",
      );
      writeCommentBrowserCdpEndpoint(endpointPath, endpoint);
      expect(
        resolveCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(profileDir, { recursive: true, force: true });
    }
  });

  it("treats a live same-profile endpoint as in use even while its port is stale", () => {
    const profileDir = createProfile();
    const dir = mkdtempSync(join(tmpdir(), "comment-endpoint-inspect-"));
    try {
      const endpointPath = join(dir, COMMENT_BROWSER_CDP_ENDPOINT_BASENAME);
      const endpoint = endpointFor({
        profileDir,
        serverPid: process.pid,
      });
      writeCommentBrowserCdpEndpoint(endpointPath, endpoint);
      expect(
        inspectCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toEqual({ live: true, endpoint });

      // The browser may recreate itself; the server still owns the profile, so
      // reserve must try to attach instead of launching a second browser.
      writeFileSync(
        join(profileDir, "DevToolsActivePort"),
        "41235\n/devtools/browser/other\n",
      );
      expect(
        inspectCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toEqual({ live: true, endpoint });

      // Another profile or a dead owner is not in use.
      expect(
        inspectCommentBrowserCdpEndpoint(endpointPath, `${profileDir}-other`),
      ).toEqual({ live: false });
      writeCommentBrowserCdpEndpoint(endpointPath, {
        ...endpoint,
        serverPid: 2_147_483_647,
      });
      expect(
        inspectCommentBrowserCdpEndpoint(endpointPath, profileDir),
      ).toEqual({ live: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(profileDir, { recursive: true, force: true });
    }
  });
});
