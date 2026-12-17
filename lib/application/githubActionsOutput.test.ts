import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendGithubOutput,
  resolveGithubOutputPath,
} from "./githubActionsOutput";

describe("resolveGithubOutputPath", () => {
  it("accepts a file under RUNNER_TEMP", () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), "runner-temp-"));
    try {
      const outputPath = join(runnerTemp, "output.txt");
      expect(
        resolveGithubOutputPath({
          GITHUB_OUTPUT: outputPath,
          RUNNER_TEMP: runnerTemp,
        }),
      ).toBe(outputPath);
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it("rejects a path outside RUNNER_TEMP", () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), "runner-temp-"));
    const outside = mkdtempSync(join(tmpdir(), "outside-"));
    try {
      expect(
        resolveGithubOutputPath({
          GITHUB_OUTPUT: join(outside, "output.txt"),
          RUNNER_TEMP: runnerTemp,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it("rejects RUNNER_TEMP itself and sibling prefixes", () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), "runner-temp-"));
    try {
      expect(
        resolveGithubOutputPath({
          GITHUB_OUTPUT: runnerTemp,
          RUNNER_TEMP: runnerTemp,
        }),
      ).toBeUndefined();
      expect(
        resolveGithubOutputPath({
          GITHUB_OUTPUT: `${runnerTemp}-evil/output.txt`,
          RUNNER_TEMP: runnerTemp,
        }),
      ).toBeUndefined();
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it("returns undefined when env is missing", () => {
    expect(resolveGithubOutputPath({})).toBeUndefined();
  });
});

describe("appendGithubOutput", () => {
  it("appends name=value when the path is allowed", () => {
    const runnerTemp = mkdtempSync(join(tmpdir(), "runner-temp-"));
    try {
      const outputPath = join(runnerTemp, "output.txt");
      const ok = appendGithubOutput(
        { GITHUB_OUTPUT: outputPath, RUNNER_TEMP: runnerTemp },
        "created_issue_number",
        "42",
      );
      expect(ok).toBe(true);
      expect(readFileSync(outputPath, "utf8")).toBe(
        "created_issue_number=42\n",
      );
    } finally {
      rmSync(runnerTemp, { recursive: true, force: true });
    }
  });

  it("does nothing when the path is not allowed", () => {
    const ok = appendGithubOutput(
      { GITHUB_OUTPUT: "/tmp/evil.txt", RUNNER_TEMP: "/runner/_temp" },
      "created_issue_number",
      "42",
    );
    expect(ok).toBe(false);
  });
});
