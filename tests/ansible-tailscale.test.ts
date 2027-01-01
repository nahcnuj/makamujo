import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf-8");

test("Tailscale SSH stays enabled for CI and Yun access", () => {
  const task = read("ansible/playbooks/tasks/ensure_tailscale_ssh_on.yml");
  expect(task).toContain("ansible.builtin.command: tailscale version");
  expect(task).not.toContain("command -v tailscale");
  expect(task).toContain("tailscale set --ssh=true --accept-risk=lose-ssh");
  expect(task).toContain("when: tailscale_binary.rc == 0");
  expect(task).not.toContain(
    "ansible.builtin.command: tailscale set --ssh=false",
  );
});

test("the old Tailscale SSH-off units are stopped and removed", () => {
  const task = read("ansible/playbooks/tasks/ensure_tailscale_ssh_on.yml");
  for (const unit of [
    "makamujo-tailscale-ssh-off.timer",
    "makamujo-tailscale-ssh-off.service",
  ]) {
    expect(task).toContain(unit);
    expect(existsSync(`etc/systemd/${unit}`)).toBe(false);
  }
  expect(task).toContain("state: stopped");
  expect(task).toContain("enabled: false");
  expect(task).toContain("state: absent");
  expect(task).toContain("daemon_reload: true");
  expect(
    existsSync("ansible/playbooks/tasks/ensure_tailscale_ssh_off.yml"),
  ).toBe(false);
});

test("both initial Tailscale setup and CD enforce Tailscale SSH on", () => {
  const initial = read("ansible/playbooks/0_tailscale.yml");
  const deploy = read("ansible/playbooks/2_makamujo.yml");
  expect(initial).toContain("tasks/ensure_tailscale_ssh_on.yml");
  const enforcementIndex = deploy.indexOf("tasks/ensure_tailscale_ssh_on.yml");
  const cloneIndex = deploy.indexOf("Clone makamujo repository");
  expect(enforcementIndex).toBeGreaterThanOrEqual(0);
  expect(cloneIndex).toBeGreaterThanOrEqual(0);
  expect(enforcementIndex).toBeLessThan(cloneIndex);
  for (const playbook of [initial, deploy]) {
    expect(playbook).toContain("Keep Tailscale SSH enabled");
    expect(playbook).not.toContain("Keep Tailscale SSH disabled");
    expect(playbook).not.toContain(
      "ansible.builtin.command: tailscale set --ssh=false",
    );
  }
});
