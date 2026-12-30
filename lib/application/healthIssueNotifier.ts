/**
 * Dedupe human-facing GitHub issues for recurring health incidents.
 *
 * A workflow that simply fails every 15 minutes would open one issue per run;
 * during the 2026-12-16 outage that would have buried the signal. A stable
 * marker in the issue body keeps at most one open issue per alert kind: the
 * first incident creates it, later checks append a comment, and a human closes
 * it once the broadcast is healthy again.
 */

import { execFile } from "node:child_process";
import type { HealthAlert } from "./healthNotification";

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
export const healthIssueMarker = (kind: HealthAlert["kind"]): string =>
  `${HEALTH_ISSUE_MARKER_PREFIX} ${kind} -->`;

export const formatHealthIssue = (
  alert: HealthAlert,
  options: Pick<HealthIssueNotifierOptions, "runUrl"> = {},
): FormattedHealthIssue => {
  const marker = healthIssueMarker(alert.kind);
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

const parseIssueNumber = (output: string): number | undefined => {
  try {
    const parsed = JSON.parse(output) as { number?: unknown };
    if (typeof parsed.number === "number") return parsed.number;
  } catch {
    // fall back to URL parsing
  }
  const match = output.match(/\/issues\/(\d+)(?:\s|$)/);
  if (match?.[1] === undefined) return undefined;
  const number = Number.parseInt(match[1], 10);
  return Number.isFinite(number) ? number : undefined;
};

const listOpenIssues = async (
  gh: GhCommand,
  repo: string,
): Promise<ListedIssue[]> => {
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
  return JSON.parse(listed.stdout) as ListedIssue[];
};

const findOpenIssueWithMarker = async (
  gh: GhCommand,
  repo: string,
  marker: string,
): Promise<number | undefined> => {
  const issues = await listOpenIssues(gh, repo);
  return issues.find((issue) => (issue.body ?? "").includes(marker))?.number;
};

const findOpenIssuesWithMarker = async (
  gh: GhCommand,
  repo: string,
  marker: string,
): Promise<number[]> => {
  const issues = await listOpenIssues(gh, repo);
  return issues
    .filter((issue) => (issue.body ?? "").includes(marker))
    .map((issue) => issue.number)
    .filter((number): number is number => typeof number === "number");
};

/**
 * Build a notifier that reuses an open issue for the same alert kind. Failures
 * are logged, not thrown: the probe result is the source of truth and a broken
 * notification path must not hide it.
 *
 * Returns the newly created issue number when a new issue is opened, so the
 * workflow can dispatch auto-drive. Returns undefined when an existing issue
 * was commented or when notification failed.
 */
export const createHealthIssueNotifier = (
  options: HealthIssueNotifierOptions = {},
): ((alert: HealthAlert) => Promise<number | undefined>) => {
  const repo = options.repo ?? process.env.GH_REPO ?? "";
  const runUrl = resolveRunUrl(options);
  const gh = options.gh ?? defaultGh;
  const log = options.log ?? console;
  return async (alert: HealthAlert): Promise<number | undefined> => {
    const { marker, title, body } = formatHealthIssue(alert, { runUrl });
    try {
      const existingNumber = await findOpenIssueWithMarker(gh, repo, marker);
      if (existingNumber !== undefined) {
        await gh([
          "issue",
          "comment",
          String(existingNumber),
          "--repo",
          repo,
          "--body",
          body,
        ]);
        log.log?.(
          `[INFO] commented on the existing health issue #${existingNumber}`,
        );
        return undefined;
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
      const issueNumber = parseIssueNumber(created.stdout);
      if (issueNumber === undefined) {
        log.warn?.(
          "[WARN] created a health alert issue but could not determine its number",
        );
      }
      log.log?.("[INFO] opened a health alert issue");
      return issueNumber;
    } catch (error) {
      log.error?.(
        "[ERROR] failed to report the health incident as a GitHub issue:",
        error instanceof Error ? error.message : String(error),
      );
      return undefined;
    }
  };
};

export interface HealthIssueCommenterOptions {
  repo?: string;
  /** Marker of the alert kind whose open issue should receive the comment. */
  marker: string;
  gh?: GhCommand;
  log?: Pick<Console, "log" | "warn" | "error">;
}

export interface HealthIssueResolverOptions {
  repo?: string;
  runUrl?: string;
  gh?: GhCommand;
  log?: Pick<Console, "log" | "warn" | "error">;
}

/**
 * Attach a follow-up note to the open health issue carrying `marker`.
 *
 * Used when remote recovery fails after the incident issue has been opened
 * (issue #1847): the diagnosis has to land on the incident itself, otherwise
 * an operator or auto-drive only sees a raw SSH error in the workflow log.
 * Failures are logged, not thrown, so a broken notification path never masks
 * the recovery error.
 */
export const createHealthIssueCommenter = (
  options: HealthIssueCommenterOptions,
): ((body: string) => Promise<void>) => {
  const repo = options.repo ?? process.env.GH_REPO ?? "";
  const gh = options.gh ?? defaultGh;
  const log = options.log ?? console;
  return async (body: string): Promise<void> => {
    try {
      const issueNumber = await findOpenIssueWithMarker(
        gh,
        repo,
        options.marker,
      );
      if (issueNumber === undefined) {
        log.warn?.(
          "[WARN] no open health issue found for the recovery diagnosis",
        );
        return;
      }
      await gh([
        "issue",
        "comment",
        String(issueNumber),
        "--repo",
        repo,
        "--body",
        body,
      ]);
      log.log?.(
        `[INFO] commented the recovery diagnosis on health issue #${issueNumber}`,
      );
    } catch (error) {
      log.error?.(
        "[ERROR] failed to comment on the health issue:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
};

/**
 * Close open health issues for the given alert kind. Only issues carrying the
 * stable stream-health marker are touched, so unrelated issues are never
 * closed. Failures are logged, not thrown: a broken close path must not turn a
 * healthy check into an incident.
 */
export const createHealthIssueResolver = (
  options: HealthIssueResolverOptions = {},
): ((kind: HealthAlert["kind"]) => Promise<number[]>) => {
  const repo = options.repo ?? process.env.GH_REPO ?? "";
  const runUrl = resolveRunUrl(options);
  const gh = options.gh ?? defaultGh;
  const log = options.log ?? console;
  return async (kind: HealthAlert["kind"]): Promise<number[]> => {
    const marker = healthIssueMarker(kind);
    const closed: number[] = [];
    try {
      const issueNumbers = await findOpenIssuesWithMarker(gh, repo, marker);
      for (const issueNumber of issueNumbers) {
        const comment = [
          `The stream-health check passed for \`${kind}\`; closing this issue.`,
          runUrl === undefined ? "" : `\nRun: ${runUrl}`,
        ]
          .join("")
          .trim();
        await gh([
          "issue",
          "close",
          String(issueNumber),
          "--repo",
          repo,
          "--comment",
          comment,
        ]);
        closed.push(issueNumber);
        log.log?.(`[INFO] closed resolved health issue #${issueNumber}`);
      }
    } catch (error) {
      log.error?.(
        "[ERROR] failed to close a resolved health issue:",
        error instanceof Error ? error.message : String(error),
      );
    }
    return closed;
  };
};
