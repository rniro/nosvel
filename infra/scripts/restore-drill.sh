#!/usr/bin/env bash
set -euo pipefail
src="${1:?usage: restore-drill.sh <music-*.tar.gz.gpg> [output-dir]}"
out="${2:-$(mktemp -d)}"
mkdir -p "$out"
chmod 700 "$out"
gpg --batch --quiet --decrypt "$src" | tar -C "$out" -xzf -
for db in app.db navidrome.db; do
  [ -f "$out/$db" ] || { echo "missing $db" >&2; exit 1; }
  result="$(sqlite3 "$out/$db" 'PRAGMA integrity_check;')"
  [ "$result" = "ok" ] || { echo "integrity check failed for $db: $result" >&2; exit 1; }
done
chmod -R go-rwx "$out"
echo "restore drill ok: $out"
