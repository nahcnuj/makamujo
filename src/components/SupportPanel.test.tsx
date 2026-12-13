import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import {
  createSupportAnnouncement,
  SUPPORT_ANNOUNCEMENT_TTL_MS,
  type SupportAnnouncement,
} from "../../lib/domain/comments/SupportAnnouncement";
import { SUPPORT_PANEL_VISIBLE_LIMIT, SupportPanel } from "./SupportPanel";

const NOW = 10_000;

const namedAd = createSupportAnnouncement({
  id: "support-ad",
  kind: "ad",
  name: "スポンサーA",
  anonymous: false,
  at: 1,
});

const anonymousGift = createSupportAnnouncement({
  id: "support-gift",
  kind: "gift",
  name: "表示しない名前",
  anonymous: true,
  at: 2,
});

const namedGift = createSupportAnnouncement({
  id: "support-gift-named",
  kind: "gift",
  name: "RUGGER",
  giftName: "お祭り提灯ガチャ子（10pt）",
  anonymous: false,
  at: 3,
});

describe("SupportPanel", () => {
  it("renders who supported with which kind, newest first", () => {
    const html = renderToString(
      <SupportPanel announcements={[anonymousGift, namedAd]} now={NOW} />,
    );

    expect(html).toContain("匿名からギフト");
    expect(html).toContain("スポンサーAさんから広告");
    expect(html).toContain("🎁");
    expect(html).toContain("📣");
    expect(html).toContain("ありがとうございます！");
    expect(html.indexOf("匿名からギフト")).toBeLessThan(
      html.indexOf("スポンサーAさんから広告"),
    );
  });

  it("never renders an anonymous supporter's name", () => {
    const html = renderToString(
      <SupportPanel announcements={[anonymousGift]} now={NOW} />,
    );

    expect(html).toContain("匿名からギフト");
    expect(html).not.toContain("表示しない名前");
  });

  it("merges the same supporter and kind into one row with its count", () => {
    const olderAd = createSupportAnnouncement({
      id: "support-ad-old",
      kind: "ad",
      name: "スポンサーA",
      anonymous: false,
      at: 0,
    });

    const html = renderToString(
      <SupportPanel announcements={[namedAd, olderAd]} now={NOW} />,
    );

    expect(html.split("スポンサーAさんから広告")).toHaveLength(2);
    expect(html).toContain("2回");
  });

  it("keeps anonymous support as separate rows", () => {
    const anotherAnonymousGift = createSupportAnnouncement({
      id: "support-gift-2",
      kind: "gift",
      name: "別の表示しない名前",
      anonymous: true,
      at: 3,
    });

    const html = renderToString(
      <SupportPanel
        announcements={[anotherAnonymousGift, anonymousGift]}
        now={NOW}
      />,
    );

    expect(html.split("匿名からギフト")).toHaveLength(3);
    expect(html).not.toContain("2回");
    expect(html).not.toContain("表示しない名前");
  });

  it("keeps different kinds from the same supporter as separate rows", () => {
    const gift = createSupportAnnouncement({
      id: "support-gift",
      kind: "gift",
      name: "スポンサーA",
      anonymous: false,
      at: 2,
    });

    const html = renderToString(
      <SupportPanel announcements={[gift, namedAd]} now={NOW} />,
    );

    expect(html).toContain("スポンサーAさんからギフト");
    expect(html).toContain("スポンサーAさんから広告");
    expect(html).not.toContain("2回");
  });

  it("shows the giver name and the gift name for a named gift", () => {
    const html = renderToString(
      <SupportPanel announcements={[namedGift]} now={NOW} />,
    );

    expect(html).toContain("RUGGERさんからギフト");
    expect(html).toContain("お祭り提灯ガチャ子（10pt）");
  });

  it("keeps only the visible recent announcements", () => {
    const many: SupportAnnouncement[] = Array.from({ length: 5 }, (_, index) =>
      createSupportAnnouncement({
        id: `support-${index}`,
        kind: "gift",
        name: `支援者${index}`,
        anonymous: false,
        at: index,
      }),
    );

    const html = renderToString(
      <SupportPanel announcements={many} now={NOW} />,
    );

    expect(html).toContain("支援者0さん");
    expect(html).toContain(`支援者${SUPPORT_PANEL_VISIBLE_LIMIT - 1}さん`);
    expect(html).not.toContain(`支援者${SUPPORT_PANEL_VISIBLE_LIMIT}さん`);
  });

  it("drops announcements that are older than the display TTL", () => {
    const expired = createSupportAnnouncement({
      id: "support-expired",
      kind: "gift",
      name: "花子",
      anonymous: false,
      at: NOW - SUPPORT_ANNOUNCEMENT_TTL_MS - 1,
    });
    const fresh = createSupportAnnouncement({
      id: "support-fresh",
      kind: "gift",
      name: "太郎",
      anonymous: false,
      at: NOW - 1_000,
    });

    const html = renderToString(
      <SupportPanel announcements={[expired, fresh]} now={NOW} />,
    );

    expect(html).toContain("太郎さんからギフト");
    expect(html).not.toContain("花子さん");
  });

  it("renders nothing when no support has arrived", () => {
    expect(renderToString(<SupportPanel announcements={[]} />)).toBe("");
  });
});
