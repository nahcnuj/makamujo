#!/usr/bin/env bash
# Shared helper for serving the frozen vigilant-fiesta program page inside the
# reproduced container. RTMPS VRT cases use this local mock instead of the live
# program page so external site updates, ads and analytics cannot destabilize
# the captures.

program_mock_port=18777
program_mock_url="http://127.0.0.1:${program_mock_port}/vigilant-fiesta/"

start_program_mock() {
  docker compose exec -T makamujo sh -c '
    set -eu
    pid_file=/tmp/makamujo-vrt-program-mock.pid
    if [ -f "${pid_file}" ]; then
      kill "$(cat "${pid_file}")" 2>/dev/null || true
      rm -f "${pid_file}"
    fi
    cd /opt/src/makamujo
    PROGRAM_MOCK_PORT="${1}" nohup /root/.bun/bin/bun run \
      tests/fixtures/vigilant-fiesta-program-mock.ts \
      >/tmp/makamujo-vrt-program-mock.log 2>&1 </dev/null &
    echo $! >"${pid_file}"
  ' sh "${program_mock_port}"
  local attempt=0
  while [ "${attempt}" -lt 30 ]; do
    if docker compose exec -T makamujo curl -fsS \
      "${program_mock_url}index.html" >/dev/null 2>&1; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  echo "VRT: local program page mock did not become ready" >&2
  docker compose exec -T makamujo cat /tmp/makamujo-vrt-program-mock.log >&2 || true
  return 1
}

stop_program_mock() {
  docker compose exec -T makamujo sh -c '
    pid_file=/tmp/makamujo-vrt-program-mock.pid
    if [ -f "${pid_file}" ]; then
      kill "$(cat "${pid_file}")" 2>/dev/null || true
      rm -f "${pid_file}"
    fi
  ' >/dev/null 2>&1 || true
}

set_program_mock_url() {
  local game_home_url=$1
  # Disable the live niconama watch page during VRT so real broadcast stats
  # (viewers / comments / ad+gift pts) do not leak into the captured overlay.
  docker compose exec -T makamujo systemctl set-environment \
    GAME_HOME_URL="${game_home_url}" \
    VIGILANT_FIESTA_HOME_URL="${game_home_url}" \
    NICONAMA_WATCH_PAGE_DISABLED=1
}

wait_for_overlay_ready() {
  local attempt=0
  while [ "${attempt}" -lt 60 ]; do
    if docker compose exec -T makamujo curl -fsS http://127.0.0.1:7777/ >/dev/null 2>&1 \
       && docker compose exec -T makamujo curl -fsS http://127.0.0.1:7777/frontend.js >/dev/null 2>&1; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 2
  done
  echo "VRT: overlay page was not ready before reloading OBS" >&2
  return 1
}

restart_program_mock_consumers() {
  # makamujo-screen.service runs the agent (VIGILANT_FIESTA_HOME_URL);
  # makamujo-browser.service drives the game browser (GAME_HOME_URL).
  docker compose exec -T makamujo systemctl restart makamujo-screen.service
  docker compose exec -T makamujo systemctl stop makamujo-browser.service
  docker compose exec -T makamujo sh -c \
    'find /tmp -mindepth 1 -maxdepth 1 -type d -name "makamujo-game-*" -exec rm -rf -- {} +'
  docker compose exec -T makamujo systemctl start makamujo-browser.service

  # OBS's browser source loads the overlay page (http://127.0.0.1:7777/) once
  # at startup. Restarting makamujo-screen.service drops that connection and
  # leaves the browser source black until OBS is reloaded, so wait for the
  # overlay build to be ready and then restart OBS before capturing frames.
  wait_for_overlay_ready
  docker compose exec -T makamujo systemctl restart makamujo-obs.service
  local attempt=0
  while [ "${attempt}" -lt 30 ]; do
    if docker compose exec -T makamujo systemctl is-active --quiet makamujo-obs.service; then
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 1
  done
  echo "VRT: OBS did not become active after reloading the overlay" >&2
  return 1
}
