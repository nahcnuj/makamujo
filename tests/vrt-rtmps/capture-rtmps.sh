#!/usr/bin/env bash
set -euo pipefail

# Visual Regression Test case: capture a frame of the vigilant-fiesta stream
# received by the RTMPS server and write it next to this script as
# capture-rtmps.png. The stream is published by the OBS instance in the
# reproduced production container; no synthetic image is generated here.

project_root=$(cd "$(dirname "$0")/../.." && pwd)
cd "${project_root}"

# shellcheck source=lib/program-mock.sh
source "$(dirname "$0")/lib/program-mock.sh"

out_file=${1:-"$(dirname "$0")/capture-rtmps.png"}
stream_url=${RTMPS_CAPTURE_URL:-rtmps://127.0.0.1:1936/live/stream}

# The regression must exercise the encrypted RTMPS path. A plain RTMP URL or a
# local file would make the comparison pass without testing the reproduction.
case "${stream_url}" in
  rtmps://*) ;;
  *)
    echo "RTMPS VRT requires an rtmps:// stream URL (got ${stream_url})" >&2
    exit 1
    ;;
esac

for required_command in ffmpeg ffprobe; do
  if ! command -v "${required_command}" >/dev/null 2>&1; then
    echo "${required_command} is required" >&2
    exit 1
  fi
done

# When running against the reproduced compose stack, restart the game browser so
# this case captures the deterministic title screen (its committed baseline),
# not a play/transition frame that may already be on air.
if command -v docker >/dev/null 2>&1 && docker compose ps -q makamujo >/dev/null 2>&1; then
  if [ -n "$(docker compose ps -q makamujo 2>/dev/null || true)" ]; then
    docker compose exec -T makamujo systemctl set-environment \
      VIGILANT_FIESTA_TITLE_DWELL_MS=120000 GAME_ACTIVITY_TIMEOUT_MS=7200000 \
      VIGILANT_FIESTA_VRT_FREEZE=1 2>/dev/null || true
    docker compose exec -T makamujo systemctl stop makamujo-browser.service 2>/dev/null || true
    docker compose exec -T makamujo sh -c \
      'find /tmp -mindepth 1 -maxdepth 1 -type d -name "makamujo-game-*" -exec rm -rf -- {} +' 2>/dev/null || true
    docker compose exec -T makamujo systemctl restart makamujo-screen.service 2>/dev/null || true
    docker compose exec -T makamujo systemctl start makamujo-browser.service 2>/dev/null || true
  fi
fi
if ! command -v docker >/dev/null 2>&1; then
  echo "docker is required" >&2
  exit 1
fi

# Capture from the frozen local copy of the program page instead of the live
# site so the title screen is reproducible across external game updates.
start_program_mock
trap 'stop_program_mock' EXIT
set_program_mock_url "${program_mock_url}"
restart_program_mock_consumers

# OBS may take a while to come up after provisioning. Retry until a real
# 1280x720 frame is available instead of accepting an empty first frame.
# The reproduced overlay is animated, so also require two consecutive
# 1280x720 frames to be nearly identical before accepting one. This skips
# transitional frames that would otherwise make the SSIM comparison flaky.
# The expected frame is the title screen (green start button visible). If the
# game has already moved to the play screen, keep waiting so a stale or
# transitional play frame is never compared to the title baseline.
error_log=$(mktemp)
prev_frame=$(mktemp --suffix=.png)
trap 'stop_program_mock; rm -f "${error_log}" "${prev_frame}"' EXIT
first_error=''
attempts=0
max_attempts=90
min_stable_ssim=0.95
min_title_button_luma=35
while [ "${attempts}" -lt "${max_attempts}" ]; do
  rm -f "${out_file}"
  if ffmpeg -hide_banner -loglevel error -nostdin -y \
      -i "${stream_url}" -frames:v 1 "${out_file}" 2>"${error_log}" \
      && [ -s "${out_file}" ]; then
    dimensions=$(ffprobe -v error -select_streams v:0 \
      -show_entries stream=width,height -of csv=s=x:p=0 "${out_file}")
    if [ "${dimensions}" = "1280x720" ]; then
      ymax=$(ffmpeg -hide_banner -nostdin -i "${out_file}" -vf "signalstats,metadata=print" -f null - 2>&1 | sed -n 's/.*YMAX=\([0-9.]*\).*/\1/p' | tail -n 1 || true)
      if [ -z "${ymax}" ] || awk -v y="${ymax}" 'BEGIN { exit !(y < 50) }'; then
        echo "Frame too dark (YMAX=${ymax:-unknown}), waiting for content" >&2
        rm -f "${out_file}"
        attempts=$((attempts + 1))
        sleep 2
        continue
      fi
      title_luma=$(ffmpeg -hide_banner -nostdin -i "${out_file}" \
        -vf "crop=400:20:320:330,geq=r='255*gt(g(X,Y)-r(X,Y),10)*gt(g(X,Y)-b(X,Y),5)':g='255*gt(g(X,Y)-r(X,Y),10)*gt(g(X,Y)-b(X,Y),5)':b='255*gt(g(X,Y)-r(X,Y),10)*gt(g(X,Y)-b(X,Y),5)',signalstats,metadata=print" \
        -f null - 2>&1 | sed -n 's/.*YAVG=\([0-9.]*\).*/\1/p' | tail -n 1 || true)
      # Reject play/transition frames: the title screen's start button must be
      # visible (this case's baseline is the title screen).
      if [ -z "${title_luma}" ] || awk -v luma="${title_luma}" -v minimum="${min_title_button_luma}" 'BEGIN { exit !(luma < minimum) }'; then
        echo "Title button not visible (title YAVG=${title_luma:-unknown}), waiting for title screen" >&2
        rm -f "${out_file}"
        attempts=$((attempts + 1))
        sleep 2
        continue
      fi
      if [ -s "${prev_frame}" ]; then
        if cmp -s "${prev_frame}" "${out_file}"; then
          echo "Captured RTMPS frame to ${out_file}"
          exit 0
        fi
        ssim_log=$(mktemp)
        if ffmpeg -hide_banner -nostdin -i "${prev_frame}" -i "${out_file}" \
            -lavfi '[0:v][1:v]ssim' -f null - >/dev/null 2>"${ssim_log}"; then
          score=$(grep -o 'All:[0-9.]*' "${ssim_log}" | tail -n 1 | cut -d: -f2 || true)
          rm -f "${ssim_log}"
          if [ -n "${score}" ] && awk -v score="${score}" -v minimum="${min_stable_ssim}" 'BEGIN { exit !(score >= minimum) }'; then
            echo "Captured RTMPS frame to ${out_file}"
            exit 0
          fi
        else
          rm -f "${ssim_log}"
        fi
      fi
      cp "${out_file}" "${prev_frame}"
    else
      echo "Unexpected captured frame size: ${dimensions}" >&2
    fi
  elif [ -z "${first_error}" ] && [ -s "${error_log}" ]; then
    first_error=$(cat "${error_log}")
  fi
  attempts=$((attempts + 1))
  sleep 2
done

echo "Failed to capture a 1280x720 frame from ${stream_url}" >&2
if [ -n "${first_error}" ]; then
  echo "First ffmpeg error:" >&2
  printf '%s\n' "${first_error}" >&2
fi
exit 1
