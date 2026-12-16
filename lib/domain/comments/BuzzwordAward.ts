/**
 * 馬可無序流行語大賞（年末企画）の純粋な値・集計ロジック。
 *
 * - 候補語はデータとして与え、コメント本文に候補語が含まれるかで投票を数える。
 * - 1 コメントにつき 1 票（複数候補に一致した場合は最初に一致した候補にだけ数える）。
 * - 外部依存を持たないので、テストダブル不要でそのまま検証できる。
 */

export type BuzzwordAwardPhase = "nomination" | "voting" | "announced";

export type BuzzwordCandidate = {
  /** 候補を一意に識別する ID（候補語そのものでもよい）。 */
  id: string;
  /** 候補の語。投票はコメント本文がこの語を含むかで判定する。 */
  word: string;
};

export type BuzzwordTally = {
  candidateId: string;
  word: string;
  votes: number;
};

export type BuzzwordAwardState = {
  phase: BuzzwordAwardPhase;
  candidates: BuzzwordCandidate[];
  /** candidateId -> 票数 */
  votesByCandidateId: Record<string, number>;
  /** 大賞（announced のときのみ意味を持つ）。同票なら先頭候補を優先する。 */
  winnerCandidateId?: string;
};

export type BuzzwordVoteMatch = {
  candidateId: string;
  word: string;
};

export const EMPTY_BUZZWORD_AWARD_STATE: BuzzwordAwardState = {
  phase: "nomination",
  candidates: [],
  votesByCandidateId: {},
};

/** 候補語の照合用に正規化する（NFC + 前後空白除去）。 */
export const normalizeBuzzwordText = (value: string): string =>
  value.normalize("NFC").trim();

/**
 * コメント本文がどの候補に投票したかを返す。
 * 一致しなければ undefined。複数候補に一致した場合は candidates の先頭を採る。
 */
export const matchBuzzwordVote = (
  comment: string,
  candidates: readonly BuzzwordCandidate[],
): BuzzwordVoteMatch | undefined => {
  const normalizedComment = normalizeBuzzwordText(comment);
  if (normalizedComment.length === 0) return undefined;
  for (const candidate of candidates) {
    const word = normalizeBuzzwordText(candidate.word);
    if (word.length === 0) continue;
    if (normalizedComment.includes(word)) {
      return { candidateId: candidate.id, word: candidate.word };
    }
  }
  return undefined;
};

/** 候補一覧から投票カウンタを初期化する（未知の候補 ID は落とす）。 */
export const createEmptyVotes = (
  candidates: readonly BuzzwordCandidate[],
): Record<string, number> => {
  const votes: Record<string, number> = {};
  for (const candidate of candidates) {
    votes[candidate.id] = 0;
  }
  return votes;
};

/** ノミネート発表状態を作る（票はリセット）。 */
export const announceBuzzwordNominees = (
  candidates: readonly BuzzwordCandidate[],
): BuzzwordAwardState => {
  const normalized = normalizeBuzzwordCandidates(candidates);
  return {
    phase: "nomination",
    candidates: normalized,
    votesByCandidateId: createEmptyVotes(normalized),
  };
};

/** 候補を正規化し、ID/語が空のものを除く。ID 重複は先勝ち。 */
export const normalizeBuzzwordCandidates = (
  candidates: readonly BuzzwordCandidate[],
): BuzzwordCandidate[] => {
  const seen = new Set<string>();
  const result: BuzzwordCandidate[] = [];
  for (const candidate of candidates) {
    const id = normalizeBuzzwordText(candidate.id);
    const word = normalizeBuzzwordText(candidate.word);
    if (id.length === 0 || word.length === 0) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    result.push({ id, word });
  }
  return result;
};

/** 投票フェーズへ移行する（候補が無ければ nomination のまま）。 */
export const openBuzzwordVoting = (
  state: BuzzwordAwardState,
): BuzzwordAwardState => {
  if (state.candidates.length === 0) return state;
  return {
    ...state,
    phase: "voting",
    winnerCandidateId: undefined,
  };
};

/** コメントを 1 票として集計する。投票フェーズ以外や不一致では状態を変えない。 */
export const applyBuzzwordVoteComment = (
  state: BuzzwordAwardState,
  comment: string,
): { state: BuzzwordAwardState; match?: BuzzwordVoteMatch } => {
  if (state.phase !== "voting") return { state };
  const match = matchBuzzwordVote(comment, state.candidates);
  if (!match) return { state };
  const current = state.votesByCandidateId[match.candidateId] ?? 0;
  return {
    state: {
      ...state,
      votesByCandidateId: {
        ...createEmptyVotes(state.candidates),
        ...state.votesByCandidateId,
        [match.candidateId]: current + 1,
      },
    },
    match,
  };
};

/** 現在の集計を候補順で返す。 */
export const tallyBuzzwordVotes = (
  state: BuzzwordAwardState,
): BuzzwordTally[] =>
  state.candidates.map((candidate) => ({
    candidateId: candidate.id,
    word: candidate.word,
    votes: state.votesByCandidateId[candidate.id] ?? 0,
  }));

/** 大賞を決める。同票は candidates の並び順で先のものを優先（決定的）。 */
export const resolveBuzzwordWinner = (
  state: BuzzwordAwardState,
): BuzzwordTally | undefined => {
  const tallies = tallyBuzzwordVotes(state);
  let winner: BuzzwordTally | undefined;
  for (const tally of tallies) {
    if (winner === undefined || tally.votes > winner.votes) {
      winner = tally;
    }
  }
  return winner;
};

/** 大賞を確定して announced へ移行する。候補が無ければそのまま。 */
export const announceBuzzwordWinner = (
  state: BuzzwordAwardState,
): BuzzwordAwardState => {
  const winner = resolveBuzzwordWinner(state);
  if (!winner) return state;
  return {
    ...state,
    phase: "announced",
    winnerCandidateId: winner.candidateId,
  };
};

/** 発表用の文面（読み上げ・表示共通のベース）。 */
export const formatBuzzwordNomineesSpeech = (
  state: BuzzwordAwardState,
): string => {
  if (state.candidates.length === 0)
    return "流行語大賞の候補はまだありません。";
  const words = state.candidates.map((c) => `「${c.word}」`).join("、");
  return `馬可無序流行語大賞2026、ノミネート候補を発表します。${words}です。`;
};

export const formatBuzzwordVotingOpenSpeech = (
  state: BuzzwordAwardState,
): string => {
  if (state.candidates.length === 0)
    return "流行語大賞の候補はまだありません。";
  return "流行語大賞の投票を受け付けます。候補の言葉をコメントして投票してください。";
};

export const formatBuzzwordWinnerSpeech = (
  state: BuzzwordAwardState,
): string => {
  const winner = resolveBuzzwordWinner(state);
  if (!winner) return "流行語大賞の結果はまだありません。";
  return `馬可無序流行語大賞2026、大賞は「${winner.word}」でした。${winner.votes}票でした。みなさんありがとうございました。`;
};

/** 画面表示用の公開スナップショット。 */
export type BuzzwordAwardSnapshot = {
  phase: BuzzwordAwardPhase;
  candidates: BuzzwordTally[];
  winner?: BuzzwordTally;
};

export const toBuzzwordAwardSnapshot = (
  state: BuzzwordAwardState,
): BuzzwordAwardSnapshot => {
  const candidates = tallyBuzzwordVotes(state);
  const winner =
    state.phase === "announced" ? resolveBuzzwordWinner(state) : undefined;
  const snapshot: BuzzwordAwardSnapshot = {
    phase: state.phase,
    candidates,
  };
  if (winner) snapshot.winner = winner;
  return snapshot;
};
