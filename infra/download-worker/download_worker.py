#!/usr/bin/env python3
"""Minimal remote YouTube audio downloader for Nosvel.

The app container on the VM still runs beets/lyrics/storage processing. This
worker only performs the bandwidth-heavy yt-dlp download on edge and returns
a small tar.gz containing raw audio, info JSON and thumbnail.
"""
import hmac
import io
import json
import os
import re
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HOST = os.environ.get("NOSVEL_DOWNLOAD_HOST", "127.0.0.1")
PORT = int(os.environ.get("NOSVEL_DOWNLOAD_PORT", "8099"))
TOKEN = os.environ["NOSVEL_DOWNLOAD_TOKEN"]
YTDLP = os.environ.get("NOSVEL_YTDLP_BIN", "/opt/nosvel-downloader/venv/bin/yt-dlp")
COOKIES = os.environ.get("NOSVEL_COOKIES_FILE", "/etc/nosvel-downloader/cookies.txt")
WORK_ROOT = os.environ.get("NOSVEL_DOWNLOAD_WORK_ROOT", "/var/lib/nosvel-downloader/tmp")
TIMEOUT = int(os.environ.get("NOSVEL_DOWNLOAD_TIMEOUT", "240"))
MAX_BODY = 16384
MAX_BYTES = int(os.environ.get("NOSVEL_DOWNLOAD_MAX_BYTES", str(256 * 1024 ** 2)))
MIN_FREE_BYTES = int(os.environ.get("NOSVEL_DOWNLOAD_MIN_FREE_BYTES", str(256 * 1024 ** 2)))
PROXY = os.environ.get("NOSVEL_DOWNLOAD_PROXY", "").strip()
ALLOWED_HOSTS = {
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be",
    "www.youtu.be",
}
VIDEO_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
LOCK = threading.Lock()


def validate_url(raw):
    if not isinstance(raw, str) or len(raw) > 2048:
        raise ValueError("invalid url")
    parsed = urlparse(raw)
    if parsed.scheme != "https" or parsed.username or parsed.password:
        raise ValueError("invalid url")
    host = parsed.hostname.lower() if parsed.hostname else ""
    if host not in ALLOWED_HOSTS:
        raise ValueError("only YouTube URLs are allowed")
    if host in ("youtu.be", "www.youtu.be"):
        if not VIDEO_ID.match(parsed.path.strip("/")):
            raise ValueError("invalid YouTube URL")
    elif parsed.path == "/watch":
        vid = parse_qs(parsed.query).get("v", [""])[0]
        if not VIDEO_ID.match(vid):
            raise ValueError("invalid YouTube URL")
    elif parsed.path.startswith("/shorts/"):
        if not VIDEO_ID.match(parsed.path[len("/shorts/"):].strip("/")):
            raise ValueError("invalid YouTube URL")
    else:
        raise ValueError("invalid YouTube URL")
    return raw


def detail_from_stderr(stderr):
    lines = [ln.strip() for ln in stderr.splitlines() if ln.strip()]
    for ln in lines:
        if ln.startswith("ERROR:"):
            return ln[:300]
    return (lines[-1] if lines else "yt-dlp failed")[:300]


def run_download(url):
    os.makedirs(WORK_ROOT, exist_ok=True)
    os.makedirs(WORK_ROOT, exist_ok=True)
    free = shutil.disk_usage(WORK_ROOT).free
    if free < MAX_BYTES + MIN_FREE_BYTES:
        raise RuntimeError("insufficient disk space")
    tmp = tempfile.mkdtemp(prefix="job-", dir=WORK_ROOT)
    try:
        cookie_tmp = os.path.join(tmp, "cookies.txt")
        shutil.copyfile(COOKIES, cookie_tmp)
        os.chmod(cookie_tmp, 0o600)
        env = os.environ.copy()
        env["PATH"] = "/opt/nosvel-downloader/node/bin:/opt/nosvel-downloader/venv/bin:/usr/bin:/bin"
        args = [
            YTDLP,
            "--no-playlist",
            "--cookies", cookie_tmp,
            *(["--proxy", PROXY] if PROXY else []),
            "--max-filesize", str(MAX_BYTES),
            "--js-runtimes", "node",
            "-f", "bestaudio[ext=m4a]/bestaudio",
            "-x",
            "--audio-format", "m4a",
            "--audio-quality", "0",
            "--embed-metadata",
            "--write-thumbnail",
            "--write-info-json",
            "--convert-thumbnails", "jpg",
            "--parse-metadata", "title:%(artist)s - %(title)s",
            "-o", os.path.join(tmp, "raw.%(ext)s"),
            url,
        ]
        res = subprocess.run(
            args,
            cwd=tmp,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=TIMEOUT,
        )
        if res.returncode != 0:
            raise RuntimeError(detail_from_stderr(res.stderr))
        files = []
        for name in sorted(os.listdir(tmp)):
            path = os.path.join(tmp, name)
            if not name.startswith("raw.") or not os.path.isfile(path) or os.path.islink(path):
                continue
            files.append((name, path))
        if not files:
            raise RuntimeError("yt-dlp produced no files")
        if not any(n.lower().endswith((".m4a", ".mp3", ".webm", ".opus", ".flac", ".wav", ".ogg")) for n, _ in files):
            raise RuntimeError("yt-dlp produced no audio file")
        if sum(os.path.getsize(path) for _, path in files) > MAX_BYTES:
            raise RuntimeError("download exceeds size limit")
        out_path = os.path.join(WORK_ROOT, f"out-{os.getpid()}-{threading.get_ident()}.tar.gz")
        with tarfile.open(out_path, "w:gz") as tf:
            for name, path in files:
                tf.add(path, arcname=name, recursive=False)
        return out_path
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


class Handler(BaseHTTPRequestHandler):
    timeout = 30
    server_version = "NosvelDownloader/1"

    def log_message(self, fmt, *args):
        return

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/health":
            try:
                age = max(0, int(time.time() - os.path.getmtime(COOKIES)))
            except OSError:
                age = None
            self._send_json(200, {"ok": True, "cookie_age_sec": age})
        else:
            self._send_json(404, {"error": "not found"})

    def do_POST(self):
        if self.path != "/download":
            self._send_json(404, {"error": "not found"})
            return
        auth = self.headers.get("Authorization", "")
        expected = "Bearer " + TOKEN
        if not hmac.compare_digest(auth, expected):
            self._send_json(401, {"error": "unauthorized"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > MAX_BODY:
            self._send_json(400, {"error": "invalid body"})
            return
        try:
            payload = json.loads(self.rfile.read(length).decode("utf-8"))
            url = validate_url(payload.get("url"))
        except (ValueError, json.JSONDecodeError) as err:
            self._send_json(400, {"error": str(err)[:200]})
            return
        out_path = None
        acquired = False
        try:
            acquired = LOCK.acquire(blocking=False)
            if not acquired:
                self._send_json(429, {"error": "download worker is busy"})
                return
            started = time.time()
            out_path = run_download(url)
            size = os.path.getsize(out_path)
            print(f"downloaded {url} ({size} bytes, {time.time() - started:.1f}s)", flush=True)
            with open(out_path, "rb") as fh:
                self.send_response(200)
                self.send_header("Content-Type", "application/gzip")
                self.send_header("Content-Length", str(size))
                self.end_headers()
                shutil.copyfileobj(fh, self.wfile)
        except Exception as err:
            print(f"download failed for {url}: {err}", flush=True)
            self._send_json(502, {"error": str(err)[:500]})
        finally:
            if out_path:
                try:
                    os.remove(out_path)
                except OSError:
                    pass
            if acquired:
                LOCK.release()


def main():
    os.makedirs(WORK_ROOT, exist_ok=True)
    for old in os.listdir(WORK_ROOT):
        path = os.path.join(WORK_ROOT, old)
        try:
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path, ignore_errors=True)
            else:
                os.remove(path)
        except OSError:
            pass
    class BoundedServer(ThreadingHTTPServer):
        daemon_threads = True
        allow_reuse_address = True
        request_queue_size = 32

    server = BoundedServer((HOST, PORT), Handler)
    print(f"nosvel downloader listening on {HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
