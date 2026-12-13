import { describe, expect, test } from "bun:test";
import { SUPPORT_ANNOUNCEMENT_TTL_MS } from "../domain/comments/SupportAnnouncement";
import { AgentSession } from "./AgentSession";

describe("AgentSession stream baseline", () => {
  test("exposes the default baseline before any activity", () => {
    const session = new AgentSession();
    expect(session.toStreamBaseline()).toEqual({
      previousStreamCommentCount: 0,
      currentProgramUrl: undefined,
      currentProgramLatestCommentNo: 0,
    });
  });

  test("restoreStreamBaseline seeds comment tracking fields", () => {
    const session = new AgentSession();
    session.restoreStreamBaseline({
      previousStreamCommentCount: 538,
      currentProgramUrl: "https://live.example/watch/lv1",
      currentProgramLatestCommentNo: 540,
    });

    expect(session.previousStreamCommentCount).toBe(538);
    expect(session.currentProgramUrl).toBe("https://live.example/watch/lv1");
    expect(session.currentProgramLatestCommentNo).toBe(540);
    expect(session.toStreamBaseline()).toEqual({
      previousStreamCommentCount: 538,
      currentProgramUrl: "https://live.example/watch/lv1",
      currentProgramLatestCommentNo: 540,
    });
  });

  test("clearing the program url is reflected by the baseline", () => {
    const session = new AgentSession();
    session.restoreStreamBaseline({
      previousStreamCommentCount: 1,
      currentProgramUrl: "https://live.example/watch/lv1",
      currentProgramLatestCommentNo: 2,
    });
    session.currentProgramUrl = undefined;

    expect(session.toStreamBaseline().currentProgramUrl).toBeUndefined();
  });

  test("restores lastCommentAt from a Date", () => {
    const session = new AgentSession();
    // コメント受信時刻（永続化前後の同一インスタント）
    const receivedAt = new Date(2023, 10, 14, 22, 13, 20, 0);
    session.restoreStreamBaseline({
      previousStreamCommentCount: 0,
      currentProgramLatestCommentNo: 0,
      lastCommentAt: receivedAt,
    });

    expect(session.lastCommentAt).toEqual(receivedAt);
    expect(session.toStreamBaseline().lastCommentAt).toEqual(receivedAt);
  });
});

describe("AgentSession support announcements", () => {
  test("records newest first with stable ids", () => {
    const session = new AgentSession();
    const ad = session.recordSupportAnnouncement({
      kind: "ad",
      name: "スポンサーA",
      anonymous: false,
      at: 1,
    });
    const gift = session.recordSupportAnnouncement({
      kind: "gift",
      name: "花子",
      anonymous: false,
      at: 2,
    });

    expect([ad.id, gift.id]).toEqual(["support-1", "support-2"]);
    expect(session.supportAnnouncements.map((item) => item.kind)).toEqual([
      "gift",
      "ad",
    ]);
  });

  test("clears announcements without reusing old ids", () => {
    const session = new AgentSession();
    session.recordSupportAnnouncement({
      kind: "gift",
      name: "花子",
      anonymous: false,
    });

    session.clearSupportAnnouncements();

    expect(session.supportAnnouncements).toEqual([]);
    expect(
      session.recordSupportAnnouncement({
        kind: "ad",
        name: "スポンサーA",
        anonymous: false,
      }).id,
    ).toBe("support-2");
  });

  test("drops announcements that are older than the display TTL", () => {
    const session = new AgentSession();
    session.recordSupportAnnouncement({
      kind: "gift",
      name: "花子",
      anonymous: false,
      at: 1_000,
    });
    session.recordSupportAnnouncement({
      kind: "gift",
      name: "太郎",
      anonymous: false,
      at: 1_000 + SUPPORT_ANNOUNCEMENT_TTL_MS + 1,
    });

    expect(session.supportAnnouncements.map((item) => item.name)).toEqual([
      "太郎",
    ]);
  });
});
