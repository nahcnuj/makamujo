import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

// The RTMPS VRT baselines went stale when the live vigilant-fiesta page
// changed its UI (issue #1942). Both cases must keep rendering the frozen
// local program page, never the external site, so a game update cannot
// invalidate the committed baselines again.
test("RTMPS VRT cases render the frozen vigilant-fiesta program mock", () => {
  for (const scriptPath of [
    "tests/vrt-rtmps/capture-rtmps.sh",
    "tests/vrt-rtmps/vigilant-fiesta-start.sh",
  ]) {
    const script = readFileSync(scriptPath, "utf-8");
    expect(script).toContain('source "$(dirname "$0")/lib/program-mock.sh"');
    expect(script).toContain("start_program_mock");
    expect(script).toContain("set_program_mock_url");
    expect(script).toContain("restart_program_mock_consumers");
    expect(script).not.toContain("nahcnuj.work");
  }

  const helper = readFileSync("tests/vrt-rtmps/lib/program-mock.sh", "utf-8");
  expect(helper).toContain("tests/fixtures/vigilant-fiesta-program-mock.ts");
  expect(helper).not.toContain("https://www.nahcnuj.work");
});
