import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const unitDirectives = (unit: string, key: string): string[] =>
  unit
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith(`${key}=`))
    .flatMap((line) => line.slice(key.length + 1).split(/\s+/))
    .filter((value) => value.length > 0);

const screenUnit = readFileSync("etc/systemd/makamujo-screen.service", "utf-8");
const browserUnit = readFileSync(
  "etc/systemd/makamujo-browser.service",
  "utf-8",
);
const obsUnit = readFileSync("etc/systemd/makamujo-obs.service", "utf-8");
const xvfbUnit = readFileSync("etc/systemd/makamujo-xvfb.service", "utf-8");
const x11vncUnit = readFileSync("etc/systemd/makamujo-x11vnc.service", "utf-8");
const desktopPlaybook = readFileSync(
  "ansible/playbooks/0_desktop.yml",
  "utf-8",
);

describe("automatic start after a server reboot", () => {
  it("enables every app unit at boot independently of the bundle unit", () => {
    // makamujo.service is a oneshot bundle that ansible does not install, so
    // Wants= there is not enough: each app unit must be enabled itself.
    for (const unit of [screenUnit, browserUnit, obsUnit]) {
      expect(unitDirectives(unit, "WantedBy")).toContain("multi-user.target");
    }
  });

  it("pulls the display in before the screen server", () => {
    expect(unitDirectives(screenUnit, "After")).toContain(
      "makamujo-xvfb.service",
    );
    expect(unitDirectives(screenUnit, "Wants")).toContain(
      "makamujo-xvfb.service",
    );
  });

  it("pulls the screen server in before the game browser", () => {
    expect(unitDirectives(browserUnit, "After")).toContain(
      "makamujo-screen.service",
    );
    expect(unitDirectives(browserUnit, "Wants")).toContain(
      "makamujo-screen.service",
    );
  });

  it("pulls the game browser in before OBS", () => {
    // OBS captures :10 at boot. If it starts before the browser maps its
    // window, the delivered picture stays blank/menu until a manual restart.
    expect(unitDirectives(obsUnit, "After")).toContain(
      "makamujo-browser.service",
    );
    expect(unitDirectives(obsUnit, "Wants")).toContain(
      "makamujo-browser.service",
    );
    expect(unitDirectives(obsUnit, "After")).toContain("makamujo-xvfb.service");
  });

  it("keeps watched app units recoverable unattended (no start-limit burst)", () => {
    // The remote health check reports these as service-down when inactive. A
    // default start-limit burst would leave them inactive after quick crashes,
    // which is exactly the incident this guards against.
    for (const unit of [screenUnit, browserUnit, obsUnit]) {
      expect(unitDirectives(unit, "StartLimitIntervalSec")).toContain("0");
      expect(unitDirectives(unit, "Restart")).toContain("always");
    }
  });
  it("lets the shared PipeWire unit retry unattended instead of settling into failed", () => {
    // All three watched app units have Requires=/PartOf= on makamujo-pipewire.
    // A start-limit burst leaves pipewire in `failed` and takes the whole app
    // stack down with it (issue #1874); RestartSec already throttles the loop.
    const pipewireUnit = readFileSync(
      "etc/systemd/makamujo-pipewire.service",
      "utf-8",
    );
    for (const unit of [pipewireUnit, desktopPlaybook]) {
      expect(unitDirectives(unit, "StartLimitIntervalSec")).toContain("0");
      expect(unitDirectives(unit, "StartLimitBurst")).toEqual([]);
      expect(unitDirectives(unit, "Restart")).toContain("on-failure");
      expect(unitDirectives(unit, "RestartSec")).toContain("5");
    }
  });

  it("keeps the freeze watchdog's unit out of restart propagation", () => {
    // Requires= propagates explicit restarts: restarting xvfb in the recovery
    // ladder would restart the server (the watchdog's own process) first and
    // skip the remaining rungs. Wants= only orders the boot start.
    expect(unitDirectives(screenUnit, "Requires")).not.toContain(
      "makamujo-xvfb.service",
    );
    for (const unit of [browserUnit, obsUnit]) {
      expect(unitDirectives(unit, "Requires")).not.toContain(
        "makamujo-screen.service",
      );
    }
  });

  it("deploys the app units in the same order after a reboot", () => {
    const playbook = readFileSync("ansible/playbooks/2_makamujo.yml", "utf-8");
    const section = playbook.slice(
      playbook.indexOf("- name: Enable and start makamujo app units"),
    );
    const positions = [
      "makamujo-screen.service",
      "makamujo-browser.service",
      "makamujo-obs.service",
    ].map((unit) => section.indexOf(unit));
    expect(positions.every((position) => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("enables the streaming display itself at boot", () => {
    const playbook = readFileSync("ansible/playbooks/0_desktop.yml", "utf-8");
    const section = playbook.slice(
      playbook.indexOf("- name: Enable and start makamujo-xvfb"),
    );
    expect(section).toContain("enabled: true");
  });
});

describe("CPU budget for the picture pipeline", () => {
  it("gives the game browser headroom at the same priority as OBS", () => {
    // 2027-01-02 (#1953): OBS at Nice=-10 / CPUQuota=400% out-ranked the game
    // browser (Nice=-5 / CPUQuota=100%), so software CEF + encoding starved
    // the very frames XSHM was capturing.
    expect(unitDirectives(browserUnit, "CPUQuota")).toContain("200%");
    expect(unitDirectives(browserUnit, "Nice")).toContain("-10");
    expect(unitDirectives(obsUnit, "CPUQuota")).toContain("300%");
    expect(unitDirectives(obsUnit, "Nice")).toContain("-10");
  });

  it("balances cgroup CPUWeight, not just Nice, between the browser and OBS", () => {
    // 2027-01-02 (#1958): #1955 equalized Nice=-10 but left the browser at the
    // default CPUWeight=100 against OBS's CPUWeight=1000. Under CPU saturation
    // cgroup v2 splits CPU by weight, so OBS still took 10x the browser's CPU
    // and the picture starved to 0 fps while audio and the media clock ran.
    const browserWeight = unitDirectives(browserUnit, "CPUWeight");
    const obsWeight = unitDirectives(obsUnit, "CPUWeight");
    expect(browserWeight).toEqual(["1000"]);
    expect(obsWeight).toEqual(["1000"]);
  });

  it("prioritizes the :10 X server that answers OBS's blocking XSHM capture", () => {
    // OBS's xshm_video_tick waits synchronously on xcb_shm_get_image_reply;
    // a Nice=0 / CPUWeight=100 Xvfb loses to both Nice=-10 consumers and can
    // stall the entire composite (issue #1958).
    expect(unitDirectives(xvfbUnit, "CPUAccounting")).toContain("yes");
    expect(unitDirectives(xvfbUnit, "CPUWeight")).toEqual(
      unitDirectives(browserUnit, "CPUWeight"),
    );
    expect(unitDirectives(xvfbUnit, "Nice")).toEqual(
      unitDirectives(browserUnit, "Nice"),
    );

    // x11vnc polls :10 even without a viewer; monitoring must never out-rank
    // the display, browser or encoder.
    expect(Number(unitDirectives(x11vncUnit, "CPUWeight")[0])).toBeLessThan(
      Number(unitDirectives(xvfbUnit, "CPUWeight")[0]),
    );
    expect(Number(unitDirectives(x11vncUnit, "Nice")[0])).toBeGreaterThan(
      Number(unitDirectives(xvfbUnit, "Nice")[0]),
    );
  });

  it("installs the :10 display and VNC units from repo files, not inline playbook content", () => {
    for (const unit of ["makamujo-xvfb.service", "makamujo-x11vnc.service"]) {
      const destIndex = desktopPlaybook.indexOf(
        `dest: /etc/systemd/system/${unit}`,
      );
      expect(destIndex).toBeGreaterThanOrEqual(0);
      const taskStart = desktopPlaybook
        .slice(0, destIndex)
        .lastIndexOf("- name:");
      const taskEnd = desktopPlaybook.indexOf("\n    - name:", destIndex);
      const task = desktopPlaybook.slice(taskStart, taskEnd);
      expect(task).toContain(
        `src: "{{ playbook_dir }}/../../etc/systemd/${unit}"`,
      );
      expect(task).not.toContain("content: |");
    }

    // CD runs only 2_makamujo.yml, so it must refresh these repo files too
    // before restarting the streaming infra.
    const deploy = readFileSync("ansible/playbooks/2_makamujo.yml", "utf-8");
    const installIndex = deploy.indexOf(
      "Install makamujo :10 display and VNC units from repo",
    );
    const restartIndex = deploy.indexOf("- name: Restart streaming infra");
    expect(installIndex).toBeGreaterThanOrEqual(0);
    expect(installIndex).toBeLessThan(restartIndex);
    const installBlock = deploy.slice(installIndex, restartIndex);
    // Copy from the controller's checkout, not `remote_src` from
    // /opt/src/makamujo: the provisioned CI image can still hold an older
    // checkout that lacks these units (2027-01-02, PR #1952).
    expect(installBlock).toContain(
      'src: "{{ playbook_dir }}/../../etc/systemd/{{ item }}"',
    );
    expect(installBlock).not.toContain("remote_src:");
    for (const unit of ["makamujo-xvfb.service", "makamujo-x11vnc.service"]) {
      expect(installBlock).toContain(unit);
    }
  });
});

describe("scheduled external health check", () => {
  const workflow = readFileSync(".github/workflows/stream-health.yml", "utf-8");

  it("runs on a schedule and can be triggered manually", () => {
    expect(workflow).toMatch(/cron:\s*"\*\/15 \* \* \* \*"/);
    expect(workflow).toContain("workflow_dispatch:");
  });

  it("probes SSH and the delivered stream through the testable entry points", () => {
    expect(workflow).toContain("bun bin/remote-health-check.ts");
    expect(workflow).toContain("bun run scripts/check-stream.ts");
    expect(workflow).toContain("bun bin/report-health-incident.ts");
  });

  it("recovers a frozen delivered stream on every unhealthy detection", () => {
    expect(workflow).toContain("bun bin/remote-recover-stream.ts");
    const recoveryStep = workflow.slice(
      workflow.indexOf("name: Recover a frozen delivered stream"),
    );
    expect(recoveryStep).toContain(
      "if: steps.stream-check.outcome == 'failure'",
    );
    expect(recoveryStep).toContain("continue-on-error: true");
  });

  it("has permission to file the deduplicated incident issue", () => {
    expect(workflow).toContain("issues: write");
    expect(workflow).toContain("GH_REPO: ");
    expect(workflow).toContain("github.repository");
  });

  it("closes stream-health issues when the corresponding check passes", () => {
    expect(workflow).toContain("bun bin/resolve-health-issues.ts");
    expect(workflow).toContain(
      "HEALTH_RESOLVE_KINDS: ssh-unreachable,service-down",
    );
    expect(workflow).toContain("HEALTH_RESOLVE_KINDS: stream-unhealthy");
  });
});
