import { describe, expect, it } from "bun:test";
import {
  createHealthIssueNotifier,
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

  it("dispatches auto-drive for a newly created issue", async () => {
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
      autoDriveWorkflow: "auto-drive.yml",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await notifier(alert);

    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual([
      "workflow",
      "run",
      "auto-drive.yml",
      "--repo",
      "nahcnuj/makamujo",
      "-f",
      "number=123",
    ]);
  });

  it("does not dispatch auto-drive when commenting on an existing issue", async () => {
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
      autoDriveWorkflow: "auto-drive.yml",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls.some((call) => call[0] === "workflow")).toBe(false);
  });

  it("warns and skips dispatch when the created issue number cannot be parsed", async () => {
    const calls: string[][] = [];
    const warnings: string[] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") return { stdout: "created\n", stderr: "" };
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      autoDriveWorkflow: "auto-drive.yml",
      gh,
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.join(" ")),
        error: () => {},
      },
    });

    await notifier(alert);

    expect(calls.some((call) => call[0] === "workflow")).toBe(false);
    expect(warnings.join("\n")).toContain("could not determine its number");
  });

  it("logs a dispatch failure without throwing", async () => {
    const errors: string[] = [];
    const gh: GhCommand = async (args) => {
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") {
        return { stdout: "https://github.com/x/y/issues/9\n", stderr: "" };
      }
      if (args[0] === "workflow") throw new Error("dispatch denied");
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      autoDriveWorkflow: "auto-drive.yml",
      gh,
      log: {
        log: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errors.push(args.join(" ")),
      },
    });

    await expect(notifier(alert)).resolves.toBeUndefined();
    expect(errors.join("\n")).toContain("dispatch denied");
  });
});
