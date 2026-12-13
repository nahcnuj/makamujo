import { describe, expect, it } from "bun:test";
import {
  appendSupportAnnouncement,
  createSupportAnnouncement,
  formatSupportHeadline,
  formatSupportSupporterLabel,
  isSupportAnnouncementVisible,
  SUPPORT_ANNOUNCEMENT_LIMIT,
  SUPPORT_ANNOUNCEMENT_TTL_MS,
  supportIcon,
  supportKindLabel,
} from "./SupportAnnouncement";

describe("createSupportAnnouncement", () => {
  it("builds a named ad announcement with the same speech as the caption", () => {
    const announcement = createSupportAnnouncement({
      id: "support-1",
      kind: "ad",
      name: "スポンサーA",
      anonymous: false,
      at: 100,
    });

    expect(announcement).toMatchObject({
      id: "support-1",
      kind: "ad",
      kindLabel: "広告",
      supporterLabel: "スポンサーAさん",
      anonymous: false,
      name: "スポンサーA",
      speech: "スポンサーAさん、広告ありがとうございます！",
      at: 100,
    });
    expect(formatSupportHeadline(announcement)).toBe("スポンサーAさんから広告");
  });

  it("builds a named gift announcement", () => {
    const announcement = createSupportAnnouncement({
      id: "support-2",
      kind: "gift",
      name: "花子",
      anonymous: false,
      at: 200,
    });

    expect(announcement.kindLabel).toBe("ギフト");
    expect(announcement.supporterLabel).toBe("花子さん");
    expect(announcement.speech).toBe("花子さん、ギフトありがとうございます！");
  });

  it("keeps the gift name for a named gift and shows it in the headline", () => {
    const announcement = createSupportAnnouncement({
      id: "support-gift-named",
      kind: "gift",
      name: "RUGGER",
      giftName: "お祭り提灯ガチャ子（10pt）",
      anonymous: false,
      at: 250,
    });

    expect(announcement.giftName).toBe("お祭り提灯ガチャ子（10pt）");
    expect(announcement.name).toBe("RUGGER");
    expect(formatSupportHeadline(announcement)).toBe(
      "RUGGERさんからギフト「お祭り提灯ガチャ子（10pt）」",
    );
  });

  it("drops the gift name when the gift is anonymous", () => {
    const announcement = createSupportAnnouncement({
      id: "support-gift-anon",
      kind: "gift",
      name: "秘密のギフト",
      giftName: "秘密のギフト名",
      anonymous: true,
      at: 260,
    });

    expect(announcement.anonymous).toBe(true);
    expect(announcement.giftName).toBeUndefined();
    expect(JSON.stringify(announcement)).not.toContain("秘密のギフト名");
  });

  it("never keeps an anonymous supporter's name", () => {
    for (const kind of ["ad", "gift"] as const) {
      const announcement = createSupportAnnouncement({
        id: `support-${kind}`,
        kind,
        name: "秘密の名前",
        anonymous: true,
        at: 300,
      });

      expect(announcement.anonymous).toBe(true);
      expect(announcement.supporterLabel).toBe("匿名");
      expect("name" in announcement).toBe(false);
      expect(JSON.stringify(announcement)).not.toContain("秘密の名前");
      expect(announcement.speech).toBe(
        kind === "ad"
          ? "広告ありがとうございます！"
          : "ギフトありがとうございます！",
      );
    }
  });

  it("treats a blank or missing name as anonymous", () => {
    expect(
      createSupportAnnouncement({
        id: "support-3",
        kind: "gift",
        name: "   ",
        anonymous: false,
        at: 400,
      }),
    ).toMatchObject({
      anonymous: true,
      supporterLabel: "匿名",
      speech: "ギフトありがとうございます！",
    });
    expect(
      createSupportAnnouncement({
        id: "support-4",
        kind: "ad",
        anonymous: false,
        at: 500,
      }).speech,
    ).toBe("広告ありがとうございます！");
  });
});

describe("support presentation helpers", () => {
  it("labels the two support kinds and their icons", () => {
    expect(supportKindLabel("ad")).toBe("広告");
    expect(supportKindLabel("gift")).toBe("ギフト");
    expect(supportIcon("ad")).toBe("📣");
    expect(supportIcon("gift")).toBe("🎁");
  });

  it("uses a neutral label for anonymous supporters", () => {
    expect(formatSupportSupporterLabel("花子", false)).toBe("花子さん");
    expect(formatSupportSupporterLabel("花子", true)).toBe("匿名");
    expect(formatSupportSupporterLabel(undefined, false)).toBe("匿名");
  });
});

describe("support announcement visibility", () => {
  const announcement = createSupportAnnouncement({
    id: "support-visibility",
    kind: "gift",
    name: "花子",
    anonymous: false,
    at: 1_000,
  });

  it("exposes the display TTL", () => {
    expect(SUPPORT_ANNOUNCEMENT_TTL_MS).toBe(60_000);
  });

  it("keeps an announcement visible before the TTL elapses", () => {
    expect(isSupportAnnouncementVisible(announcement, 1_000)).toBe(true);
    expect(
      isSupportAnnouncementVisible(
        announcement,
        1_000 + SUPPORT_ANNOUNCEMENT_TTL_MS - 1,
      ),
    ).toBe(true);
  });

  it("drops an announcement once the TTL has elapsed", () => {
    expect(
      isSupportAnnouncementVisible(
        announcement,
        1_000 + SUPPORT_ANNOUNCEMENT_TTL_MS,
      ),
    ).toBe(false);
  });
});

describe("appendSupportAnnouncement", () => {
  it("keeps newest first and caps the list", () => {
    let list = [] as ReturnType<typeof appendSupportAnnouncement>;
    for (let index = 0; index < SUPPORT_ANNOUNCEMENT_LIMIT + 2; index += 1) {
      list = appendSupportAnnouncement(
        list,
        createSupportAnnouncement({
          id: `support-${index}`,
          kind: "gift",
          name: `支援者${index}`,
          anonymous: false,
          at: index,
        }),
      );
    }

    expect(list).toHaveLength(SUPPORT_ANNOUNCEMENT_LIMIT);
    expect(list[0]?.id).toBe(`support-${SUPPORT_ANNOUNCEMENT_LIMIT + 1}`);
    expect(list.at(-1)?.id).toBe("support-2");
  });
});
