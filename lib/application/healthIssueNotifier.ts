/**
 * Dedupe human-facing GitHub issues for recurring health incidents.
 *
 * A workflow that simply fails every 15 minutes would open one issue per run;
 * during the 2026-12-16 outage that would have buried the signal. A stable
 * marker in the issue body keeps at most one open issue per alert kind: the
 * first incident creates it, later checks append a comment, and a human closes
 * it once the broadcast is healthy again.
 *
 * When a new issue is created, this notifier also dispatches the auto-drive
 * workflow for that issue so the anomaly is acted on without waiting for a
 * human to triage it manually.
 */

import { execFile } from "node:child_process";
import type { HealthAlert, HealthNotifier } from "./healthNotification";

export const HEALTH_ISSUE_MARKER_PREFIX = "<!-- makamujo-health-alert:";

export type GhCommand = (
  args: readonly string[],
) => Promise<{ stdout: string; stderr: string }>;

export interface HealthIssueNotifierOptions {
  repo?: string;
  runUrl?: string;
  gh?: GhCommand;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface FormattedHealthIssue {
  title: string;
  body: string;
  marker: string;
}

/** Pure formatting so tests can assert the marker and the alert payload. */
export const formatHealthIssue = (
  alert: HealthAlert,
  options: Pick<HealthIssueNotifierOptions, "runUrl"> = {},
): FormattedHealthIssue => {
  const marker = `${HEALTH_ISSUE_MARKER_PREFIX} ${alert.kind} -->`;
  const runLine =
    options.runUrl === undefined ? "" : `\n\nRun: ${options.runUrl}`;
  return {
    marker,
    title: `[Health] ${alert.kind}: ${alert.summary.slice(0, 90)}`,
    body: [
      marker,
      "",
      `## ${alert.summary}`,
      "",
      "```text",
      alert.detail,
      "```",
      "",
      `Detected at: ${new Date(alert.detectedAtMs).toISOString()}${runLine}`,
      "",
      "---",
      "*This issue was created automatically by the makamujo health check.*",
    ].join("\n"),
  };
};

const defaultGh: GhCommand = (args) =>
  new Promise((resolve, reject) => {
    execFile("gh", [...args], { timeout: 30_000 }, (error, stdout, stderr) => {
      if (error !== null) {
        reject(new Error(`${error.message} ${String(stderr).trim()}`.trim()));
        return;
      }
      resolve({ stdout: String(stdout), stderr: String(stderr) });
    });
  });

interface ListedIssue {
  number?: number;
  body?: string;
}

const resolveRunUrl = (
  options: HealthIssueNotifierOptions,
): string | undefined => {
  if (options.runUrl !== undefined) return options.runUrl;
  if (options.repo === undefined || process.env.GITHUB_RUN_ID === undefined) {
    return undefined;
  }
  const server = process.env.GITHUB_SERVER_URL ?? "https://github.com";
  return `${server}/${options.repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
};

export const parseIssueNumberFromUrl = (value: string): number | undefined => {
  const match = value.trim().match(/\/issues\/(\d+)(?:\s|$)/);
  if (match?.[1] === undefined) return undefined;
  const number = Number.parseInt(match[1], 10);
  return Number.isInteger(number) && number > 0 ? number : undefined;
};

/**
 * Build a notifier that reuses an open issue for the same alert kind. Failures
 * are logged, not thrown: the probe result is the source of truth and a broken
 * notification path must not hide it.
 */
export const createHealthIssueNotifier = (
  options: HealthIssueNotifierOptions = {},
): HealthNotifier => {
  const repo = options.repo ?? process.env.GH_REPO ?? "";
  const runUrl = resolveRunUrl(options);
  const gh = options.gh ?? defaultGh;
  const log = options.log ?? console;
  return async (alert: HealthAlert): Promise<void> => {
    const { marker, title, body } = formatHealthIssue(alert, { runUrl });
    try {
      const listed = await gh([
        "issue",
        "list",
        "--repo",
        repo,
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,body",
      ]);
      const issues = JSON.parse(listed.stdout) as ListedIssue[];
      const existing = issues.find((issue) =>
        (issue.body ?? "").includes(marker),
      );
      if (existing?.number !== undefined) {
        await gh([
          "issue",
          "comment",
          String(existing.number),
          "--repo",
          repo,
          "--body",
          body,
        ]);
        log.log?.(
          `[INFO] commented on the existing health issue #${existing.number}`,
        );
        return;
      }
      const created = await gh([
        "issue",
        "create",
        "--repo",
        repo,
        "--title",
        title,
        "--body",
        body,
        "--label",
        "bug",
      ]);
      log.log?.("[INFO] opened a health alert issue");

      const issueNumber = parseIssueNumberFromUrl(created.stdout);
      if (issueNumber === undefined) {
        log.warn?.(
          "[WARN] could not determine created health issue number; skipping auto-drive dispatch",
        );
        return;
      }
      try {
        await gh([
          "workflow",
          "run",
          "auto-drive.yml",
          "--repo",
          repo,
          "-f",
          `number=${issueNumber}`,
        ]);
        log.log?.(
          `[INFO] dispatched auto-drive for health issue #${issueNumber}`,
        );
      } catch (error) {
        log.error?.(
          "[ERROR] failed to dispatch auto-drive for the health issue:",
          error instanceof Error ? error.message : String(error),
        );
      }
    } catch (error) {
      log.error?.(
        "[ERROR] failed to report the health incident as a GitHub issue:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
};
