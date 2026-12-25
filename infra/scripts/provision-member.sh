#!/usr/bin/env bash
# Provision per-member encrypted-directory storage.
# Usage: provision-member.sh <member-uuid> <quota-bytes>
set -euo pipefail
UUID="${1:?uuid}"
QUOTA="${2:?quota bytes}"
[[ "$UUID" =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || { echo "invalid uuid" >&2; exit 2; }
[[ "$QUOTA" =~ ^[0-9]+$ ]] || { echo "invalid quota" >&2; exit 2; }

SHORT="m-${UUID:0:12}"
ROOT=/srv/music
BASE=/mnt/music-data
CHROOT="$ROOT/member/$UUID"
IMG="$BASE/.images/$UUID.img"
FS_SIZE=$(( QUOTA * 105 / 100 + 4 * 1024 * 1024 ))
if ! id "$SHORT" >/dev/null 2>&1; then
  useradd -M -d "$CHROOT" -s /usr/sbin/nologin -g musicmembers "$SHORT"
fi
mkdir -p "$ROOT/member" "$BASE/.images" "$CHROOT"
chmod 755 "$CHROOT"
if [ ! -f "$IMG" ]; then
  truncate -s "$FS_SIZE" "$IMG"
  mkfs.ext4 -q -F -m 0 "$IMG"
fi
if ! mountpoint -q "$CHROOT"; then
  mount -o loop "$IMG" "$CHROOT"
fi
grep -Fq "$IMG " /etc/fstab || echo "$IMG $CHROOT ext4 loop,nofail 0 0" >> /etc/fstab

UIDN=$(id -u "$SHORT")
GIDN=$(id -g "$SHORT")
mkdir -p "$CHROOT/music"
chown "$UIDN:$GIDN" "$CHROOT/music"
chmod 2775 "$CHROOT/music"

echo "user=$SHORT"
echo "chroot=$CHROOT"
echo "quota_bytes=$QUOTA"