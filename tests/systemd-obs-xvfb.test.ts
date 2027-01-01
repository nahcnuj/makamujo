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

  it("does not start the window guard, because OBS windows cannot reach the capture", () => {
    // Split-display design: the OBS window (and any dialog it opens) lives on
    // :11, shared with reserve.ts, while the XSHM source captures :10 via its
    // advanced "server" setting. A dialog therefore cannot overlap the
    // broadcast, so the old window guard that moved OBS windows out of the
    // :10 crop is unnecessary and must not be started.
    const wrapper = readFileSync("bin/x/obs", "utf-8");
    const unit = readFileSync(OBS_UNIT, "utf-8");

    expect(wrapper).not.toContain("obs-window-guard.ts");
    expect(wrapper).toContain("export DISPLAY=:11");
    expect(unitDirectives(unit, "Environment")).toContain("DISPLAY=:11");
    expect(
      hasDependency(
        unitDirectives(unit, "Wants"),
        "makamujo-login-xvfb.service",
      ),
    ).toBe(true);
  });
});
