import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string): string => readFileSync(path, "utf-8");

test("Tailscale SSH stays disabled so sshd handles CI deploy keys", () => {
  const task = read("ansible/playbooks/tasks/ensure_tailscale_ssh_off.yml");
  expect(task).toContain("tailscale set --ssh=false");
  expect(task).toContain("when: tailscale_binary.rc == 0");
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
