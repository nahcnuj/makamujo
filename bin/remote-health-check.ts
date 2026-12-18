#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
/**
 * Entry point for the scheduled remote health workflow. External commands
 * (ssh / gh / the webhook) live behind the ports of the composition and
 * application modules; this file is only the production wiring.
 */
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  createSshProbe,
  runRemoteHealthCheck,
} from "../composition/remoteHealthCheck";
import { parseTailnetPeer } from "../composition/sshFailureDiagnosis";
import { createHealthIssueNotifier } from "../lib/application/healthIssueNotifier";
import {
  createWebhookNotifier,
  type HealthAlert,
} from "../lib/application/healthNotification";

const env = process.env;
const host = env.VPS_SSH_HOST;
if (host === undefined || host.trim().length === 0) {
  console.error(
    "[ERROR] VPS_SSH_HOST is not set; cannot probe the streaming host",
  );
  process.exit(1);
}

const probe = createSshProbe({
  host,
  user: env.VPS_SSH_USER?.trim() || "root",
  keyPath: env.VPS_SSH_KEY_PATH ?? join(homedir(), ".ssh", "id_deploy"),
});
const webhook = createWebhookNotifier({ url: env.MAKAMUJO_HEALTH_WEBHOOK_URL });
const issue = createHealthIssueNotifier({
  repo: env.GH_REPO,
  runUrl:
    env.GITHUB_SERVER_URL !== undefined && env.GITHUB_RUN_ID !== undefined
      ? `${env.GITHUB_SERVER_URL}/${env.GH_REPO ?? ""}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined,
});
let createdIssueNumber: number | undefined;
const notify = async (alert: HealthAlert): Promise<void> => {
  await webhook(alert);
  const number = await issue(alert);
  if (number !== undefined) {
    createdIssueNumber = number;
  }
};

const resolvePathUnderRunnerTemp = (
  raw: string | undefined,
): string | undefined => {
  if (raw === undefined || raw.trim().length === 0) return undefined;
  const base = env.RUNNER_TEMP;
  if (base === undefined || base.trim().length === 0) return undefined;
  const root = resolve(base);
  const resolved = resolve(root, raw);
  const rel = relative(root, resolved);
  if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel)) {
    return undefined;
  }
  return resolved;
};

const readTailnetPeer = () => {
  const path = resolvePathUnderRunnerTemp(env.TAILNET_STATUS_PATH);
  if (path === undefined) return undefined;
  try {
    return parseTailnetPeer(readFileSync(path, "utf8"), host);
  } catch (error) {
    console.warn(
      "[WARN] could not read the tailnet peer state:",
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
};

const result = await runRemoteHealthCheck({
  probe,
  notify,
  host,
  tailnetPeer: readTailnetPeer(),
  attempts: Number.parseInt(env.REMOTE_HEALTH_ATTEMPTS ?? "3", 10) || 3,
  retryDelayMs:
    Number.parseInt(env.REMOTE_HEALTH_RETRY_MS ?? "5000", 10) || 5_000,
});

const resolveGithubOutputPath = (
  raw: string | undefined,
): string | undefined => {
  if (raw === undefined) return undefined;
  const base = env.RUNNER_TEMP;
  if (base === undefined) return undefined;
  const baseResolved = resolve(base);
  const resolved = resolve(raw);
  if (!resolved.startsWith(`${baseResolved}${sep}`)) {
    return undefined;
  }
  return resolved;
};

const outputPath = resolveGithubOutputPath(env.GITHUB_OUTPUT);
if (outputPath !== undefined) {
  const lines: string[] = [];
  if (createdIssueNumber !== undefined) {
    lines.push(`issue_number=${createdIssueNumber}`);
  }
  if (result.kind !== undefined) {
    lines.push(`kind=${result.kind}`);
  }
  if ((result.lastResult?.inactiveServices.length ?? 0) > 0) {
    lines.push(
      `inactive_services=${(result.lastResult?.inactiveServices ?? []).join(",")}`,
    );
  }
  if (lines.length > 0) {
    appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
  }
}

process.exitCode = result.ok ? 0 : 1;
