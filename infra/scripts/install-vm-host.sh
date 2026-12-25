#!/usr/bin/env bash
set -euo pipefail
# Apply host-side ownership, permissions and systemd units for the Nosvel VM.
# Run as root on the VM: sudo /opt/music-community/infra/scripts/install-vm-host.sh
ROOT="${ROOT:-/opt/music-community}"
DATA="${ROOT}/infra/compose/data"
if [ "${EUID}" -ne 0 ]; then
  echo "run as root" >&2
  exit 1
fi
groupadd -f musicmembers
GID="$(getent group musicmembers | cut -d: -f3)"
if ! id -u musicapp >/dev/null 2>&1; then
  useradd -u 1012 -g "${GID}" -M -s /usr/sbin/nologin musicapp
fi
mkdir -p "${DATA}/app" "${DATA}/app/uploads" "${DATA}/alerts" "${DATA}/provision/request" "${DATA}/provision/done"
chown 1012:"${GID}" "${DATA}/app" "${DATA}/alerts" "${DATA}/provision/request" "${DATA}/provision/done"
chmod 750 "${DATA}/app" "${DATA}/app/uploads" "${DATA}/alerts"
chmod 2770 "${DATA}/provision/request" "${DATA}/provision/done"

while IFS=: read -r name _ uid _ _ home _; do
  case "${name}" in
    m-*)
      uuid="$(basename "${home}")"
      dir="/srv/music/member/${uuid}/music"
      if [ -d "${dir}" ]; then
        chown -R "${uid}:${GID}" "${dir}"
        find "${dir}" -type d -exec chmod 2775 {} +
        find "${dir}" -type f -exec chmod 0660 {} +
      fi
      ;;
  esac
done < <(getent passwd)

install -m 755 "${ROOT}/infra/scripts/provision-member.sh" /usr/local/sbin/provision-member
for unit in music-provision.path music-provision.service nosvel-reverse-tunnel.service; do
  install -m 644 "${ROOT}/infra/systemd/${unit}" "/etc/systemd/system/${unit}"
done
systemctl daemon-reload
systemctl enable music-provision.path nosvel-reverse-tunnel.service
systemctl start music-provision.path
systemctl start nosvel-reverse-tunnel.service
echo "host setup applied"
