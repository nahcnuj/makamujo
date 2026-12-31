import { describe, expect, it } from "bun:test";
import {
  createHealthIssueCommenter,
  createHealthIssueNotifier,
  createHealthIssueResolver,
  formatHealthIssue,
  type GhCommand,
  HEALTH_ISSUE_MARKER_PREFIX,
} from "./healthIssueNotifier";
import type { HealthAlert } from "./healthNotification";

const alert: HealthAlert = {
  kind: "ssh-unreachable",
  summary: "SSH to the streaming host vps.example timed out",
  detail: "CD cannot deploy; check the host console",
  detectedAtMs: Date.UTC(2026, 11, 16, 6, 0, 0),
};

describe("formatHealthIssue", () => {
  it("embeds a stable marker, the detail and the run URL", () => {
    const issue = formatHealthIssue(alert, { runUrl: "https://example/run/1" });
    expect(issue.marker).toContain("ssh-unreachable");
    expect(issue.body).toContain(HEALTH_ISSUE_MARKER_PREFIX);
    expect(issue.body).toContain("CD cannot deploy");
    expect(issue.body).toContain("https://example/run/1");
    expect(issue.title).toContain("ssh-unreachable");
  });
});

describe("createHealthIssueNotifier", () => {
  it("opens one issue for a new alert kind", async () => {
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      return { stdout: '{"number":42}', stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      runUrl: "https://example/run/1",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.slice(0, 3)).toEqual(["issue", "list", "--repo"]);
    expect(calls[1]?.slice(0, 2)).toEqual(["issue", "create"]);
    expect(calls[1]).toContain("bug");
  });

  it("comments on the existing open issue instead of filing a duplicate", async () => {
    const marker = formatHealthIssue(alert).marker;
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([{ number: 7, body: `old\n${marker}` }]),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 3)).toEqual(["issue", "comment", "7"]);
  });

  it("logs a gh failure without throwing", async () => {
    const errors: string[] = [];
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh: async () => {
        throw new Error("gh: not authenticated");
      },
      log: {
        log: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errors.push(args.join(" ")),
      },
    });

    await expect(notifier(alert)).resolves.toBeUndefined();
    expect(errors.join("\n")).toContain("not authenticated");
  });

  it("returns the created issue number for a new alert", async () => {
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") {
        return {
          stdout: "https://github.com/nahcnuj/makamujo/issues/123\n",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    const created = await notifier(alert);

    expect(created).toBe(123);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 2)).toEqual(["issue", "create"]);
  });

  it("returns undefined when commenting on an existing issue", async () => {
    const marker = formatHealthIssue(alert).marker;
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([{ number: 7, body: `old\n${marker}` }]),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    const created = await notifier(alert);

    expect(created).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 3)).toEqual(["issue", "comment", "7"]);
  });

  it("warns and returns undefined when the created issue number cannot be parsed", async () => {
    const warnings: string[] = [];
    const gh: GhCommand = async (args) => {
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") return { stdout: "created\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.join(" ")),
        error: () => {},
      },
    });

    const created = await notifier(alert);

    expect(created).toBeUndefined();
    expect(warnings.join("\n")).toContain("could not determine its number");
  });
});

describe("createHealthIssueCommenter", () => {
  const streamMarker = `${HEALTH_ISSUE_MARKER_PREFIX} stream-unhealthy -->`;

  it("comments on the open issue carrying the alert marker", async () => {
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 9,
              body: `${HEALTH_ISSUE_MARKER_PREFIX} ssh-unreachable -->`,
            },
            { number: 1847, body: `old\n${streamMarker}` },
          ]),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const commenter = createHealthIssueCommenter({
      repo: "nahcnuj/makamujo",
      marker: streamMarker,
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await commenter("Diagnosis: tailnet-policy");

    expect(calls[1]?.slice(0, 3)).toEqual(["issue", "comment", "1847"]);
    expect(calls[1]).toContain("Diagnosis: tailnet-policy");
  });

  it("warns without throwing when no matching open issue exists", async () => {
    const warnings: string[] = [];
    const commenter = createHealthIssueCommenter({
      repo: "nahcnuj/makamujo",
      marker: streamMarker,
      gh: async (args) =>
        args[1] === "list"
          ? { stdout: "[]", stderr: "" }
          : { stdout: "", stderr: "" },
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.join(" ")),
        error: () => {},
      },
    });

    await expect(
      commenter("Diagnosis: tailnet-policy"),
    ).resolves.toBeUndefined();
    expect(warnings.join("\n")).toContain("no open health issue found");
  });

  it("logs a gh failure without throwing", async () => {
    const errors: string[] = [];
    const commenter = createHealthIssueCommenter({
      repo: "nahcnuj/makamujo",
      marker: streamMarker,
      gh: async () => {
        throw new Error("gh: not authenticated");
      },
      log: {
        log: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errors.push(args.join(" ")),
      },
    });

    await expect(
      commenter("Diagnosis: tailnet-policy"),
    ).resolves.toBeUndefined();
    expect(errors.join("\n")).toContain("not authenticated");
  });
});

describe("createHealthIssueResolver", () => {
  it("closes only open health issues carrying the alert marker", async () => {
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 10,
              body: "<!-- makamujo-health-alert: stream-unhealthy -->",
            },
            { number: 11, body: "unrelated issue" },
            {
              number: 12,
              body: "<!-- makamujo-health-alert: stream-unhealthy -->",
            },
            {
              number: 13,
              body: "<!-- makamujo-health-alert: ssh-unreachable -->",
            },
          ]),
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };

    const resolve = createHealthIssueResolver({
      repo: "nahcnuj/makamujo",
      runUrl: "https://example/run/9",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    const closed = await resolve("stream-unhealthy");

    expect(closed).toEqual([10, 12]);
    expect(calls.filter((c) => c[1] === "close").map((c) => c[2])).toEqual([
      "10",
      "12",
    ]);
    const closeCall = calls.find((c) => c[2] === "10");
    expect(closeCall).toContain("--comment");
    expect(closeCall?.join("\n")).toContain("passed for `stream-unhealthy`");
    expect(closeCall?.join("\n")).toContain("https://example/run/9");
  });

  it("does nothing when there is no matching open issue", async () => {
    const calls: string[][] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const resolve = createHealthIssueResolver({
      repo: "nahcnuj/makamujo",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await expect(resolve("service-down")).resolves.toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("logs a gh failure without throwing", async () => {
    const errors: string[] = [];
    const resolve = createHealthIssueResolver({
      repo: "nahcnuj/makamujo",
      gh: async () => {
        throw new Error("gh: not authenticated");
      },
      log: {
        log: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errors.push(args.join(" ")),
      },
    });

    await expect(resolve("ssh-unreachable")).resolves.toEqual([]);
    expect(errors.join("\n")).toContain("not authenticated");
  });
});
