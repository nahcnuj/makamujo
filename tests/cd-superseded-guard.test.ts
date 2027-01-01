import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const MAIN_HEAD_LINE = `main_sha="$(gh api "repos/\${GH_REPO}/commits/main" --jq .sha)"`;

/**
 * A failed CD run is retried with `gh run rerun --failed`, which keeps the
 * original `head_sha` even after main has advanced. Rerunning such a stale
 * commit replays its old Ansible playbook on the live host: the 2026-12-31
 * 15:49 service-down incident (#1910) came from a loop pinned to 4e4b5982
 * stopping the three app units without the deploy marker / always-restore
 * that main already had, over and over.
 */
test("CD retry workflow stops rerunning a commit superseded on main", () => {
  const workflow = readFileSync(
    ".github/workflows/cd-rerun-failed.yml",
    "utf8",
  );
  const mainHeadLine = workflow.indexOf(MAIN_HEAD_LINE);
  const mismatchGuard = workflow.indexOf('if [ "$SHA" != "$main_sha" ]');
  const skipExit = workflow.indexOf("exit 0", mismatchGuard);
  const rerun = workflow.indexOf("gh run rerun");

  expect(mainHeadLine).toBeGreaterThan(-1);
  expect(mismatchGuard).toBeGreaterThan(mainHeadLine);
  expect(skipExit).toBeGreaterThan(mismatchGuard);
  expect(skipExit).toBeLessThan(rerun);
});

test("CD deploy step skips a queued or retried commit that is behind main", () => {
  const workflow = readFileSync(".github/workflows/cd.yml", "utf8");
  const skipStep = workflow.indexOf(
    "name: Skip deploy for a superseded commit",
  );
  const deployStep = workflow.indexOf("name: Deploy with Ansible");
  const skipSection = workflow.slice(skipStep, deployStep);

  expect(skipStep).toBeGreaterThan(-1);
  expect(deployStep).toBeGreaterThan(skipStep);
  expect(skipSection).toContain(MAIN_HEAD_LINE);
  expect(skipSection).toContain(`if [ "\${GITHUB_SHA}" != "\${main_sha}" ]`);
  expect(skipSection).toContain("exit 0");
});
