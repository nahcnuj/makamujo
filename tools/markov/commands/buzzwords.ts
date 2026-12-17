/**
 * `bun run markov buzzwords <modelPath> [--limit] [--format]`
 * マルコフ連鎖モデルの語彙統計から「流行語大賞」候補を抽出して出す。
 *
 * 対象はモデルに蓄積された全期間（これまでのすべて）。日時情報がないため
 * 期間での絞り込みは行わない。候補は頻度・遷移のデータに基づいて決める。
 */

import {
  BUZZWORD_EXCLUSION_CRITERIA,
  extractBuzzwordCandidates,
} from "../../../lib/domain/markov/buzzwords";
import { MarkovChainModel } from "../../../lib/MarkovChainModel";
import { defineCommand } from "../command";
import { printCsv } from "../output";

export const buzzwords = defineCommand({
  name: "buzzwords",
  summary: "extract buzzword-award nominees from model stats",
  args: {
    modelPath: { help: "path of the model file" },
  },
  options: {
    limit: {
      type: "string",
      integer: true,
      default: "10",
      help: "number of nominees to output",
    },
    format: {
      type: "string",
      default: "csv",
      choices: ["csv", "json"],
      help: "output format",
    },
    "show-criteria": {
      type: "boolean",
      default: false,
      help: "print the exclusion criteria to stderr",
    },
  },
  run: ({ modelPath, limit, format, "show-criteria": showCriteria }) => {
    if (showCriteria) {
      console.error("除外基準:");
      for (const c of BUZZWORD_EXCLUSION_CRITERIA) {
        console.error(`- ${c}`);
      }
    }
    const stats = MarkovChainModel.fromFile(modelPath).tokenStats();
    const nominees = extractBuzzwordCandidates(stats, {
      limit: Number(limit),
    });

    if (format === "json") {
      const payload = {
        scope: "all-time",
        limit: Number(limit),
        exclusionCriteria: [...BUZZWORD_EXCLUSION_CRITERIA],
        nominees,
      };
      console.log(JSON.stringify(payload, null, 2));
      return;
    }

    printCsv(
      ["rank", "token", "asToWeight", "asFrom", "basis"],
      nominees.map((n, i) => [i + 1, n.token, n.asToWeight, n.asFrom, n.basis]),
    );
  },
});
