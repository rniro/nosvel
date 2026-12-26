#!/usr/bin/env bash
set -euo pipefail
ALERT_DIR="${ALERT_DIR:-/opt/music-community/infra/compose/data/alerts}"

on_error() {
  local code=$?
  set +e
  trap - ERR
  mkdir -p "$ALERT_DIR" 2>/dev/null
  local f="$ALERT_DIR/backup-$(date +%s)-$$.txt"
  printf 'music-backup failed (exit %s): %s\n' "$code" "$BASH_COMMAND" > "$f" 2>/dev/null
  exit "$code"
}
trap on_error ERR

dest="${BACKUP_DIR:?}"
db_dir="${DB_DIR:-/opt/music-community/infra/compose/data}"
keep_days="${BACKUP_KEEP_DAYS:-14}"
stamp="$(date +%Y%m%d-%H%M%S)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
chmod 700 "$tmp"
mkdir -p "$dest"
chmod 700 "$dest"

if [ ! -f "$db_dir/app/app.db" ] || [ ! -f "$db_dir/navidrome/navidrome.db" ]; then
  echo "missing database under $db_dir" >&2
  exit 1
fi

sqlite3 "$db_dir/app/app.db" ".backup '$tmp/app.db'"
sqlite3 "$db_dir/navidrome/navidrome.db" ".backup '$tmp/navidrome.db'"

tar -C "$tmp" -czf - app.db navidrome.db | gpg --batch --yes --trust-model always --encrypt \
  --recipient "${BACKUP_GPG_RECIPIENT:?}" -o "$dest/music-$stamp.tar.gz.gpg"

chmod 600 "$dest/music-$stamp.tar.gz.gpg"
if [ -n "${BACKUP_OWNER:-}" ]; then chown "${BACKUP_OWNER}:${BACKUP_GROUP:-$BACKUP_OWNER}" "$dest/music-$stamp.tar.gz.gpg"; fi
find "$dest" -name 'music-*.tar.gz.gpg' -mtime +"$keep_days" -delete
echo "wrote $dest/music-$stamp.tar.gz.gpg"
