#!/usr/bin/env bash
set -euo pipefail
src="${BACKUP_MIRROR_DIR:-/var/backups/nosvel}"
remote="${B2_BACKUP_REMOTE:-your-b2-remote:your-bucket/backups}"
mkdir -p "$src"
chmod 700 "$src"
exec rclone copy "$src" "$remote" --include 'music-*.tar.gz.gpg' --no-traverse --retries 3 --low-level-retries 5 --contimeout 30s --timeout 5m
