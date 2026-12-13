import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

test("RTMPS provisioning stops every browser-profile writer before committing the image", () => {
  const workflow = readFileSync(".github/workflows/ci.yml", "utf-8");
  const cleanupIndex = workflow.indexOf(
    "Clean package caches before committing provisioned image",
  );
  expect(cleanupIndex).toBeGreaterThanOrEqual(0);

  const commitIndex = workflow.indexOf(
    "Commit provisioned container to a cacheable image",
    cleanupIndex,
  );
  expect(commitIndex).toBeGreaterThan(cleanupIndex);

  // docker commit traverses a live filesystem, so a service that keeps writing
  // its Chromium profile fails it with a vanished cache file. The screen
  // service owns the resident comment browser and its playwright/.auth profile
  // just as OBS and the game browser own theirs.
  const cleanupStep = workflow.slice(cleanupIndex, commitIndex);
  expect(cleanupStep).toContain(
    "docker compose exec -T makamujo systemctl stop",
  );
  for (const service of [
    "makamujo-obs.service",
    "makamujo-screen.service",
    "makamujo-browser.service",
  ]) {
    expect(cleanupStep).toContain(service);
  }
});
