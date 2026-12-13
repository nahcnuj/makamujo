import { describe, expect, it } from "bun:test";
import {
  appendSupportAnnouncement,
  createSupportAnnouncement,
  formatSupportHeadline,
  formatSupportSupporterLabel,
  isSupportAnnouncementVisible,
  SUPPORT_ANNOUNCEMENT_LIMIT,
  SUPPORT_ANNOUNCEMENT_TTL_MS,
  summarizeSupportAnnouncements,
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

describe("summarizeSupportAnnouncements", () => {
  const announcement = (
    id: string,
    kind: "ad" | "gift",
    name: string | undefined,
    anonymous: boolean,
    at: number,
  ) =>
    createSupportAnnouncement({
      id,
      kind,
      name,
      anonymous,
      at,
    });

  it("merges the same named supporter and kind into one row with a count", () => {
    const summaries = summarizeSupportAnnouncements([
      announcement("gift-new", "gift", "花子", false, 3),
      announcement("ad-1", "ad", "花子", false, 2),
      announcement("gift-old", "gift", "花子", false, 1),
    ]);

    expect(summaries).toHaveLength(2);
    expect(summaries[0]).toMatchObject({
      id: "gift-new",
      kind: "gift",
      supporterLabel: "花子さん",
      count: 2,
      at: 3,
    });
    expect(summaries[1]).toMatchObject({
      id: "ad-1",
      kind: "ad",
      supporterLabel: "花子さん",
      count: 1,
    });
  });

  it("keeps different supporters and different kinds separate", () => {
    const summaries = summarizeSupportAnnouncements([
      announcement("ad-a", "ad", "太郎", false, 4),
      announcement("ad-b", "ad", "次郎", false, 3),
      announcement("gift-a", "gift", "太郎", false, 2),
      announcement("ad-a-old", "ad", "太郎", false, 1),
    ]);

    expect(
      summaries.map(({ id, kind, supporterLabel, count }) => ({
        id,
        kind,
        supporterLabel,
        count,
      })),
    ).toEqual([
      { id: "ad-a", kind: "ad", supporterLabel: "太郎さん", count: 2 },
      { id: "ad-b", kind: "ad", supporterLabel: "次郎さん", count: 1 },
      { id: "gift-a", kind: "gift", supporterLabel: "太郎さん", count: 1 },
    ]);
  });

  it("never treats anonymous supporters as the same person", () => {
    const summaries = summarizeSupportAnnouncements([
      announcement("anon-new", "gift", "保存しない名前", true, 3),
      announcement("anon-old", "gift", "保存しない名前", true, 2),
      announcement("anon-ad", "ad", "保存しない名前", true, 1),
    ]);

    expect(summaries).toHaveLength(3);
    expect(summaries.every((summary) => summary.count === 1)).toBe(true);
    expect(
      summaries.every((summary) => summary.supporterLabel === "匿名"),
    ).toBe(true);
    expect(summaries.every((summary) => !("name" in summary))).toBe(true);
    expect(JSON.stringify(summaries)).not.toContain("保存しない名前");
  });
});
