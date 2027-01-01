#!/usr/bin/env bash
set -euo pipefail

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo_root="$(cd "${script_dir}/.." && pwd)"

: "${VPS_SSH_HOST:?VPS_SSH_HOST is required}"

ansible_user="${VPS_SSH_USER:-root}"
key_file="${ANSIBLE_SSH_PRIVATE_KEY_FILE:-${HOME}/.ssh/id_deploy}"
# CD must converge the desktop/display units too, not only the app: the
# split-display change edited 0_desktop.yml (Xvfb :10 resolution) and never
# reached the host because only 2_makamujo.yml ran.
playbooks=()
if [ -n "${DEPLOY_PLAYBOOK:-}" ]; then
  playbooks=("${DEPLOY_PLAYBOOK}")
else
  playbooks=(
    "${repo_root}/ansible/playbooks/0_desktop.yml"
    "${repo_root}/ansible/playbooks/2_makamujo.yml"
  )
fi
for i in "${!playbooks[@]}"; do
  if [ "${playbooks[i]}" = "${playbooks[i]#/}" ]; then
    playbooks[i]="${repo_root}/${playbooks[i]}"
  fi
done

ansible_dir="${repo_root}/ansible"
export ANSIBLE_CONFIG="${ANSIBLE_CONFIG:-${ansible_dir}/ansible.cfg}"
export ANSIBLE_HOST_KEY_CHECKING="${ANSIBLE_HOST_KEY_CHECKING:-False}"
export ANSIBLE_SSH_COMMON_ARGS="${ANSIBLE_SSH_COMMON_ARGS:--o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=10 -o ServerAliveInterval=15 -o ServerAliveCountMax=3}"

cd "${ansible_dir}"

attempt=0
max_attempts=3
until ansible-playbook "${playbooks[@]}" \
  -i "${ansible_dir}/inventory/hosts.yml" \
  --vault-password-file "${ansible_dir}/.vault_pass" \
  -e "ansible_host=${VPS_SSH_HOST}" \
  -e "ansible_user=${ansible_user}" \
  -e "ansible_ssh_private_key_file=${key_file}" \
  "$@"
do
  attempt=$((attempt + 1))
  if [ "${attempt}" -ge "${max_attempts}" ]; then
    exit 1
  fi
  sleep 10
done
