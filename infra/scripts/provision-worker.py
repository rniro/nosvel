#!/usr/bin/env python3
"""Process member storage provisioning and deletion requests from the app."""
import json
import os
import pwd
import re
import shutil
import stat
import subprocess
import sys
import tempfile

ROOT = sys.argv[1] if len(sys.argv) > 1 else "/opt/music-community/infra/compose/data/provision"
REQ = os.path.join(ROOT, "request")
DONE = os.path.join(ROOT, "done")
PROVISION = "/usr/local/sbin/provision-member"
MEMBER_ROOT = "/srv/music/member"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")

os.makedirs(DONE, exist_ok=True)


def write_done(name, data):
    fd, tmp = tempfile.mkstemp(dir=DONE)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh)
    os.chmod(tmp, 0o660)
    try:
        app = pwd.getpwnam("musicapp")
        os.chown(tmp, app.pw_uid, app.pw_gid)
    except KeyError:
        pass
    os.replace(tmp, os.path.join(DONE, name))


def delete_member(uuid):
    user = "m-" + uuid[:12]
    member_dir = os.path.join(MEMBER_ROOT, uuid)
    image = f"/mnt/music-data/.images/{uuid}.img"
    if os.path.isdir(member_dir) and not os.path.islink(member_dir):
        if os.path.ismount(member_dir):
            subprocess.run(["umount", "-l", member_dir], check=False)
        shutil.rmtree(member_dir, ignore_errors=True)
    subprocess.run(["userdel", user], check=False)
    if os.path.exists(image):
        os.remove(image)
    try:
        with open("/etc/fstab", encoding="utf-8") as fh:
            lines = fh.readlines()
        kept = [ln for ln in lines if image not in ln and member_dir not in ln]
        if len(kept) != len(lines):
            with open("/etc/fstab", "w", encoding="utf-8") as fh:
                fh.writelines(kept)
    except FileNotFoundError:
        pass
    return {"deleted": True}


for name in sorted(os.listdir(REQ)):
    if not name.endswith(".json"):
        continue
    path = os.path.join(REQ, name)
    try:
        if not stat.S_ISREG(os.lstat(path).st_mode) or os.path.getsize(path) > 16384:
            raise ValueError("invalid request file")
        with open(path, encoding="utf-8") as fh:
            req = json.load(fh)
        try:
            os.remove(path)
        except FileNotFoundError:
            pass
        uuid = str(req["uuid"])
        if not UUID_RE.match(uuid):
            raise ValueError("invalid uuid")
        if req.get("delete") is True:
            info = delete_member(uuid)
        else:
            quota = int(req["quotaBytes"])
            if quota <= 0 or quota > 10 * 1024 ** 3:
                raise ValueError("quota out of range")
            subprocess.check_output([PROVISION, uuid, str(quota)], text=True)
            info = {"provisioned": True}
        write_done(uuid + ".json", info)
    except Exception as exc:
        print(f"provision failed for {name}: {exc}", file=sys.stderr)
    finally:
        try:
            os.remove(path)
        except FileNotFoundError:
            pass