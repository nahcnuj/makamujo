import { expect, test } from "bun:test";
import { frontendDefine } from "./frontendServer";

test("frontendDefine defaults the Live2D VTube Studio URL to empty", () => {
  expect(frontendDefine({})).toEqual({
    "process.env.LIVE2D_VTS_WS_URL": '""',
  });
});

test("frontendDefine embeds the configured URL as a quoted string", () => {
  expect(
    frontendDefine({ LIVE2D_VTS_WS_URL: "ws://127.0.0.1:8001" })[
      "process.env.LIVE2D_VTS_WS_URL"
    ],
  ).toBe('"ws://127.0.0.1:8001"');
});
