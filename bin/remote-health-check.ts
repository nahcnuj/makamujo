#!/usr/bin/env bun
/**
 * Entry point for the scheduled remote health workflow. External commands
 * (ssh / gh / the webhook) live behind the ports of the composition and
 * application modules; this file is only the production wiring.
 */
import { appendFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import {
  createSshProbe,
  runRemoteHealthCheck,
} from "../composition/remoteHealthCheck";
import { createHealthIssueNotifier } from "../lib/application/healthIssueNotifier";
import {
  createWebhookNotifier,
  type HealthAlert,
  type HealthNotifier,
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
let createdIssueNumber: number | undefined;
const issue = createHealthIssueNotifier({
  repo: env.GH_REPO,
  runUrl:
    env.GITHUB_SERVER_URL !== undefined && env.GITHUB_RUN_ID !== undefined
      ? `${env.GITHUB_SERVER_URL}/${env.GH_REPO ?? ""}/actions/runs/${env.GITHUB_RUN_ID}`
      : undefined,
  onIssueCreated: (issueNumber) => {
    createdIssueNumber = issueNumber;
  },
});
const notify: HealthNotifier = async (alert: HealthAlert): Promise<void> => {
  await webhook(alert);
  await issue(alert);
};

const result = await runRemoteHealthCheck({
  probe,
  notify,
  host,
  attempts: Number.parseInt(env.REMOTE_HEALTH_ATTEMPTS ?? "3", 10) || 3,
  retryDelayMs:
    Number.parseInt(env.REMOTE_HEALTH_RETRY_MS ?? "5000", 10) || 5_000,
});

if (createdIssueNumber !== undefined) {
  const output = env.GITHUB_OUTPUT;
  const runnerTemp = env.RUNNER_TEMP;
  if (output !== undefined && output.length > 0) {
    const resolvedOutput = resolve(output);
    const resolvedTemp = runnerTemp ? resolve(runnerTemp) : undefined;
    if (
      resolvedTemp !== undefined &&
      (resolvedOutput === resolvedTemp ||
        resolvedOutput.startsWith(`${resolvedTemp}${sep}`))
    ) {
      await appendFile(
        resolvedOutput,
        `created_issue_number=${createdIssueNumber}\n`,
      );
    } else {
      console.warn(
        "[WARN] refusing to write GITHUB_OUTPUT outside RUNNER_TEMP",
      );
    }
  }
  console.log(`[INFO] health issue created: #${createdIssueNumber}`);
}

process.exitCode = result.ok ? 0 : 1;
