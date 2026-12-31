import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf-8");

test("Tailscale SSH stays enabled for CI and Yun access", () => {
  const task = read("ansible/playbooks/tasks/ensure_tailscale_ssh_on.yml");
  expect(task).toContain("ansible.builtin.command: tailscale version");
  expect(task).not.toContain("command -v tailscale");
  expect(task).toContain("tailscale set --ssh=true");
  expect(task).toContain("when: tailscale_binary.rc == 0");
  expect(task).toContain("makamujo-tailscale-ssh-off.timer");
});

test("both initial Tailscale setup and CD enforce Tailscale SSH on", () => {
  expect(read("ansible/playbooks/0_tailscale.yml")).toContain(
    "tasks/ensure_tailscale_ssh_on.yml",
  );
  const deploy = read("ansible/playbooks/2_makamujo.yml");
  const enforcementIndex = deploy.indexOf("tasks/ensure_tailscale_ssh_on.yml");
  const cloneIndex = deploy.indexOf("Clone makamujo repository");
  expect(enforcementIndex).toBeGreaterThanOrEqual(0);
  expect(cloneIndex).toBeGreaterThanOrEqual(0);
  expect(enforcementIndex).toBeLessThan(cloneIndex);
});
