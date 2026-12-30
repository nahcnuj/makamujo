#!/usr/bin/env bun
/**
 * One-shot recovery for a delivered stream the in-process watchdog cannot
 * heal. The health workflow calls this only after it has opened a fresh
 * incident issue, so a single outage gets at most one restart attempt from
 * outside while the watchdog keeps its own ladder running on the host.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createRemoteStreamRecovery,
  DELIVERED_STREAM_RECOVERY_SERVICES,
  type DeliveredStreamEvidence,
  defaultSshKeyPath,
  formatRemoteRecoveryDiagnosis,
  shouldRecoverDeliveredStream,
} from "../composition/streamRecovery";
import { readTailnetPeerStatus } from "../composition/tailnetPeer";
import {
  createHealthIssueCommenter,
  HEALTH_ISSUE_MARKER_PREFIX,
} from "../lib/application/healthIssueNotifier";

const env = process.env;
const resultPath = join(process.cwd(), "stream-check-result.json");

const readEvidence = (): DeliveredStreamEvidence | undefined => {
  if (!existsSync(resultPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(resultPath, "utf8")) as {
      details?: DeliveredStreamEvidence;
    };
    return parsed.details;
  } catch {
    return undefined;
  }
};

const evidence = readEvidence();
if (evidence === undefined || !shouldRecoverDeliveredStream(evidence)) {
  console.log(
    "[INFO] the stream check did not measure a live, unhealthy picture; no external recovery",
  );
  process.exit(0);
}

const host = env.VPS_SSH_HOST;
if (host === undefined || host.trim().length === 0) {
  console.error(
    "[ERROR] VPS_SSH_HOST is not set; cannot restart the broadcast stack",
  );
  process.exit(1);
}

// The health issue carries the FPS/audio evidence; the workflow log here
// carries the recovery trail (which units were touched, in which order).
console.log(
  `[INFO] restarting the delivered broadcast stack over SSH: ${DELIVERED_STREAM_RECOVERY_SERVICES.join(" -> ")}`,
);

const recover = createRemoteStreamRecovery({
  host,
  user: env.VPS_SSH_USER,
  keyPath: env.VPS_SSH_KEY_PATH ?? defaultSshKeyPath(),
});
try {
  await recover();
  console.log("[INFO] the delivered broadcast stack was restarted");
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(
    "[ERROR] failed to restart the delivered broadcast stack:",
    message,
  );
  // The incident issue is created before recovery runs, so a blocked SSH
  // recovery has to attach its diagnosis to that issue (issue #1847).
  const diagnosis = formatRemoteRecoveryDiagnosis(
    error,
    readTailnetPeerStatus(env, host, undefined, console),
  );
  if (diagnosis !== undefined) {
    console.error(`[ERROR] ${diagnosis}`);
    const commenter = createHealthIssueCommenter({
      marker: `${HEALTH_ISSUE_MARKER_PREFIX} stream-unhealthy -->`,
    });
    await commenter(
      [
        "Remote recovery could not restart the delivered broadcast stack.",
        "",
        "```text",
        diagnosis,
        "```",
        "",
        "Tailnet / SSH access has to be fixed before the next 15-minute health check can recover this stream.",
      ].join("\n"),
    );
  }
  process.exitCode = 1;
}
