/**
 * 流行語大賞の候補抽出（マルコフ連鎖モデルの統計から）。
 *
 * 言語モデルには日時のデータがないため、対象は「稼働開始からの全期間」とする
 * （年ごとの区切りはしない）。候補は頻度・遷移のデータだけで決め、投票はしない。
 */

export type TokenStat = {
  token: string;
  /** このトークンへ遷移した重みの合計（出現頻度の根拠）。 */
  asToWeight: number;
  /** このトークンから出る遷移先の種類数（遷移の根拠）。 */
  asFrom: number;
};

export type BuzzwordCandidate = {
  /** 候補語（モデル内の単語トークン）。 */
  word: string;
  asToWeight: number;
  asFrom: number;
  /** 根拠の要約（表示・履歴用）。 */
  basis: string;
};

export type CandidateExtractionOptions = {
  limit?: number;
};

/**
 * 一般語（助詞・助動詞・補助動詞・代名詞・フィラー等）の除外リスト。
 * モデルは日本語 word segment でトークン化するため、助詞・助動詞が高頻度で
 * 出現する。流行語候補として意味を持たないため除外する。
 */
export const GENERAL_WORDS = new Set([
  // 助詞
  "は",
  "が",
  "を",
  "に",
  "で",
  "と",
  "も",
  "の",
  "へ",
  "や",
  "か",
  "な",
  "ね",
  "よ",
  "わ",
  "さ",
  "ぞ",
  "ぜ",
  "し",
  "て",
  "ば",
  "から",
  "まで",
  "より",
  "ので",
  "のに",
  "けど",
  "けれど",
  "けれども",
  "って",
  "たり",
  "だり",
  "ながら",
  "つつ",
  "とか",
  "など",
  "ほど",
  "くらい",
  "ぐらい",
  "ばかり",
  "だけ",
  "しか",
  "こそ",
  "でも",
  "までに",
  "について",
  "として",
  "による",
  "により",
  "によって",
  // 助動詞・コピュラ・補助的表現
  "です",
  "ます",
  "だ",
  "た",
  "ない",
  "なかっ",
  "まし",
  "ませ",
  "う",
  "よう",
  "らしい",
  "べき",
  "たい",
  "そう",
  // 汎用動詞・補助動詞 / 汎用形容詞
  "する",
  "いる",
  "ある",
  "なる",
  "れる",
  "られる",
  "せる",
  "させる",
  "できる",
  "くる",
  "来る",
  "いく",
  "行く",
  "みる",
  "見る",
  "おく",
  "いう",
  "言う",
  "思う",
  "やる",
  "あっ",
  "なっ",
  "いっ",
  "しよ",
  "あり",
  "なく",
  "いい",
  "よい",
  "すごい",
  // 代名詞・指示語
  "私",
  "僕",
  "俺",
  "自分",
  "それ",
  "これ",
  "あれ",
  "どれ",
  "ここ",
  "そこ",
  "あそこ",
  "どこ",
  "この",
  "その",
  "あの",
  "どの",
  "こう",
  "ああ",
  "どう",
  "こんな",
  "そんな",
  "あんな",
  "どんな",
  // 形式名詞・汎用名詞
  "こと",
  "もの",
  "とき",
  "ところ",
  "ため",
  "さん",
  "ちゃん",
  "くん",
  "人",
  "今",
  "時",
  "中",
  "前",
  "後",
  "的",
  // フィラー・相槌・記号的語
  "ん",
  "っ",
  "ー",
  "あ",
  "え",
  "お",
  "うん",
  "はい",
  "ねえ",
  "まあ",
  "ちょっと",
]);

/** システム語・ノイズとして除外するトークンかどうか。 */
export const isSystemOrNoiseToken = (token: string): boolean => {
  if (token.includes("\u0000")) return true; // n-gram 文脈キー（内部表現）
  if (token.trim().length === 0) return true;
  if (/^[\p{P}\p{S}\s]+$/u.test(token)) return true; // 句読点・記号のみ
  if (/^[0-9０-９]+$/u.test(token)) return true; // 数字のみ
  if (/https?:\/\//iu.test(token)) return true;
  if (/^[@#/@]/u.test(token)) return true;
  if (token.includes("@")) return true;
  // ID / ハンドル等、個人特定に繋がりうる英数字記号のみのトークン
  if (/^[A-Za-z0-9_.\-:/]+$/u.test(token)) return true;
  return false;
};

/** 個人を特定できる情報を含みうるトークンかどうか。 */
export const mayContainPersonalInfo = (token: string): boolean => {
  if (/@/.test(token)) return true;
  if (/https?:\/\//iu.test(token)) return true;
  if (/[0-9]{5,}/u.test(token)) return true; // ID 等の可能性のある長い数字列
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.test(token)) {
    return true;
  }
  return false;
};

/** 一般語（除外対象）かどうか。 */
export const isGeneralWord = (token: string): boolean => {
  const normalized = token.normalize("NFKC").toLowerCase();
  return GENERAL_WORDS.has(normalized) || GENERAL_WORDS.has(token);
};

/** 流行語候補として採用するか。 */
export const isBuzzwordCandidateToken = (token: string): boolean => {
  if (isSystemOrNoiseToken(token)) return false;
  if (mayContainPersonalInfo(token)) return false;
  if (isGeneralWord(token)) return false;
  // 1文字の語は助詞・記号的ノイズが多く、意味のある流行語になりにくい
  if ([...token].length <= 1) return false;
  return true;
};

export const BUZZWORD_EXCLUSION_CRITERIA = [
  "n-gram文脈キー（\\0含む内部表現）を除外",
  "句読点・記号のみのトークンを除外",
  "数字のみのトークンを除外",
  "URL/メンション(@#)/コマンド(/)・メール等のシステム/外部参照トークンを除外",
  "英数字記号のみのトークン（ID/ハンドル等、個人特定に繋がりうるものを含む）を除外",
  "一般語を除外: 助詞・助動詞、汎用動詞・補助語、代名詞・指示語、形式名詞・フィラー",
  "1文字のトークンを除外（機能語・ノイズが多いため）",
  "個人特定情報を含みうるトークン（@/URL/5桁以上の数字列/メール様）を除外",
] as const;

/**
 * トークン統計から流行語候補を抽出する。
 * - 頻度（asToWeight: その語へ遷移した重み合計）を主根拠として降順
 * - 同頻度は遷移の広がり（asFrom）で補助的に並べる
 * - 個人特定情報・一般語・システム語は除外する
 * - 日時情報は使わない（全期間のデータが対象）
 */
export const extractBuzzwordCandidates = (
  stats: readonly TokenStat[],
  options: CandidateExtractionOptions = {},
): BuzzwordCandidate[] => {
  const limit = options.limit ?? 10;
  return stats
    .filter((stat) => isBuzzwordCandidateToken(stat.token))
    .slice()
    .sort((a, b) => b.asToWeight - a.asToWeight || b.asFrom - a.asFrom)
    .slice(0, Math.max(0, limit))
    .map((stat) => ({
      word: stat.token,
      asToWeight: stat.asToWeight,
      asFrom: stat.asFrom,
      basis: `出現頻度(asToWeight)=${stat.asToWeight}, 遷移先種類(asFrom)=${stat.asFrom}`,
    }));
};
