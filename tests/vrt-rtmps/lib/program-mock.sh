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
    cd /opt/src/makamujo/tests/fixtures/vigilant-fiesta-program-mock
    nohup python3 -m http.server 18777 --bind 127.0.0.1 \
      >/tmp/makamujo-vrt-program-mock.log 2>&1 </dev/null &
    echo $! >"${pid_file}"
  '
  local attempt=0
  while [ "${attempt}" -lt 30 ]; do
    if docker compose exec -T makamujo curl -fsS \
      "http://127.0.0.1:18777/vigilant-fiesta/index.html" >/dev/null 2>&1; then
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
  docker compose exec -T makamujo systemctl set-environment \
    GAME_HOME_URL="${game_home_url}" \
    VIGILANT_FIESTA_HOME_URL="${game_home_url}"
}

restart_program_mock_consumers() {
  # makamujo-screen.service runs the agent (VIGILANT_FIESTA_HOME_URL);
  # makamujo-browser.service drives the game browser (GAME_HOME_URL).
  docker compose exec -T makamujo systemctl restart makamujo-screen.service
  docker compose exec -T makamujo systemctl stop makamujo-browser.service
  docker compose exec -T makamujo sh -c \
    'find /tmp -mindepth 1 -maxdepth 1 -type d -name "makamujo-game-*" -exec rm -rf -- {} +'
  docker compose exec -T makamujo systemctl start makamujo-browser.service
}
