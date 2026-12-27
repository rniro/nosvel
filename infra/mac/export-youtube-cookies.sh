#!/usr/bin/env bash
# Export YouTube-only cookies from this Mac's Safari and optionally upload them
# to the edge download worker. Run on the Mac where Safari is logged in.
set -euo pipefail
OUT="${HOME}/.config/nosvel/youtube-cookies.txt"
UPLOAD=0
[ "${1:-}" = "--upload" ] && UPLOAD=1
RAW_DIR="$(mktemp -d)"
RAW="$RAW_DIR/cookies.txt"
trap 'rm -rf "$RAW_DIR"' EXIT
mkdir -p "$(dirname "$OUT")"
yt-dlp --cookies-from-browser safari --cookies "$RAW" \
  --skip-download --simulate --no-warnings --js-runtimes node \
  "https://www.youtube.com/watch?v=RcQFodGTSXk" >/dev/null 2>&1
python3 - "$RAW" "$OUT" <<'PY'
import os
import sys
raw, out = sys.argv[1], sys.argv[2]
kept = []
for line in open(raw, encoding="utf-8", errors="replace"):
    if line.startswith("# Netscape") or line.startswith("# ") or not line.strip():
        kept.append(line)
        continue
    domain = line.split("\t", 1)[0]
    real = domain[len("#HttpOnly_"):] if domain.startswith("#HttpOnly_") else domain
    if real.endswith("youtube.com") or real.endswith("youtu.be"):
        kept.append(line)
if len(kept) < 5:
    raise SystemExit("No YouTube cookies found in Safari")
with open(out, "w", encoding="utf-8") as fh:
    fh.writelines(kept)
os.chmod(out, 0o600)
print(f"wrote {len(kept)} lines to {out}")
PY
if [ "$UPLOAD" = "1" ]; then
  cat "$OUT" | ssh edge 'sudo install -D -o nosvel-dl -g nosvel-dl -m 600 /dev/stdin /etc/nosvel-downloader/cookies.txt'
  echo "uploaded YouTube cookies to edge"
fi
