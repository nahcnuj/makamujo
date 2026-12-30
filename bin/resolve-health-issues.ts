#!/usr/bin/env bun
/**
 * Close open stream-health incident issues when the corresponding check passes.
 * Only issues carrying the stable stream-health marker are touched.
 */
import { createHealthIssueResolver } from "../lib/application/healthIssueNotifier";
import type { HealthAlertKind } from "../lib/application/healthNotification";

const kinds = (process.env.HEALTH_RESOLVE_KINDS ?? "")
  .split(",")
  .map((value) => value.trim())
  .filter((value): value is HealthAlertKind => value.length > 0);

if (kinds.length === 0) {
  console.error("[ERROR] HEALTH_RESOLVE_KINDS is not set; nothing to resolve");
  process.exit(1);
}

const resolve = createHealthIssueResolver({ repo: process.env.GH_REPO });
for (const kind of kinds) {
  await resolve(kind);
}
