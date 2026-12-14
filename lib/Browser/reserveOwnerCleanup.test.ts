import { describe, expect, test } from "bun:test";
import { registerReserveOwnerCleanup } from "./reserveOwnerCleanup";

describe("registerReserveOwnerCleanup", () => {
  test("clears the owner marker and stops the unit when this run started it", () => {
    const calls: string[] = [];
    let handler: (() => void) | undefined;
    const options = {
      clearOwner: () => {
        calls.push("clear");
      },
      shouldStopUnit: () => true,
      spawn: (cmd: readonly string[]) => {
        calls.push(cmd.join(" "));
      },
      onExit: (h: () => void) => {
        handler = h;
      },
    };

    registerReserveOwnerCleanup(options);
    expect(handler).toBeDefined();
    handler?.();

    expect(calls).toEqual(["clear", "systemctl stop makamujo-novnc.service"]);
  });

  test("does not spawn the unit when this run never started it", () => {
    const calls: string[] = [];
    let handler: (() => void) | undefined;
    const options = {
      clearOwner: () => {
        calls.push("clear");
      },
      shouldStopUnit: () => false,
      spawn: (cmd: readonly string[]) => {
        calls.push(cmd.join(" "));
      },
      onExit: (h: () => void) => {
        handler = h;
      },
    };

    registerReserveOwnerCleanup(options);
    handler?.();

    expect(calls).toEqual(["clear"]);
  });
});
