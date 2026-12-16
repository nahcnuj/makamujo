import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type AnomalyAlertState,
  createAnomalyAlertState,
} from "../domain/broadcasting/AnomalyAlertPolicy";

export const ANOMALY_ALERT_STATE_BASENAME = "anomaly-alert-state.json";

const toPositiveNumber = (value: unknown): number | undefined => {
  if (typeof value !== "number") return undefined;
  if (!Number.isFinite(value)) return undefined;
  return value > 0 ? value : undefined;
};

/** Coerce arbitrary parsed JSON into a usable alert state (corrupt → fresh). */
export const parseAnomalyAlertState = (raw: unknown): AnomalyAlertState => {
  const record =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>)
      : undefined;
  return {
    sinceMs: toPositiveNumber(record?.sinceMs),
    lastAlertAtMs: toPositiveNumber(record?.lastAlertAtMs),
  };
};

export const loadAnomalyAlertState = (filePath: string): AnomalyAlertState => {
  if (!existsSync(filePath)) return createAnomalyAlertState();
  try {
    return parseAnomalyAlertState(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return createAnomalyAlertState();
  }
};

/**
 * Atomic replace: the server is killed on a cron every 11 minutes, so a plain
 * write could leave a half-written file and reset the alert anchor at exactly
 * the wrong moment.
 */
export const saveAnomalyAlertState = (
  filePath: string,
  state: AnomalyAlertState,
): void => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tempPath, filePath);
  } catch {
    try {
      unlinkSync(tempPath);
    } catch {
      // Best effort: the temp file may never have been created.
    }
  }
};
