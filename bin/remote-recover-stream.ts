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
  shouldRecoverDeliveredStream,
} from "../composition/streamRecovery";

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
  console.error(
    "[ERROR] failed to restart the delivered broadcast stack:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
