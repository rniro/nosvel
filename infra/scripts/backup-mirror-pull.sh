#!/usr/bin/env bash
set -euo pipefail
src_host="${BACKUP_SOURCE_HOST:-ubuntu@127.0.0.1}"
src_port="${BACKUP_SOURCE_PORT:-12222}"
src_dir="${BACKUP_SOURCE_DIR:-/mnt/music-data/backups}"
dest="${BACKUP_MIRROR_DIR:-/var/backups/nosvel}"
mkdir -p "$dest"
chmod 700 "$dest"
exec rsync -a --delete --include='music-*.tar.gz.gpg' --exclude='*' \
  --rsync-path="sudo rsync" \
  -e "ssh -p ${src_port} -o BatchMode=yes -o StrictHostKeyChecking=yes -o ConnectTimeout=15" \
  "$src_host:$src_dir/" "$dest/"
