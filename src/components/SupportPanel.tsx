import {
  formatSupportHeadline,
  isSupportAnnouncementVisible,
  SUPPORT_ANNOUNCEMENT_LIMIT,
  type SupportAnnouncement,
  summarizeSupportAnnouncements,
  supportIcon,
} from "../../lib/domain/comments/SupportAnnouncement";

/** 配信画面に残す直近のお礼の件数（発話の直列キューとは独立）。 */
export const SUPPORT_PANEL_VISIBLE_LIMIT = 3;

type SupportPanelProps = {
  announcements?: readonly SupportAnnouncement[];
  /** 表示判定に使う現在時刻（省略時は実時刻）。テストで差し込む。 */
  now?: number;
};

/**
 * 広告 / ギフトのお礼を「見せ場」にするための小さな履歴。
 * 同じ人・同じ種別のお礼は 1 行にまとめ、回数を添える。連続しても消えないよう
 * 直近数件を新しい順に並べ、最新だけ強調する。また、お礼は一定時間
 * （`SUPPORT_ANNOUNCEMENT_TTL_MS`）だけ表示し、経過したら消す。
 * 匿名の応援はまとめず（同一人物にせず）、`supporterLabel` が「匿名」になり、
 * 名前は描画しない。
 */
export function SupportPanel({ announcements, now }: SupportPanelProps) {
  const currentTime = now ?? Date.now();
  const visible = (announcements ?? []).filter((announcement) =>
    isSupportAnnouncementVisible(announcement, currentTime),
  );
  const recent = summarizeSupportAnnouncements(visible).slice(
    0,
    Math.min(SUPPORT_PANEL_VISIBLE_LIMIT, SUPPORT_ANNOUNCEMENT_LIMIT),
  );
  if (recent.length === 0) {
    return null;
  }

  return (
    <div className="mb-1 flex flex-col space-y-0.5" data-support-panel>
      {recent.map((announcement, index) => (
        <div
          key={announcement.id}
          className={
            index === 0
              ? "flex items-center gap-2 rounded-md border-2 border-yellow-300/80 bg-yellow-900/40 px-2 py-0.5 text-xl/7 text-yellow-100"
              : "flex items-center gap-2 rounded-md border border-emerald-300/30 bg-emerald-950/30 px-2 text-base/6 text-emerald-100/90"
          }
        >
          <span aria-hidden="true">{supportIcon(announcement.kind)}</span>
          <span className="min-w-0 flex-auto truncate">
            {formatSupportHeadline(announcement)}
          </span>
          {announcement.count > 1 && (
            <span className="flex-none rounded bg-yellow-300/20 px-1 text-sm text-yellow-100">
              {announcement.count}回
            </span>
          )}
          {index === 0 && (
            <span className="flex-none text-sm text-yellow-200">
              ありがとうございます！
            </span>
          )}
        </div>
      ))}
    </div>
  );
}
