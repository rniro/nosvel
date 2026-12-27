#!/usr/bin/env python3
"""Backfill missing synced lyrics into the library catalog.

Reads active library tracks with empty lyrics, queries syncedlyrics, and stores
LRC text in library_tracks.lyrics. Dry-run is the default; pass --apply to write.
"""
import argparse
import json
import os
import re
import sqlite3
import subprocess
import sys
import tempfile
import unicodedata
from datetime import datetime, timezone
from pathlib import Path


def normalize_space(value: str) -> str:
    return re.sub(r"\s+", " ", unicodedata.normalize("NFKC", value or "")).strip()


def build_queries(title: str, artist: str) -> list[str]:
    title = normalize_space(title)
    artist = re.sub(r"\s*-\s*Topic$", "", normalize_space(artist), flags=re.I)
    queries: list[str] = []

    def add(value: str):
        value = normalize_space(value)
        if value and value not in queries:
            queries.append(value)

    if artist and title:
        add(f"{artist} {title}")
    base = title
    for _ in range(3):
        stripped = re.sub(r"\s*[（(\[【][^（）()\[\]【】]*[）)\]】]\s*", " ", base).strip()
        if not stripped or stripped == base:
            break
        base = stripped
    if artist and base and base != title:
        add(f"{artist} {base}")
    # Title-only fallback is last and only used when a specific query fails.
    if title and len(title) >= 4:
        add(title)
    return queries[:3]


def find_lyrics(queries: list[str], timeout: int, work: Path) -> tuple[str | None, str | None]:
    lrc = work / "lyrics.lrc"
    for query in queries:
        try:
            lrc.unlink()
        except OSError:
            pass
        try:
            subprocess.run(
                ["syncedlyrics", query, "-o", str(lrc)],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=timeout,
                check=False,
            )
        except Exception:
            continue
        try:
            if not lrc.exists() or lrc.stat().st_size <= 0:
                continue
            raw = lrc.read_bytes()
            if len(raw) > 512 * 1024:
                continue
            text = raw.decode("utf-8", errors="replace").strip()
            if not text:
                continue
            return text, query
        except OSError:
            continue
    return None, None


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--db", default=os.environ.get("DB_PATH", "/data/app.db"))
    parser.add_argument("--username")
    parser.add_argument("--member-id")
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--delay-ms", type=int, default=300)
    parser.add_argument("--timeout", type=int, default=15)
    args = parser.parse_args()

    db_path = Path(args.db)
    if not db_path.exists():
        print(json.dumps({"error": f"database not found: {db_path}"}))
        return 2
    conn = sqlite3.connect(str(db_path), timeout=20)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA busy_timeout = 20000")
        if args.member_id:
            members = [{"id": args.member_id, "username": "(member-id)"}]
        elif args.username:
            members = [dict(r) for r in conn.execute(
                "SELECT id, username FROM members WHERE username = ? AND deleted_at IS NULL",
                (args.username,),
            )]
        else:
            members = [dict(r) for r in conn.execute(
                "SELECT id, username FROM members WHERE deleted_at IS NULL"
            )]
        summary = {
            "apply": args.apply,
            "members": len(members),
            "total": 0,
            "found": 0,
            "missing": 0,
            "failed": 0,
        }
        updates = []
        work = Path(tempfile.mkdtemp(prefix="nosvel-lyrics-"))
        try:
            for member in members:
                rows = conn.execute(
                    """SELECT id, member_id, title, artist, album
                         FROM library_tracks
                        WHERE member_id = ? AND deleted_at IS NULL
                          AND (has_lyrics = 0 OR TRIM(COALESCE(lyrics, '')) = '')
                        ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, title COLLATE NOCASE""",
                    (member["id"],),
                ).fetchall()
                for index, row in enumerate(rows):
                    summary["total"] += 1
                    queries = build_queries(row["title"], row["artist"])
                    try:
                        text, query = find_lyrics(queries, args.timeout, work)
                    except Exception:
                        summary["failed"] += 1
                        continue
                    if not text:
                        summary["missing"] += 1
                    else:
                        summary["found"] += 1
                        updates.append({
                            "member": member["username"],
                            "id": row["id"],
                            "title": row["title"],
                            "artist": row["artist"],
                            "bytes": len(text.encode("utf-8")),
                            "query": query,
                        })
                        if args.apply:
                            with conn:
                                conn.execute(
                                    """UPDATE library_tracks
                                          SET lyrics = ?, has_lyrics = 1, updated_at = ?
                                        WHERE id = ? AND member_id = ? AND deleted_at IS NULL
                                          AND (has_lyrics = 0 OR TRIM(COALESCE(lyrics, '')) = '')""",
                                    (text, now_iso(), row["id"], member["id"]),
                                )
                                conn.execute(
                                    """INSERT INTO audit_logs (id, actor_member_id, action, detail, created_at)
                                       VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)""",
                                    (row["member_id"], "library.lyrics_backfill", row["id"], now_iso()),
                                )
                    if index < len(rows) - 1 and args.delay_ms > 0:
                        import time
                        time.sleep(args.delay_ms / 1000)
        finally:
            try:
                for item in work.iterdir():
                    item.unlink()
                work.rmdir()
            except OSError:
                pass
        print(json.dumps({"summary": summary, "updates": updates}, ensure_ascii=False, indent=2))
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
