import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const SERVICE_UNIT = "etc/systemd/makamujo-screen.service";
const ENTRYPOINT = "index.ts";

describe("年末の流行語大賞の起動", () => {
  it("systemd unit に専用の環境変数を置かない", () => {
    const unit = readFileSync(SERVICE_UNIT, "utf-8");
    expect(unit).not.toContain("BUZZWORD_AWARD_ENABLED");
    expect(unit).not.toMatch(/^Environment=.*AWARD/m);
  });

  it("エントリポイントは環境変数で条件分けずに企画ランナーを起動する", () => {
    const entrypoint = readFileSync(ENTRYPOINT, "utf-8");
    expect(entrypoint).not.toContain("BUZZWORD_AWARD_ENABLED");
    expect(entrypoint).toContain("startAnnualAward({");
  });
});
