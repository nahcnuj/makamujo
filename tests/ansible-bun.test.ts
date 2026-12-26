import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf-8");
const MINIMUM_BUN_VERSION = "1.5.0";

test("Bun provisioning upgrades runtimes that cannot run Playwright and jsdom", () => {
  const tasks = read("ansible/playbooks/tasks/ensure_bun.yml");

  // Playwright's connectOverCDP needs node:http's client `upgrade` event on a
  // 101, and jsdom 31.1+ needs undici.interceptors.decompress for unit tests.
  expect(tasks).toContain("bun.sh/install");
  expect(tasks).toContain(`version('${MINIMUM_BUN_VERSION}', '<')`);
  expect(tasks).toContain(`version('${MINIMUM_BUN_VERSION}', '>=')`);
  expect(tasks).toContain("bun_needs_install");
});

test("both initial provisioning and CD enforce the Bun version", () => {
  expect(read("ansible/playbooks/1_bun.yml")).toContain("tasks/ensure_bun.yml");

  const deploy = read("ansible/playbooks/2_makamujo.yml");
  const ensureIndex = deploy.indexOf("tasks/ensure_bun.yml");
  const dependencyIndex = deploy.indexOf(
    "Install production dependencies with Bun",
  );
  expect(ensureIndex).toBeGreaterThanOrEqual(0);
  expect(dependencyIndex).toBeGreaterThanOrEqual(0);
  // Upgrade Bun before installing/running the app with it.
  expect(ensureIndex).toBeLessThan(dependencyIndex);
});
