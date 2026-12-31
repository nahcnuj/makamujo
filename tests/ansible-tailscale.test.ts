import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf-8");

test("Tailscale SSH stays disabled so sshd handles CI deploy keys", () => {
  const task = read("ansible/playbooks/tasks/ensure_tailscale_ssh_off.yml");
  // ansible.builtin.command has no shell, so `command -v` cannot be used here.
  expect(task).toContain("ansible.builtin.command: tailscale version");
  expect(task).not.toContain("command -v tailscale");
  expect(task).toContain("tailscale set --ssh=false");
  expect(task).toContain("when: tailscale_binary.rc == 0");
  // Running this over a Tailscale SSH session makes `tailscale set` refuse to
  // disable SSH to avoid dropping the current session. That refusal must not
  // fail the deploy; the host-local timer disables SSH out-of-band.
  expect(task).toContain("lose-ssh");
  expect(task).toContain("aborted, no changes made");
  expect(task).toContain("failed_when:");
});

test("both initial Tailscale setup and CD enforce Tailscale SSH off", () => {
  expect(read("ansible/playbooks/0_tailscale.yml")).toContain(
    "tasks/ensure_tailscale_ssh_off.yml",
  );
  expect(read("ansible/playbooks/0_tailscale.yml")).not.toContain("- --ssh");

  const deploy = read("ansible/playbooks/2_makamujo.yml");
  const enforcementIndex = deploy.indexOf("tasks/ensure_tailscale_ssh_off.yml");
  const cloneIndex = deploy.indexOf("Clone makamujo repository");
  expect(enforcementIndex).toBeGreaterThanOrEqual(0);
  expect(cloneIndex).toBeGreaterThanOrEqual(0);
  expect(enforcementIndex).toBeLessThan(cloneIndex);
});

test("a host-local systemd timer disables Tailscale SSH between deploys", () => {
  // A re-enabled Tailscale SSH blocks CI SSH, so CD cannot reach the host to
  // apply ensure_tailscale_ssh_off.yml again (issues #1851, #1853, #1861).
  const service = read("etc/systemd/makamujo-tailscale-ssh-off.service");
  expect(service).toContain("ExecStart=/usr/bin/tailscale set --ssh=false");
  expect(service).toContain("ConditionPathExists=/usr/bin/tailscale");
  expect(service).toContain("After=tailscaled.service");
  expect(service).toContain("Type=oneshot");

  const timer = read("etc/systemd/makamujo-tailscale-ssh-off.timer");
  expect(timer).toContain("Unit=makamujo-tailscale-ssh-off.service");
  expect(timer).toContain("OnBootSec=1min");
  expect(timer).toContain("OnUnitActiveSec=5min");
  expect(timer).toContain("WantedBy=timers.target");
});

test("Ansible installs and enables the host-local Tailscale SSH timer", () => {
  const tasks = read("ansible/playbooks/tasks/ensure_tailscale_ssh_off.yml");
  expect(tasks).toContain("makamujo-tailscale-ssh-off.service");
  expect(tasks).toContain("makamujo-tailscale-ssh-off.timer");
  expect(tasks).toContain("daemon_reload: true");
  expect(tasks).toContain("name: makamujo-tailscale-ssh-off.timer");
  expect(tasks).toContain("enabled: true");
  expect(tasks).toContain("state: started");
  expect(tasks).toContain("when: tailscale_binary.rc == 0");
});
