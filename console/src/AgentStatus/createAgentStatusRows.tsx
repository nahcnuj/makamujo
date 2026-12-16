import {
  createCurrentGameInfoValueComponent,
  createLiveDeliveryMetricsValueComponent,
  createReplyTargetCommentValueComponent,
  createSpeechHistoryDisplayItems,
  formatNGramValue,
  getSpeechUnavailableIndicator,
  normalizeSpeechText,
} from "./agentStatusUtils";
import { SpeechHistoryList } from "./SpeechHistoryList";
import type { AgentStateResponse, AgentStatusRow } from "./types";

export const createAgentStatusRows = (
  stateResponse: AgentStateResponse | null,
): AgentStatusRow[] => {
  const rows: AgentStatusRow[] = [];

  const niconamaState = stateResponse?.niconama;
  if (niconamaState && Object.keys(niconamaState).length > 0) {
    rows.push({
      label: "配信指標",
      hideLabel: true,
      valueComponent: createLiveDeliveryMetricsValueComponent(
        niconamaState,
        stateResponse?.commentCount,
      ),
    });
  }

  if (
    stateResponse !== null &&
    stateResponse !== undefined &&
    "currentGame" in stateResponse
  ) {
    const currentGameName = stateResponse.currentGame?.name;
    const currentGameState = stateResponse.currentGame?.state;

    if (currentGameName !== undefined && currentGameState !== undefined) {
      rows.push({
        label: "ゲーム情報",
        hideLabel: true,
        valueComponent: createCurrentGameInfoValueComponent(currentGameState),
      });
    }
  }

  if (
    stateResponse?.buzzwordAward &&
    (stateResponse.buzzwordAward.candidates?.length ?? 0) > 0
  ) {
    const award = stateResponse.buzzwordAward;
    const phase =
      award.phase === "voting"
        ? "投票受付中"
        : award.phase === "announced"
          ? "大賞発表"
          : "ノミネート";
    const winner = award.winner
      ? ` / 大賞: ${award.winner.word}(${award.winner.votes}票)`
      : "";
    const list = (award.candidates ?? [])
      .map((c) => `${c.word}(${c.votes}票)`)
      .join(" ");
    rows.push({
      label: "流行語大賞",
      value: `[${phase}] ${list}${winner}`,
    });
  }

  if (stateResponse?.nGram !== undefined) {
    rows.push({
      label: "生成N-gram",
      hideLabel: true,
      value: formatNGramValue(stateResponse.nGram, stateResponse.nGramRaw),
    });
  }

  const replyTargetComment = stateResponse?.replyTargetComment?.text
    ? stateResponse.replyTargetComment
    : undefined;

  const isSpeechSilent = stateResponse?.speech?.silent === true;
  const speechHistoryItems = createSpeechHistoryDisplayItems(
    stateResponse?.speechHistory,
  );
  if (speechHistoryItems.length > 0) {
    rows.push({
      label: "これまでの発話",
      hideLabel: true,
      valueComponent: (
        <SpeechHistoryList
          initialItems={speechHistoryItems}
          emphasizeLatest={!isSpeechSilent}
        />
      ),
    });
  } else if (replyTargetComment) {
    rows.push({
      label: "返信先コメント",
      valueComponent:
        createReplyTargetCommentValueComponent(replyTargetComment),
    });
  }

  const normalizedSpeechText = normalizeSpeechText(stateResponse?.speech);
  const shouldRenderSpeechContent =
    stateResponse?.canSpeak === false ||
    (normalizedSpeechText !== undefined && speechHistoryItems.length === 0) ||
    (normalizedSpeechText !== undefined &&
      speechHistoryItems[0]?.speechText !== normalizedSpeechText);

  if (!isSpeechSilent) {
    if (stateResponse?.canSpeak === false) {
      rows.push({ label: "発話内容", value: getSpeechUnavailableIndicator() });
    } else if (
      normalizedSpeechText !== undefined &&
      shouldRenderSpeechContent
    ) {
      rows.push({ label: "発話内容", value: normalizedSpeechText });
    }
  }

  return rows;
};
