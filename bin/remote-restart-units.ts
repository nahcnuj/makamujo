#!/usr/bin/env bun
/**
 * Restart specific systemd units on the streaming host over SSH. Used by the
 * remote health workflow when SSH is reachable but app units are inactive.
 */
import {
  createRemoteStreamRecovery,
  defaultSshKeyPath,
} from "../composition/streamRecovery";

const env = process.env;
const host = env.VPS_SSH_HOST;
if (host === undefined || host.trim().length === 0) {
  console.error("[ERROR] VPS_SSH_HOST is not set; cannot restart services");
  process.exit(1);
}

const raw = env.REMOTE_RECOVERY_SERVICES ?? "";
const ALLOWED = new Set([
  "makamujo-screen.service",
  "makamujo-browser.service",
  "makamujo-obs.service",
  "makamujo-xvfb.service",
]);
const services = raw
  .split(",")
  .map((s) => s.trim())
  .filter((s) => s.length > 0 && ALLOWED.has(s));

if (services.length === 0) {
  console.log("[INFO] no inactive services to restart");
  process.exit(0);
}

console.log(
  `[INFO] restarting inactive services over SSH: ${services.join(", ")}`,
);

const recover = createRemoteStreamRecovery({
  host,
  user: env.VPS_SSH_USER,
  keyPath: env.VPS_SSH_KEY_PATH ?? defaultSshKeyPath(),
  services,
});

try {
  await recover();
  console.log("[INFO] inactive services were restarted");
} catch (error) {
  console.error(
    "[ERROR] failed to restart inactive services:",
    error instanceof Error ? error.message : String(error),
  );
  process.exitCode = 1;
}
