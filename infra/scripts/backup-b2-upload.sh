#!/usr/bin/env bash
set -euo pipefail

src="${BACKUP_MIRROR_DIR:-/var/backups/nosvel}"
remote="${B2_BACKUP_REMOTE:-b2nosvel:your-bucket/backups}"
rclone_bin="${RCLONE_BIN:-rclone}"
config="${RCLONE_CONFIG:-$HOME/.config/rclone/rclone.conf}"

if [ ! -d "$src" ]; then
  echo "backup dir not found: $src" >&2
  exit 1
fi
if [ ! -r "$config" ]; then
  echo "rclone config not readable: $config" >&2
  exit 1
fi

exec "$rclone_bin" --config "$config" copy "$src" "$remote" \
  --include 'music-*.tar.gz.gpg' \
  --no-traverse \
  --retries 3 \
  --low-level-retries 5 \
  --contimeout 30s \
  --timeout 5m \
  --stats 0
