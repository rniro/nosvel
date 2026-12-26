#!/usr/bin/env python3
"""Isolated media processor: runs beets/ffmpeg/lyrics with no app secrets."""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HOST = os.environ.get("PROCESSOR_HOST", "0.0.0.0")
PORT = int(os.environ.get("PROCESSOR_PORT", "8090"))
UPLOAD_ROOT = Path(os.environ.get("PROCESSOR_UPLOAD_ROOT", "/uploads"))
MUSIC_ROOT = Path(os.environ.get("PROCESSOR_MUSIC_ROOT", "/music/member"))
OUTPUT_ROOT_RAW = os.environ.get("PROCESSOR_OUTPUT_ROOT", "").strip()
OUTPUT_ROOT = Path(OUTPUT_ROOT_RAW) if OUTPUT_ROOT_RAW else None
os.umask(0o002)
WORK_ROOT = Path(os.environ.get("PROCESSOR_WORK_ROOT", "/tmp/work"))
PROCESS_SCRIPT = os.environ.get("PROCESSOR_SCRIPT", "/app/scripts/process.py")
BEETS_CONFIG = os.environ.get("PROCESSOR_CONFIG", "/app/config/beets.yaml")
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
LOCK = threading.Lock()
MAX_BODY = 8192


class Handler(BaseHTTPRequestHandler):
    timeout = 60
    server_version = "NosvelProcessor/1"

    def log_message(self, fmt, *args):
        return

    def _json(self, status, data):
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            self._json(200, {"ok": True})
        else:
            self._json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/process":
            self._json(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self._json(400, {"error": "invalid body"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            job_id = str(payload.get("jobId", ""))
            member_id = str(payload.get("memberId", ""))
            if not UUID_RE.match(job_id) or not UUID_RE.match(member_id):
                raise ValueError("invalid ids")
        except (ValueError, json.JSONDecodeError) as err:
            self._json(400, {"error": str(err)[:200]})
            return
        try:
            result = process_job(job_id, member_id)
            self._json(200, result)
        except Exception as err:
            self._json(502, {"error": str(err)[:400]})

    def do_POST_guard(self):
        pass


def process_job(job_id, member_id):
    upload_dir = (UPLOAD_ROOT / job_id).resolve()
    upload_root = UPLOAD_ROOT.resolve()
    if upload_dir.parent != upload_root:
        raise RuntimeError("invalid staging path")
    if OUTPUT_ROOT is not None:
        out_root = OUTPUT_ROOT.resolve()
        out_root.mkdir(parents=True, exist_ok=True)
        dest = (out_root / job_id).resolve()
        if dest.parent != out_root:
            raise RuntimeError("invalid destination path")
        dest.mkdir(exist_ok=True)
    else:
        dest = (MUSIC_ROOT / member_id / "music").resolve()
        music_root = MUSIC_ROOT.resolve()
        if dest != (music_root / member_id / "music").resolve() or not str(dest).startswith(str(music_root) + os.sep):
            raise RuntimeError("invalid destination path")
    if not upload_dir.is_dir():
        raise RuntimeError("staging directory not found")
    WORK_ROOT.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix="job-", dir=str(WORK_ROOT)) as work:
        work_path = Path(work)
        for entry in upload_dir.iterdir():
            if entry.is_symlink() or not entry.is_file():
                continue
            shutil.copyfile(entry, work_path / entry.name)
        if not any(work_path.iterdir()):
            raise RuntimeError("no staged files")
        with LOCK:
            env = os.environ.copy()
            env["HOME"] = work
            env["TMPDIR"] = work
            env["PYTHONDONTWRITEBYTECODE"] = "1"
            res = subprocess.run(
                [sys.executable, PROCESS_SCRIPT, "--work", str(work_path), "--dest", str(dest), "--config", BEETS_CONFIG],
                cwd=work,
                env=env,
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                timeout=300,
            )
        if res.returncode != 0:
            lines = [ln for ln in res.stderr.splitlines() if ln.strip()]
            raise RuntimeError((lines[-1] if lines else "processor failed")[:300])
        line = next((ln for ln in reversed(res.stdout.splitlines()) if ln.strip()), "")
        try:
            return json.loads(line)
        except json.JSONDecodeError as err:
            raise RuntimeError("invalid processor output: " + str(err))


def main():
    WORK_ROOT.mkdir(parents=True, exist_ok=True)
    for old in WORK_ROOT.iterdir():
        try:
            shutil.rmtree(old) if old.is_dir() and not old.is_symlink() else old.unlink()
        except OSError:
            pass
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    print(f"nosvel media processor listening on {HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
