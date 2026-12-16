import {
  isProgramAnnouncementVisible,
  type ProgramAnnouncement,
} from "../../lib/domain/program/announcement";

type ProgramPanelProps = {
  announcement?: ProgramAnnouncement;
  /** 表示判定に使う現在時刻（省略時は実時刻）。テストで差し込む。 */
  now?: number;
};

export const programAnnouncementIcon = (
  announcement: ProgramAnnouncement,
): string => (announcement.phase === "running" ? "🎤" : "📝");

/**
 * エージェントが進める企画の発表を配信画面に出す。
 * 承認前の下書きはペイロードに載らないので、ここには表示中の発表だけが届く。
 * 一定時間で消え、SpeechLine と同じ文を TTS が読む。
 */
export function ProgramPanel({ announcement, now }: ProgramPanelProps) {
  if (
    announcement === undefined ||
    !isProgramAnnouncementVisible(announcement, now ?? Date.now())
  ) {
    return null;
  }
  return (
    <div
      data-program-panel
      className="mb-1 flex items-center gap-2 rounded-md border-2 border-emerald-300/80 bg-emerald-900/50 px-2 py-0.5 text-xl/7 text-emerald-50"
    >
      <span aria-hidden="true">{programAnnouncementIcon(announcement)}</span>
      <span className="min-w-0 flex-auto truncate">
        {announcement.headline}
      </span>
    </div>
  );
}
