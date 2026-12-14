import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const OBS_UNIT = "etc/systemd/makamujo-obs.service";

const unitDirectives = (unit: string, key: string): string[] =>
  unit
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${key}=`))
    .flatMap((line) => line.slice(key.length + 1).split(/\s+/))
    .filter((value) => value.length > 0);

const hasDependency = (values: string[], expected: string): boolean =>
  values.includes(expected);

describe("makamujo-obs.service", () => {
  const unit = readFileSync(OBS_UNIT, "utf-8");

  it("starts after the streaming display, so OBS never opens against a dead X server", () => {
    expect(
      hasDependency(unitDirectives(unit, "After"), "makamujo-xvfb.service"),
    ).toBe(true);
  });

  it("is part of makamujo-xvfb.service so a display restart also restarts OBS", () => {
    // OBS's hotkey thread polls its own X11 connection. Stopping Xvfb while OBS
    // keeps running breaks that connection and segfaults the libobs hotkey
    // thread (issue #1610). PartOf= propagates the restart; After= makes the
    // stop order reverse, so OBS is torn down before Xvfb.
    expect(
      hasDependency(unitDirectives(unit, "PartOf"), "makamujo-xvfb.service"),
    ).toBe(true);
  });

  it("keeps the display as a start-time dependency but not a start gate", () => {
    expect(
      hasDependency(unitDirectives(unit, "Wants"), "makamujo-xvfb.service"),
    ).toBe(true);
  });
});

describe("OBS single-instance guard", () => {
  it("asks the systemd-launched OBS to reclaim a stale instance", () => {
    // Flatpak OBS can outlive the unit's control group and keep the abstract
    // single-instance socket. Without reclaim, every restart lands on the
    // "already running" dialog and the broadcast never recovers.
    const unit = readFileSync(OBS_UNIT, "utf-8");
    expect(unitDirectives(unit, "Environment")).toContain(
      "OBS_RECLAIM_STALE_INSTANCE=1",
    );
  });

  it("runs the single-instance guard before launching OBS", () => {
    const wrapper = readFileSync("bin/x/obs", "utf-8");
    const guardIndex = wrapper.indexOf("obs-single-instance.ts");
    const launchIndex = wrapper.indexOf("--geometry");

    expect(guardIndex).toBeGreaterThanOrEqual(0);
    expect(launchIndex).toBeGreaterThan(guardIndex);
  });

  it("starts the window guard before OBS so a dialog is caught on its first frame", () => {
    // The single-instance guard keeps the known dialog from opening, but any
    // other OBS dialog (crash recovery, a runtime error) opens at the centre
    // of :10 and overlaps the XSHM crop. The window guard moves OBS windows out
    // of that crop, and must already be running when OBS maps its UI.
    const wrapper = readFileSync("bin/x/obs", "utf-8");
    const windowGuardIndex = wrapper.indexOf("obs-window-guard.ts");
    const launchIndex = wrapper.indexOf("--geometry");

    expect(windowGuardIndex).toBeGreaterThanOrEqual(0);
    expect(launchIndex).toBeGreaterThan(windowGuardIndex);
  });
});
