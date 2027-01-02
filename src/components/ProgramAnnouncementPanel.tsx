import {
  isProgramAnnouncementVisible,
  type ProgramAnnouncement,
} from "../../lib/domain/program/announcement";

type ProgramAnnouncementPanelProps = {
  announcement?: ProgramAnnouncement;
  /** 表示判定に使う現在時刻（省略時は実時刻）。テストで差し込む。 */
  now?: number;
};

/**
 * 承認を通過した企画の実施・振り返りを配信画面の「見せ場」として出す。
 * `SupportPanel` と同じ考え方で、TTL を過ぎた発表は描画しない。
 */
export function ProgramAnnouncementPanel({
  announcement,
  now,
}: ProgramAnnouncementPanelProps) {
  if (
    announcement === undefined ||
    !isProgramAnnouncementVisible(announcement, now ?? Date.now())
  ) {
    return null;
  }

  return (
    <div
      className="mb-1 flex items-center gap-2 rounded-md border-2 border-emerald-300/80 bg-emerald-900/50 px-2 py-0.5 text-xl/7 text-emerald-100"
      data-program-announcement-panel
      data-program-announcement-phase={announcement.phase}
    >
      <span aria-hidden="true">✨</span>
      <span className="min-w-0 flex-auto truncate">
        {announcement.headline}
      </span>
    </div>
  );
}
