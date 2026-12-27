#!/usr/bin/env bash
set -euo pipefail
backup_dir="${BACKUP_DIR:-/var/backups/nosvel}"
latest="$(ls -t "$backup_dir"/music-*.tar.gz.gpg 2>/dev/null | head -1 || true)"
if [ -z "$latest" ]; then
  echo "no backup found in $backup_dir" >&2
  exit 1
fi
tmp="$(mktemp -d /var/tmp/nosvel-restore-drill.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
script_dir="$(cd "$(dirname "$0")" && pwd)"
"$script_dir/restore-drill.sh" "$latest" "$tmp/out"
echo "restore drill passed: $(basename "$latest")"
