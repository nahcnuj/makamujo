import { describe, expect, it } from "bun:test";

import { UsageError } from "../command";
import { captureOutput, csvRows, modelFixture } from "../testLib";
import { buzzwords } from "./buzzwords";

/**
 * モデル: 一般語・記号・n-gramキー・個人情報っぽいトークン・意味語が混在。
 * 意味語の頻度: パンティー(50) > 配信(30) > 初見(15) = 冒険(15, asFrom大)。
 */
const fixture = () =>
  modelFixture("buzzwords", {
    model: {
      "": { パンティー: 50, 配信: 30, は: 80, "。": 100, "https://x.com": 5 },
      パンティー: { 初見: 15, 冒険: 15 },
      配信: { を: 10 },
      初見: { "。": 1 },
      冒険: { "。": 1, を: 1, が: 1, に: 1 },
      "user@example.com": { "。": 20 },
    },
    corpus: [],
  });

const runBuzzwords = (args: readonly string[]) => {
  const model = fixture();
  const out = captureOutput(() =>
    buzzwords.run(buzzwords.parse([model.modelPath, ...args])),
  );
  model.remove();
  return out;
};

describe("buzzwords options", () => {
  it("declares limit/format/show-criteria options", () => {
    expect(buzzwords.usage).toBe(
      "buzzwords <modelPath> [--limit] [--format] [--show-criteria]",
    );
    expect(Object.keys(buzzwords.options)).toEqual([
      "limit",
      "format",
      "show-criteria",
    ]);
  });

  it("defaults to limit 10 and csv format", () => {
    const parsed = buzzwords.parse(["m.json"]);
    expect(parsed.limit).toBe("10");
    expect(parsed.format).toBe("csv");
  });

  it("rejects unknown options", () => {
    expect(() => buzzwords.parse(["m.json", "--tail", "1"])).toThrow(
      UsageError,
    );
  });

  it("rejects invalid format and non-integer limit", () => {
    expect(() => buzzwords.parse(["m.json", "--format", "xml"])).toThrow(
      "--format must be one of csv, json (got xml)",
    );
    expect(() => buzzwords.parse(["m.json", "--limit", "0"])).toThrow(
      "--limit must be a positive integer, got 0",
    );
  });
});

describe("buzzwords output (csv)", () => {
  it("outputs nominees ranked by frequency with basis, excluding noise/general/personal tokens", () => {
    const { stdout } = runBuzzwords([]);
    const rows = csvRows(stdout);
    expect(rows[0]).toEqual(["rank", "token", "asToWeight", "asFrom", "basis"]);
    const tokens = rows.slice(1).map((r) => r[1]);
    // meaning words only, ranked by asToWeight desc; tie broken by asFrom desc (冒険 asFrom=4 > 初見 asFrom=1)
    expect(tokens).toEqual(["パンティー", "配信", "冒険", "初見"]);
    // no general/system/personal tokens
    for (const bad of ["は", "。", "を", "https://x.com", "user@example.com"]) {
      expect(tokens).not.toContain(bad);
    }
  });

  it("includes frequency basis columns", () => {
    const { stdout } = runBuzzwords(["--limit", "1"]);
    const rows = csvRows(stdout);
    expect(rows[1]?.[1]).toBe("パンティー");
    expect(rows[1]?.[2]).toBe("50"); // asToWeight
    expect(rows[1]?.[4]).toContain("出現頻度(asToWeight)=50");
  });

  it("respects --limit", () => {
    const { stdout } = runBuzzwords(["--limit", "2"]);
    const rows = csvRows(stdout);
    expect(rows).toHaveLength(3); // header + 2
  });
});

describe("buzzwords output (json)", () => {
  it("outputs structured nominees with scope and exclusion criteria", () => {
    const { stdout } = runBuzzwords(["--format", "json", "--limit", "3"]);
    const payload = JSON.parse(stdout) as {
      scope: string;
      limit: number;
      exclusionCriteria: string[];
      nominees: {
        token: string;
        asToWeight: number;
        asFrom: number;
        basis: string;
      }[];
    };
    expect(payload.scope).toBe("all-time");
    expect(payload.limit).toBe(3);
    expect(payload.exclusionCriteria.length).toBeGreaterThanOrEqual(5);
    expect(payload.nominees.map((n) => n.token)).toEqual([
      "パンティー",
      "配信",
      "冒険",
    ]);
    expect(payload.nominees[0]?.basis).toContain("出現頻度");
    // no personal info in output
    expect(stdout).not.toContain("user@example.com");
    expect(stdout).not.toContain("https://x.com");
  });
});

describe("buzzwords --show-criteria", () => {
  it("prints exclusion criteria to stderr", () => {
    const { stderr } = runBuzzwords(["--show-criteria"]);
    expect(stderr).toContain("除外基準");
    expect(stderr).toContain("助詞");
    expect(stderr).toContain("個人特定");
  });
});
