import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

test("Ansible playbook configures makamujo-audio.sh with correct PulseAudio env vars", () => {
  const playbookPath = "ansible/playbooks/0_desktop.yml";
  const playbookContent = readFileSync(playbookPath, "utf-8");

  // 1. Playbook内に makamujo-audio.sh のデプロイタスクが存在すること
  expect(playbookContent).toContain("dest: /etc/profile.d/makamujo-audio.sh");

  // 2. そのタスクの実装（content または src）から、実際のファイル中身を取得する
  const lines = playbookContent.split("\n");
  const destLineIndex = lines.findIndex((line) =>
    line.includes("dest: /etc/profile.d/makamujo-audio.sh"),
  );
  expect(destLineIndex).toBeGreaterThanOrEqual(0);

  let deployedContent = "";
  let usesContent = false;
  let usesSrc = false;

  // タスクのブロック内を探索
  const searchStart = Math.max(0, destLineIndex - 2);
  const searchEnd = Math.min(lines.length, destLineIndex + 10);
  for (let i = searchStart; i < searchEnd; i++) {
    const line = lines[i];
    if (line === undefined) continue;

    // content: が見つかった場合
    if (line.trim().startsWith("content: |")) {
      usesContent = true;
      let j = i + 1;
      while (j < lines.length) {
        const contentLine = lines[j];
        if (
          contentLine === undefined ||
          !contentLine.startsWith(" ".repeat(10))
        ) {
          break;
        }
        deployedContent += `${contentLine.trimStart()}\n`;
        j++;
      }
      break;
    }

    // src: が見つかった場合
    if (line.trim().startsWith("src: ")) {
      usesSrc = true;
      const srcMatch = line.match(/src:\s*(.+)$/);
      const rawSrc = srcMatch?.[1];
      if (rawSrc !== undefined) {
        let srcPath = rawSrc.replace(/['"]/g, "").trim();
        // {{ playbook_dir }} を実際のパスに置換
        if (srcPath.includes("{{ playbook_dir }}")) {
          srcPath = srcPath.replace("{{ playbook_dir }}", "ansible/playbooks");
        }
        expect(existsSync(srcPath)).toBe(true);
        deployedContent = readFileSync(srcPath, "utf-8");
      }
      break;
    }
  }

  expect(usesContent || usesSrc).toBe(true);

  // 3. 展開されるファイルの中身に、必要な2つの環境変数が含まれていること
  expect(deployedContent).toContain("export XDG_RUNTIME_DIR=/run/user/0");
  expect(deployedContent).toContain(
    "export PULSE_RUNTIME_PATH=/run/user/0/pulse",
  );
});

test("Flatpak OBS uses the standard Pulse socket without conflicting binds", () => {
  const playbookContent = readFileSync(
    "ansible/playbooks/2_makamujo.yml",
    "utf-8",
  );
  const wrapperContent = readFileSync("bin/obs-studio", "utf-8");
  const resetIndex = playbookContent.indexOf(
    "flatpak override com.obsproject.Studio --system --reset",
  );
  const configureMatch = playbookContent.match(
    /flatpak override com\.obsproject\.Studio\s*\n\s*--system\s*\n\s*--socket=pulseaudio/,
  );
  const configureIndex = configureMatch?.index ?? -1;
  const verifyIndex = playbookContent.indexOf(
    `test -S "\${PULSE_SERVER#unix:}"`,
  );

  expect(resetIndex).toBeGreaterThanOrEqual(0);
  expect(configureIndex).toBeGreaterThan(resetIndex);
  expect(verifyIndex).toBeGreaterThan(configureIndex);
  expect(playbookContent).not.toContain("--nosocket=pulseaudio");
  expect(playbookContent).not.toContain("--filesystem=/run/user/0/pulse");
  expect(wrapperContent).toContain("--socket=pulseaudio");
  expect(wrapperContent).not.toContain("--filesystem=/run/user/0/pulse");
  expect(wrapperContent).not.toContain("--env=PULSE_SERVER=");
  expect(wrapperContent).not.toContain("--env=PULSE_RUNTIME_PATH=");
});

test("CD supplies Pulse env vars so Flatpak verification works over Tailscale SSH", () => {
  const playbookContent = readFileSync(
    "ansible/playbooks/2_makamujo.yml",
    "utf-8",
  );
  const environmentStart = playbookContent.indexOf("  environment:");
  const tasksStart = playbookContent.indexOf("  tasks:");
  const environment = playbookContent.slice(environmentStart, tasksStart);

  // Tailscale SSH has no PAM/login shell, so these cannot be inherited from
  // the SSH session (issue #1906).
  expect(environment).toContain("XDG_RUNTIME_DIR: /run/user/0");
  expect(environment).toContain("PULSE_SERVER: unix:/run/user/0/pulse/native");
  expect(environment).toContain("PULSE_RUNTIME_PATH: /run/user/0/pulse");
});

test("Flatpak Pulse verification passes the same Pulse env as the OBS unit", () => {
  const playbookContent = readFileSync(
    "ansible/playbooks/2_makamujo.yml",
    "utf-8",
  );
  const obsUnitContent = readFileSync(
    "etc/systemd/makamujo-obs.service",
    "utf-8",
  );
  const verifyIndex = playbookContent.indexOf(
    "- name: Verify OBS Flatpak can access the Pulse socket",
  );
  expect(verifyIndex).toBeGreaterThanOrEqual(0);
  const nextTaskIndex = playbookContent.indexOf(
    "\n        - name:",
    verifyIndex + 1,
  );
  const verifyTask = playbookContent.slice(verifyIndex, nextTaskIndex);

  // Without PULSE_SERVER on the task, `${PULSE_SERVER#unix:}` expands to an
  // empty string inside `sh -c` and `test -S ""` fails, aborting CD after it
  // stopped the app units (issue #1908).
  expect(verifyTask).toContain("XDG_RUNTIME_DIR: /run/user/0");
  expect(verifyTask).toContain("PULSE_SERVER: unix:/run/user/0/pulse/native");
  expect(obsUnitContent).toContain(
    "Environment=PULSE_SERVER=unix:/run/user/0/pulse/native",
  );
  expect(obsUnitContent).toContain("Environment=XDG_RUNTIME_DIR=/run/user/0");
});

test("a failed CD deploy restores app units before releasing the deploy marker", () => {
  const playbookContent = readFileSync(
    "ansible/playbooks/2_makamujo.yml",
    "utf-8",
  );
  const alwaysIndex = playbookContent.indexOf("      always:");
  expect(alwaysIndex).toBeGreaterThanOrEqual(0);
  const alwaysBlock = playbookContent.slice(alwaysIndex);
  const restoreIndex = alwaysBlock.indexOf(
    "- name: Restore makamujo app units after a failed deploy",
  );
  const clearIndex = alwaysBlock.indexOf(
    "- name: Clear CD deploy window marker",
  );
  expect(restoreIndex).toBeGreaterThanOrEqual(0);
  expect(clearIndex).toBeGreaterThan(restoreIndex);

  const restoreTask = alwaysBlock.slice(restoreIndex, clearIndex);
  expect(restoreTask).toContain("state: started");
  for (const unit of [
    "makamujo-screen.service",
    "makamujo-browser.service",
    "makamujo-obs.service",
  ]) {
    expect(restoreTask).toContain(unit);
  }
});
