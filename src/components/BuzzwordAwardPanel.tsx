import type { BuzzwordAwardSnapshot } from "../../lib/domain/comments/BuzzwordAward";

const phaseLabel = (phase: BuzzwordAwardSnapshot["phase"]): string => {
  switch (phase) {
    case "nomination":
      return "ノミネート発表";
    case "voting":
      return "コメント投票受付中";
    case "announced":
      return "大賞発表";
  }
};

type Props = {
  award?: BuzzwordAwardSnapshot;
};

/**
 * 流行語大賞（年末企画）の配信画面オーバーレイ。
 * ノミネート / 投票受付 / 大賞発表を同じ枠で表示する。
 */
export function BuzzwordAwardPanel({ award }: Props) {
  if (!award || award.candidates.length === 0) return null;

  const isAnnounced = award.phase === "announced";
  return (
    <div
      className="mb-1 rounded-md border-2 border-amber-300/80 bg-amber-950/50 px-2 py-1 text-amber-50"
      data-buzzword-award-panel
    >
      <div className="flex items-center gap-2">
        <span aria-hidden="true">🏆</span>
        <span className="text-sm font-bold text-amber-200">
          馬可無序流行語大賞2026
        </span>
        <span className="rounded bg-amber-300/20 px-1 text-xs text-amber-100">
          {phaseLabel(award.phase)}
        </span>
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {award.candidates.map((candidate) => {
          const isWinner =
            isAnnounced && award.winner?.candidateId === candidate.candidateId;
          return (
            <span
              key={candidate.candidateId}
              className={
                isWinner
                  ? "rounded bg-yellow-300/30 px-1.5 py-0.5 text-base font-bold text-yellow-100"
                  : "rounded bg-black/20 px-1.5 py-0.5 text-sm text-amber-100/90"
              }
            >
              {candidate.word}
              {award.phase !== "nomination" && (
                <span className="ml-1 text-xs opacity-80">
                  {candidate.votes}票
                </span>
              )}
              {isWinner && <span className="ml-1">大賞</span>}
            </span>
          );
        })}
      </div>
      {award.phase === "voting" && (
        <div className="mt-1 text-xs text-amber-100/80">
          候補の言葉をコメントして投票！
        </div>
      )}
      {isAnnounced && award.winner && (
        <div className="mt-1 text-base font-bold text-yellow-200">
          大賞「{award.winner.word}」 {award.winner.votes}票
        </div>
      )}
    </div>
  );
}
