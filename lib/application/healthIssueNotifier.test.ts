import { describe, expect, it } from "bun:test";
import {
  createHealthIssueNotifier,
  formatHealthIssue,
  type GhCommand,
  HEALTH_ISSUE_MARKER_PREFIX,
  parseIssueNumberFromUrl,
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

describe("parseIssueNumberFromUrl", () => {
  it("extracts the issue number from a GitHub issue URL", () => {
    expect(
      parseIssueNumberFromUrl(
        "https://github.com/nahcnuj/makamujo/issues/1802",
      ),
    ).toBe(1802);
    expect(
      parseIssueNumberFromUrl(
        "https://github.com/nahcnuj/makamujo/issues/1802\n",
      ),
    ).toBe(1802);
  });

  it("returns undefined when no issue number is present", () => {
    expect(parseIssueNumberFromUrl("")).toBeUndefined();
    expect(parseIssueNumberFromUrl("not-a-url")).toBeUndefined();
  });
});

describe("createHealthIssueNotifier", () => {
  it("opens one issue for a new alert kind and reports its number", async () => {
    const calls: string[][] = [];
    const created: number[] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") {
        return {
          stdout: "https://github.com/nahcnuj/makamujo/issues/42\n",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      runUrl: "https://example/run/1",
      gh,
      log: { log: () => {}, warn: () => {}, error: () => {} },
      onIssueCreated: (n) => {
        created.push(n);
      },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls[0]?.slice(0, 3)).toEqual(["issue", "list", "--repo"]);
    expect(calls[1]?.slice(0, 2)).toEqual(["issue", "create"]);
    expect(calls[1]).toContain("bug");
    expect(created).toEqual([42]);
  });

  it("comments on the existing open issue instead of filing a duplicate", async () => {
    const marker = formatHealthIssue(alert).marker;
    const calls: string[][] = [];
    const created: number[] = [];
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
      onIssueCreated: (n) => {
        created.push(n);
      },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 3)).toEqual(["issue", "comment", "7"]);
    expect(created).toEqual([]);
  });

  it("does not report a created issue when the number cannot be parsed", async () => {
    const calls: string[][] = [];
    const warnings: string[] = [];
    const created: number[] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      return { stdout: "unexpected output", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: {
        log: () => {},
        warn: (...args: unknown[]) => warnings.push(args.join(" ")),
        error: () => {},
      },
      onIssueCreated: (n) => {
        created.push(n);
      },
    });

    await notifier(alert);

    expect(calls).toHaveLength(2);
    expect(calls[1]?.slice(0, 2)).toEqual(["issue", "create"]);
    expect(created).toEqual([]);
    expect(warnings.join("\n")).toContain("skipping auto-drive dispatch");
  });

  it("logs an onIssueCreated failure without throwing", async () => {
    const calls: string[][] = [];
    const errors: string[] = [];
    const gh: GhCommand = async (args) => {
      calls.push([...args]);
      if (args[1] === "list") return { stdout: "[]", stderr: "" };
      if (args[1] === "create") {
        return {
          stdout: "https://github.com/nahcnuj/makamujo/issues/42\n",
          stderr: "",
        };
      }
      return { stdout: "", stderr: "" };
    };
    const notifier = createHealthIssueNotifier({
      repo: "nahcnuj/makamujo",
      gh,
      log: {
        log: () => {},
        warn: () => {},
        error: (...args: unknown[]) => errors.push(args.join(" ")),
      },
      onIssueCreated: () => {
        throw new Error("handler failed");
      },
    });

    await expect(notifier(alert)).resolves.toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(errors.join("\n")).toContain(
      "failed to handle newly created health issue",
    );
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
});
