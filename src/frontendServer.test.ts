import { expect, test } from "bun:test";
import { frontendDefine } from "./frontendServer";

test("frontendDefine defaults Live2D settings to disabled", () => {
  expect(frontendDefine({})).toEqual({
    "process.env.LIVE2D_VTS_WS_URL": '""',
    "process.env.LIVE2D_MOTION_ENABLED": '""',
  });
});

test("frontendDefine embeds the configured Live2D values as quoted strings", () => {
  const defined = frontendDefine({
    LIVE2D_VTS_WS_URL: "ws://127.0.0.1:8001",
    LIVE2D_MOTION_ENABLED: "1",
  });
  expect(defined["process.env.LIVE2D_VTS_WS_URL"]).toBe(
    '"ws://127.0.0.1:8001"',
  );
  expect(defined["process.env.LIVE2D_MOTION_ENABLED"]).toBe('"1"');
});
