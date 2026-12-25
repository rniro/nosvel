#!/bin/zsh
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

HOME_DIR="${HOME:?}"
HOME_REAL="$(cd "$HOME_DIR" && pwd -P)"
CONFIG="${NOSVEL_OFFLOAD_CONFIG:-$HOME_DIR/.config/nosvel/offload.conf}"
LOG="$HOME_DIR/Library/Logs/nosvel-b2-offload.log"
mkdir -p "$HOME_DIR/Library/Logs"

log() { printf '%s %s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$*" >> "$LOG"; }

if [ -f "$CONFIG" ]; then
  # shellcheck disable=SC1090
  source "$CONFIG"
fi

FREE_THRESHOLD_GB="${FREE_THRESHOLD_GB:-30}"
B2_REMOTE="${B2_REMOTE:-b2nosvel:your-bucket/mac-archive}"
RCLONE="${RCLONE_BIN:-/opt/homebrew/bin/rclone}"
DRY_RUN="${DRY_RUN:-0}"

if ! typeset -p B2_TARGETS >/dev/null 2>&1; then
  B2_TARGETS=("$HOME_DIR/Music" "$HOME_DIR/Pictures" "$HOME_DIR/Documents" "$HOME_DIR/Desktop" "$HOME_DIR/Downloads" "$HOME_DIR/archive" "$HOME_DIR/music-dl")
fi
if ! typeset -p CACHE_DIRS >/dev/null 2>&1; then
  CACHE_DIRS=(
    "$HOME_DIR/Library/Caches"
    "$HOME_DIR/.cache/uv"
    "$HOME_DIR/Library/Caches/node-gyp"
    "$HOME_DIR/Library/Caches/Yarn"
    "$HOME_DIR/Library/Caches/com.apple.dt.Xcode"
    "$HOME_DIR/Library/Developer/Xcode/DerivedData"
    "$HOME_DIR/Library/Developer/CoreSimulator/Caches"
    "$HOME_DIR/.cache/pip"
    "$HOME_DIR/.npm/_cacache"
    "$HOME_DIR/.local/share/pnpm/store"
    "$HOME_DIR/.cargo/registry/cache"
    "$HOME_DIR/.gradle/caches"
  )
fi
if ! typeset -p VOLUME_PATHS >/dev/null 2>&1; then
  VOLUME_PATHS=(/System/Volumes/Data /Volumes/DATA)
fi

free_gb_of() {
  df -Pk "$1" 2>/dev/null | awk 'NR==2 { printf "%d", ($4 / 1024 / 1024) }'
}

low=0
free_summary=""
for vol in "${VOLUME_PATHS[@]}"; do
  [ -d "$vol" ] || continue
  g=$(free_gb_of "$vol")
  free_summary+="${vol}=${g}GB "
  [ "$g" -lt "$FREE_THRESHOLD_GB" ] && low=1
done
if [ "$low" -ne 1 ]; then
  exit 0
fi

log "low disk (${free_summary})(< ${FREE_THRESHOLD_GB}GB), starting cache cleanup"

if [ "${CLEAN_CACHES:-1}" = "1" ]; then
  for dir in "${CACHE_DIRS[@]}"; do
    [ -d "$dir" ] || continue
    canonical=$(cd "$dir" 2>/dev/null && pwd -P) || continue
    orig_rel="${dir#$HOME_DIR/}"
    case "$orig_rel" in
      Library/Caches|Library/Caches/*|Library/Developer/Xcode/DerivedData*|Library/Developer/CoreSimulator/Caches*|.cache/*|.npm/_cacache|.local/share/pnpm/store*|.cargo/registry/cache*|.gradle/caches*) ;;
      *) log "skip unsafe cache path: $dir"; continue ;;
    esac
    case "$canonical" in
      ""|"/"|"$HOME_DIR"|"$HOME_REAL") log "skip unsafe cache path: $canonical"; continue ;;
    esac
    if [ "$DRY_RUN" = "1" ]; then
      log "dry-run: would clear cache $canonical"
    else
      find "$canonical" -mindepth 1 -maxdepth 1 -exec rm -rf -- {} + 2>/dev/null
      log "cleared cache $canonical"
    fi
  done
fi

free_after_summary=""
for vol in "${VOLUME_PATHS[@]}"; do
  [ -d "$vol" ] || continue
  g=$(free_gb_of "$vol")
  free_after_summary+="${vol}=${g}GB "
done
log "free after cache cleanup: ${free_after_summary}"

if [ ! -x "$RCLONE" ]; then
  log "error: rclone not found at $RCLONE"
  exit 1
fi
if [ -z "${B2_REMOTE:-}" ]; then
  log "error: B2_REMOTE is empty"
  exit 1
fi

rc=0
for target in "${B2_TARGETS[@]}"; do
  [ -d "$target" ] || continue
  canonical=$(cd "$target" 2>/dev/null && pwd -P) || continue
  case "$canonical" in
    "$HOME_DIR/"*|"$HOME_REAL/"*) ;;
    *) log "skip unsafe target path: $canonical"; continue ;;
  esac
  [ "$canonical" = "$HOME_DIR" ] || [ "$canonical" = "$HOME_REAL" ] && { log "skip HOME target"; continue; }
  name="${canonical:t}"
  remote="${B2_REMOTE}/${name}"
  if [ "$DRY_RUN" = "1" ]; then
    log "dry-run: would copy $canonical -> $remote"
    continue
  fi
  log "copying $canonical -> $remote"
  if ! "$RCLONE" copy "$canonical" "$remote" --fast-list --transfers 4 --checkers 8 --retries 3 --low-level-retries 5 --contimeout 30s --timeout 10m --log-file "$LOG" --log-level INFO; then
    log "error: rclone copy failed for $canonical"
    rc=1
    continue
  fi
  if "$RCLONE" check "$canonical" "$remote" --one-way --fast-list --retries 3 --low-level-retries 5 --contimeout 30s --timeout 10m --log-file "$LOG" --log-level ERROR; then
    log "verified $canonical on $remote (local files kept)"
  else
    log "error: rclone check failed for $canonical -> $remote"
    rc=1
  fi
done
exit "$rc"
