import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  type AwardHistory,
  EMPTY_AWARD_HISTORY,
  parseAwardHistory,
} from "../domain/buzzword/annualAward";

export const BUZZWORD_AWARD_HISTORY_BASENAME = "buzzword-award-history.json";

/** 過去年の結果を記録したファイルを読む。欠損・破損時は空の履歴。 */
export const loadAwardHistory = (filePath: string): AwardHistory => {
  if (!existsSync(filePath)) return { ...EMPTY_AWARD_HISTORY, years: [] };
  try {
    return parseAwardHistory(JSON.parse(readFileSync(filePath, "utf8")));
  } catch (err) {
    console.warn(
      "[WARN] failed to read the buzzword award history, starting fresh:",
      err instanceof Error ? err.message : String(err),
    );
    return { ...EMPTY_AWARD_HISTORY, years: [] };
  }
};

/**
 * 履歴をアトミックに保存する。サーバーは cron で数分ごとに再起動されるため、
 * 途中まで書いたファイルが残ると翌年の判定が壊れる。temp → rename で
 * 常に完全な旧または新のファイルだけが見えるようにする。
 */
export const saveAwardHistory = (
  filePath: string,
  history: AwardHistory,
): void => {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(history, null, 2)}\n`, "utf8");
    renameSync(tempPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tempPath);
    } catch {
      // temp が作られていない場合もあるのでベストエフォートで片付ける。
    }
    console.warn(
      "[WARN] failed to persist the buzzword award history:",
      err instanceof Error ? err.message : String(err),
    );
  }
};
