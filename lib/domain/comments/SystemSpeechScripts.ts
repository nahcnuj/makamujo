/** Fixed system utterance scripts (Comment domain, pure constants + helpers). */

export const CRUISE_QUOTE_START_COMMENT =
  "「生放送クルーズさん」が引用を開始しました";
export const STREAM_END_ONE_MINUTE_COMMENT = "配信終了1分前です";
export const COMMENT_PROMPT_TEXT = "コメントしていってね〜";

export const CRUISE_WELCOME_SPEECHES = [
  "生放送クルーズのみなさん、こんにちは",
  "AI Vチューバーの馬可無序です",
  "コメントを学習してお話ししています",
  "ぜひ上のリンクから遊びに来てね",
] as const;

export const STREAM_END_SPEECHES = [
  "そろそろお別れのお時間です",
  "ご視聴、コメント、広告、ギフト、皆様ありがとうございました！",
  "AI Vチューバーの馬可無序がお送りしました",
  "次回の配信もお楽しみに！",
] as const;

/** 表示ゆれ（全角数字・空白）を吸収してから比較する。 */
const normalizeForMatch = (rawComment: string): string =>
  rawComment.normalize("NFKC").replace(/\s+/g, " ").trim();

const normalizeForExactMatch = (rawComment: string): string =>
  normalizeForMatch(rawComment).replace(/ /g, "");

const CRUISE_QUOTE_START_EXACT = normalizeForExactMatch(
  CRUISE_QUOTE_START_COMMENT,
);
const STREAM_END_ONE_MINUTE_EXACT = normalizeForExactMatch(
  STREAM_END_ONE_MINUTE_COMMENT,
);

export const isCruiseQuoteStart = (rawComment: string): boolean =>
  normalizeForExactMatch(rawComment) === CRUISE_QUOTE_START_EXACT;

export const isStreamEndOneMinute = (rawComment: string): boolean =>
  normalizeForExactMatch(rawComment) === STREAM_END_ONE_MINUTE_EXACT;

export const isAdCompletedComment = (rawComment: string): boolean => {
  const text = normalizeForMatch(rawComment);
  // 実際の広告完了システムメッセージは「...さんが...広告...しました/完了」の定型。
  // 視聴者の通常コメント（例: 「広告見ました」）を誤判定しないよう構造で照合する。
  return /(?:^|】).+さんが.*?広告(?:しました|が完了しました|をリクエストして広告が完了しました)$/.test(
    text,
  );
};

/** Extract advertiser display name from ad system comment (legacy slice rules). */
export const extractAdName = (rawComment: string): string => {
  const text = normalizeForMatch(rawComment);
  const name = /^(.+?)さんが/.exec(text.slice(text.lastIndexOf("】") + 1));
  if (name?.[1] !== undefined) {
    return name[1];
  }
  return text.slice(
    text.indexOf("】") + "】".length,
    text.lastIndexOf("さんが"),
  );
};

export const formatAdThanks = (name: string, anonymity = false): string => {
  if (anonymity || name.trim().length === 0) {
    return "広告ありがとうございます！";
  }
  return `${name}さん、広告ありがとうございます！`;
};

export const formatGiftThanks = (
  name: string | undefined,
  anonymity: boolean,
): string => {
  if (anonymity) {
    return "ギフトありがとうございます！";
  }
  return `${name}さん、ギフトありがとうございます！`;
};
