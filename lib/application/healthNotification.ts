/**
 * Human-facing notification path for prolonged broadcast incidents.
 *
 * The freeze watchdog previously only wrote `[ERROR]` to the journal. That is
 * invisible when nobody is watching the host, which is how the 2026-12-16
 * menu-static incident stayed unnoticed for hours. A notifier is injected into
 * the watchdog and into the scheduled remote check so tests can replace the
 * network with a double; production posts to an incoming webhook when one is
 * configured and always leaves a journal marker as a fallback.
 */

export type HealthAlertKind =
  | "prolonged-static"
  | "unrecovered-freeze"
  | "ssh-unreachable"
  | "service-down"
<<<<<<< HEAD
  | "stream-unhealthy"
  | "program-operation";
=======
  | "stream-unhealthy";
>>>>>>> origin/main

export interface HealthAlert {
  kind: HealthAlertKind;
  /** One-line summary used as the webhook / journal headline. */
  summary: string;
  /** Multi-line detail (host, duration, commands to run, ...). */
  detail: string;
  detectedAtMs: number;
}

export interface HealthNotifierLog {
  error: (...args: unknown[]) => void;
  warn?: (...args: unknown[]) => void;
}

/** Minimal HTTP port so tests do not have to fake the whole `fetch` global. */
export type HttpPost = (
  url: string,
  init: RequestInit,
) => Promise<{ ok: boolean; status: number }>;

export interface WebhookNotifierOptions {
  /** Incoming Discord / Slack webhook URL. Empty means journal-only (still a human-facing marker). */
  url?: string;
  /** HTTP port. Injected so tests never touch the network. */
  post?: HttpPost;
  /** Bound the real HTTP call so a hung webhook cannot stall the watchdog. */
  timeoutMs?: number;
  log?: HealthNotifierLog;
}

export type HealthNotifier = (alert: HealthAlert) => Promise<void>;

/** Stable marker so a human / auto-drive can find the alert in a webhook or journal. */
export const HEALTH_ALERT_MARKER = "[HEALTH-ALERT]";

/** Format an alert as one searchable line for logs and webhooks. */
export const formatHealthAlert = (alert: HealthAlert): string =>
  `${HEALTH_ALERT_MARKER} ${alert.kind} ${alert.summary} ${alert.detail.replace(/\s+/g, " ").trim()}`.trim();

const getWebhookBaseUrl = (host: string): string | undefined => {
  switch (host) {
    case "discord.com":
      return "https://discord.com";
    case "canary.discord.com":
      return "https://canary.discord.com";
    case "hooks.slack.com":
      return "https://hooks.slack.com";
    default:
      return undefined;
  }
};

/**
 * Restrict the configured webhook URL to the Discord / Slack incoming webhook
 * origins and rebuild the URL from the fixed origin plus encoded path
 * segments. CodeQL treats an environment-provided URL as user input, so the
 * host must not be taken from it.
 */
export const resolveWebhookUrl = (
  raw: string | undefined,
): string | undefined => {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:") return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  const base = getWebhookBaseUrl(parsed.hostname.toLowerCase());
  if (base === undefined) return undefined;
  const pathSegments = parsed.pathname
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment));
  if (pathSegments.length === 0) return undefined;
  return `${base}/${pathSegments.join("/")}`;
};

/**
 * Build a notifier that posts to an incoming webhook (Discord/Slack style) and
 * always logs the alert. Notification failures are reported but never thrown:
 * losing an alert must not stop the watchdog or the health-check job.
 */
export const createWebhookNotifier = (
  options: WebhookNotifierOptions = {},
): HealthNotifier => {
  const log = options.log ?? console;
  const post: HttpPost =
    options.post ??
    (async (url, init) => {
      const response = await globalThis.fetch(url, init);
      return { ok: response.ok, status: response.status };
    });
  const url = resolveWebhookUrl(options.url);
  return async (alert: HealthAlert): Promise<void> => {
    const line = formatHealthAlert(alert);
    log.error(line);
    if (url === undefined) return;
    try {
      const response = await post(url, {
        method: "POST",
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: line,
          kind: alert.kind,
          summary: alert.summary,
          detail: alert.detail,
          detectedAt: new Date(alert.detectedAtMs).toISOString(),
        }),
      });
      if (!response.ok) {
        log.warn?.(
          `[WARN] health alert webhook rejected the notification (${response.status})`,
        );
      }
    } catch (error) {
      log.warn?.(
        "[WARN] failed to send the health alert webhook:",
        error instanceof Error ? error.message : String(error),
      );
    }
  };
};
