import { describe, expect, it } from "bun:test";
import { renderToString } from "hono/jsx/dom/server";
import {
  createSupportAnnouncement,
  type SupportAnnouncement,
} from "../../lib/domain/comments/SupportAnnouncement";
import { SUPPORT_PANEL_VISIBLE_LIMIT, SupportPanel } from "./SupportPanel";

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

describe("SupportPanel", () => {
  it("renders who supported with which kind, newest first", () => {
    const html = renderToString(
      <SupportPanel announcements={[anonymousGift, namedAd]} />,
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
      <SupportPanel announcements={[anonymousGift]} />,
    );

    expect(html).toContain("匿名からギフト");
    expect(html).not.toContain("表示しない名前");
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

    const html = renderToString(<SupportPanel announcements={many} />);

    expect(html).toContain("支援者0さん");
    expect(html).toContain(`支援者${SUPPORT_PANEL_VISIBLE_LIMIT - 1}さん`);
    expect(html).not.toContain(`支援者${SUPPORT_PANEL_VISIBLE_LIMIT}さん`);
  });

  it("renders nothing when no support has arrived", () => {
    expect(renderToString(<SupportPanel announcements={[]} />)).toBe("");
  });
});
