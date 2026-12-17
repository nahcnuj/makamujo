#!/usr/bin/env bun
/**
 * Turn the existing `scripts/check-stream.ts` result into a deduplicated human
 * notification. `check-stream.ts` itself is untouched (owner contract #807);
 * this only reports what it already measured, including silence detection.
 */
import { existsSync, readFileSync } from "node:fs";
import { appendFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { createHealthIssueNotifier } from "../lib/application/healthIssueNotifier";
import {
  createWebhookNotifier,
  type HealthAlert,
} from "../lib/application/healthNotification";

const env = process.env;
const resultPath = "stream-check-result.json";

interface StreamCheckResult {
  timestampJst?: string;
  phenomena?: string[];
  details?: Record<string, unknown>;
}

const readResult = (): StreamCheckResult => {
  if (!existsSync(resultPath)) return {};
  try {
    return JSON.parse(readFileSync(resultPath, "utf8")) as StreamCheckResult;
  } catch {
    return {};
  }
};

const result = readResult();
const phenomena = (result.phenomena ?? []).filter(
  (value): value is string => typeof value === "string",
);
const alert: HealthAlert = {
  kind: "stream-unhealthy",
  summary: `delivered stream is unhealthy: ${phenomena.join("; ") || "see check-stream result"}`,
  detail: [
    `Checked at: ${result.timestampJst ?? "unknown"}`,
    `Phenomena: ${phenomena.join("; ") || "unknown"}`,
    `Details: ${JSON.stringify(result.details ?? {}, null, 2)}`,
  ].join("\n"),
  detectedAtMs: Date.now(),
};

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

await webhook(alert);
await issue(alert);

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
