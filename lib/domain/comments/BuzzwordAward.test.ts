import { describe, expect, it } from "bun:test";
import {
  announceBuzzwordNominees,
  announceBuzzwordWinner,
  applyBuzzwordVoteComment,
  EMPTY_BUZZWORD_AWARD_STATE,
  formatBuzzwordNomineesSpeech,
  formatBuzzwordVotingOpenSpeech,
  formatBuzzwordWinnerSpeech,
  matchBuzzwordVote,
  normalizeBuzzwordCandidates,
  openBuzzwordVoting,
  resolveBuzzwordWinner,
  tallyBuzzwordVotes,
  toBuzzwordAwardSnapshot,
} from "./BuzzwordAward";

const candidates = [
  { id: "aa", word: "えーあい" },
  { id: "nn", word: "なんなん" },
  { id: "maka", word: "馬可無序" },
];

describe("normalizeBuzzwordCandidates", () => {
  it("drops empty and dedupes by id", () => {
    expect(
      normalizeBuzzwordCandidates([
        { id: "a", word: " えーあい " },
        { id: "a", word: "重複" },
        { id: "", word: "x" },
        { id: "b", word: "" },
      ]),
    ).toEqual([{ id: "a", word: "えーあい" }]);
  });
});

describe("matchBuzzwordVote", () => {
  it("matches when comment contains candidate word", () => {
    expect(matchBuzzwordVote("今日もえーあいだね", candidates)).toEqual({
      candidateId: "aa",
      word: "えーあい",
    });
  });

  it("returns undefined when no candidate matches", () => {
    expect(matchBuzzwordVote("関係ないコメント", candidates)).toBeUndefined();
  });

  it("picks the first candidate when multiple match", () => {
    expect(matchBuzzwordVote("なんなん馬可無序", candidates)).toEqual({
      candidateId: "nn",
      word: "なんなん",
    });
  });

  it("normalizes NFC/trim", () => {
    expect(matchBuzzwordVote("  なんなん！ ", candidates)?.candidateId).toBe(
      "nn",
    );
  });
});

describe("voting flow", () => {
  it("starts at nomination with zeroed votes", () => {
    const state = announceBuzzwordNominees(candidates);
    expect(state.phase).toBe("nomination");
    expect(state.votesByCandidateId).toEqual({ aa: 0, nn: 0, maka: 0 });
  });

  it("counts a matching comment only during voting", () => {
    let state = announceBuzzwordNominees(candidates);
    const before = applyBuzzwordVoteComment(state, "えーあい");
    expect(before.match).toBeUndefined();
    expect(before.state).toEqual(state);

    state = openBuzzwordVoting(state);
    const after = applyBuzzwordVoteComment(state, "それはえーあいです");
    expect(after.match?.candidateId).toBe("aa");
    expect(after.state.votesByCandidateId.aa).toBe(1);
  });

  it("ignores non-matching comments", () => {
    const state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    const res = applyBuzzwordVoteComment(state, "普通のコメント");
    expect(res.match).toBeUndefined();
    expect(res.state).toEqual(state);
  });

  it("tallies in candidate order", () => {
    let state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    state = applyBuzzwordVoteComment(state, "なんなん").state;
    state = applyBuzzwordVoteComment(state, "なんなん最高").state;
    state = applyBuzzwordVoteComment(state, "えーあい").state;
    expect(tallyBuzzwordVotes(state)).toEqual([
      { candidateId: "aa", word: "えーあい", votes: 1 },
      { candidateId: "nn", word: "なんなん", votes: 2 },
      { candidateId: "maka", word: "馬可無序", votes: 0 },
    ]);
  });

  it("resolves winner deterministically (tie keeps first)", () => {
    let state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    state = applyBuzzwordVoteComment(state, "えーあい").state;
    state = applyBuzzwordVoteComment(state, "なんなん").state;
    expect(resolveBuzzwordWinner(state)?.candidateId).toBe("aa");
  });

  it("announces winner and exposes snapshot", () => {
    let state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    state = applyBuzzwordVoteComment(state, "馬可無序").state;
    state = announceBuzzwordWinner(state);
    expect(state.phase).toBe("announced");
    expect(state.winnerCandidateId).toBe("maka");
    const snap = toBuzzwordAwardSnapshot(state);
    expect(snap.winner).toEqual({
      candidateId: "maka",
      word: "馬可無序",
      votes: 1,
    });
  });

  it("empty state has no winner", () => {
    expect(resolveBuzzwordWinner(EMPTY_BUZZWORD_AWARD_STATE)).toBeUndefined();
    expect(announceBuzzwordWinner(EMPTY_BUZZWORD_AWARD_STATE).phase).toBe(
      "nomination",
    );
  });
});

describe("speech formatting", () => {
  it("formats nomination speech", () => {
    const state = announceBuzzwordNominees(candidates);
    expect(formatBuzzwordNomineesSpeech(state)).toContain("ノミネート候補");
    expect(formatBuzzwordNomineesSpeech(state)).toContain("えーあい");
  });

  it("formats voting open speech", () => {
    const state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    expect(formatBuzzwordVotingOpenSpeech(state)).toContain("投票を受け付け");
  });

  it("formats winner speech", () => {
    let state = openBuzzwordVoting(announceBuzzwordNominees(candidates));
    state = applyBuzzwordVoteComment(state, "なんなん").state;
    state = announceBuzzwordWinner(state);
    const speech = formatBuzzwordWinnerSpeech(state);
    expect(speech).toContain("大賞");
    expect(speech).toContain("なんなん");
    expect(speech).toContain("1票");
  });

  it("handles empty gracefully", () => {
    expect(formatBuzzwordNomineesSpeech(EMPTY_BUZZWORD_AWARD_STATE)).toContain(
      "まだありません",
    );
    expect(formatBuzzwordWinnerSpeech(EMPTY_BUZZWORD_AWARD_STATE)).toContain(
      "まだありません",
    );
  });
});
