import { describe, expect, it } from "bun:test";
import {
  createWebhookNotifier,
  formatHealthAlert,
  HEALTH_ALERT_MARKER,
  type HealthAlert,
  resolveWebhookUrl,
} from "./healthNotification";

const alert: HealthAlert = {
  kind: "prolonged-static",
  summary: "the delivered picture stayed on a static menu for 8m",
  detail: "no game progress after the deepest recovery rung",
  detectedAtMs: Date.UTC(2026, 11, 16, 6, 0, 0),
};

const makeLog = () => ({
  error: (..._args: unknown[]) => {},
  warn: (..._args: unknown[]) => {},
});

describe("formatHealthAlert", () => {
  it("includes a stable marker, kind and a single-line summary", () => {
    const formatted = formatHealthAlert(alert);
    expect(formatted).toContain(HEALTH_ALERT_MARKER);
    expect(formatted).toContain("prolonged-static");
    expect(formatted).toContain("static menu");
    expect(formatted).not.toContain("\n");
  });
});

describe("createWebhookNotifier", () => {
  it("logs the alert to the journal when no webhook is configured", async () => {
    const errors: string[] = [];
    const notifier = createWebhookNotifier({
      log: {
        error: (...args: unknown[]) => errors.push(String(args[0])),
      },
      post: () => {
        throw new Error("must not POST without a webhook");
      },
    });

    await notifier(alert);

    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(HEALTH_ALERT_MARKER);
  });

  it("ignores a webhook URL outside the supported origins", async () => {
    const requests: Array<{ url: string }> = [];
    const post = async (url: string) => {
      requests.push({ url });
      return { ok: true, status: 200 };
    };
    const notifier = createWebhookNotifier({
      url: "https://example.invalid/hook",
      post,
      log: makeLog(),
    });

    await notifier(alert);

    expect(requests).toHaveLength(0);
  });

  it("posts the alert payload to the configured webhook", async () => {
    const requests: Array<{ url: string; init: RequestInit }> = [];
    const post = async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return { ok: true, status: 200 };
    };
    const notifier = createWebhookNotifier({
      url: "https://hooks.slack.com/services/T000/B000/xxx",
      post,
      log: makeLog(),
    });

    await notifier(alert);

    expect(requests).toHaveLength(1);
    expect(requests[0]?.url).toBe(
      "https://hooks.slack.com/services/T000/B000/xxx",
    );
    const body = JSON.parse(String(requests[0]?.init.body)) as Record<
      string,
      unknown
    >;
    expect(body.kind).toBe("prolonged-static");
    expect(body.summary).toBe(alert.summary);
    expect(body.detail).toBe(alert.detail);
    expect(body.text).toContain(HEALTH_ALERT_MARKER);
  });

  it("does not throw when the webhook rejects or the network fails", async () => {
    const warnings: string[] = [];
    const log = {
      error: (..._args: unknown[]) => {},
      warn: (...args: unknown[]) => warnings.push(args.join(" ")),
    };
    const rejecting = createWebhookNotifier({
      url: "https://hooks.slack.com/services/T000/B000/xxx",
      post: async () => ({ ok: false, status: 503 }),
      log,
    });
    await rejecting(alert);
    expect(warnings.join("\n")).toContain("503");

    const failing = createWebhookNotifier({
      url: "https://hooks.slack.com/services/T000/B000/xxx",
      post: async () => {
        throw new Error("ECONNRESET");
      },
      log,
    });
    await failing(alert);
    expect(warnings.join("\n")).toContain("ECONNRESET");
  });
});

describe("resolveWebhookUrl", () => {
  it("accepts Discord and Slack incoming webhook URLs", () => {
    expect(resolveWebhookUrl("https://discord.com/api/webhooks/123/abc")).toBe(
      "https://discord.com/api/webhooks/123/abc",
    );
    expect(
      resolveWebhookUrl("https://hooks.slack.com/services/T000/B000/xxx"),
    ).toBe("https://hooks.slack.com/services/T000/B000/xxx");
  });

  it("rejects unsafe or unsupported webhook URLs", () => {
    expect(resolveWebhookUrl(undefined)).toBeUndefined();
    expect(resolveWebhookUrl("   ")).toBeUndefined();
    expect(resolveWebhookUrl("not a url")).toBeUndefined();
    expect(
      resolveWebhookUrl("http://discord.com/api/webhooks/1/a"),
    ).toBeUndefined();
    expect(resolveWebhookUrl("https://example.invalid/hook")).toBeUndefined();
    expect(
      resolveWebhookUrl("https://user:pass@discord.com/api/webhooks/1/a"),
    ).toBeUndefined();
    expect(
      resolveWebhookUrl("https://discord.com/api/webhooks/1/a?x=1"),
    ).toBeUndefined();
    expect(
      resolveWebhookUrl("https://discord.com/api/webhooks/1/a#frag"),
    ).toBeUndefined();
  });
});
