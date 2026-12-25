#!/usr/bin/env python3
"""beets import with fallback tagging, cover crop, copy into member library, lyrics."""
import argparse
import json
import re
import shutil
import os
import subprocess
import sys
import tempfile
from pathlib import Path

AUDIO_EXTS = {".m4a", ".mp3", ".opus", ".flac", ".ogg", ".webm", ".wav"}
TITLE_DECOR_RE = re.compile(
    r"[\(\[（【［][^\)\]）】］]*(?:official|music video|mv|lyric|audio|visualizer|short ver|short version|full ver|高音質|4k|hd|公式)[^\)\]）】］]*[\)\]）】］]",
    re.I,
)


def safe_segment(value: str, fallback: str) -> str:
    s = re.sub(r"[\\/\x00-\x1f]+", "_", (value or "").strip())
    s = s.strip(" .")
    if not s or s in {".", ".."}:
        return fallback
    return s[:120]


def find_raw(work: Path):
    raws = [p for p in work.iterdir() if p.is_file() and p.suffix.lower() in AUDIO_EXTS]
    if not raws:
        raise SystemExit("raw audio not found")
    audio = next((p for p in raws if p.stem == "raw"), raws[0])
    return audio


def load_info(work: Path) -> dict:
    for path in sorted(work.glob("*.info.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                return data
        except Exception:
            pass
    return {}


def clean_title(title: str) -> str:
    t = (title or "").strip()
    for _ in range(3):
        nxt = TITLE_DECOR_RE.sub("", t).strip(" -–—")
        if not nxt or nxt == t:
            break
        t = nxt
    t = re.sub(r"\s+", " ", t).strip(" -–—")
    return t or (title or "").strip()


def normalize_name(s: str) -> str:
    return re.sub(r"[^0-9a-zぁ-んァ-ヶ一-龠]+", "", (s or "").lower())


def derive_metadata(info: dict, raw_stem: str) -> dict:
    raw_title = str(info.get("track") or info.get("title") or "").strip()
    artist = str(info.get("artist") or info.get("creator") or "").strip()
    uploader = str(info.get("uploader") or info.get("channel") or "").strip()
    album = str(info.get("album") or "").strip()
    parsed_artist = ""
    parsed_title = raw_title
    m = re.match(r"^(.{1,80}?)\s+[-–—]\s+(.+)$", raw_title)
    if m:
        p_artist, p_title = m.group(1).strip(), m.group(2).strip()
        if p_artist and p_title:
            parsed_artist = p_artist
            up_norm = normalize_name(uploader)
            pa_norm = normalize_name(p_artist)
            matches_uploader = bool(pa_norm and up_norm and (pa_norm in up_norm or up_norm in pa_norm))
            if not info.get("artist") and (
                matches_uploader
                or " - topic" in uploader.lower()
                or "vevo" in uploader.lower()
            ):
                artist = p_artist
                parsed_title = p_title
    if not artist:
        artist = uploader
    title = clean_title(parsed_title or raw_title or raw_stem)
    if not title:
        title = raw_stem
    if not artist:
        artist = "Unknown"
    raw_date = str(info.get("release_date") or info.get("upload_date") or info.get("release_year") or "").strip()
    mdate = re.match(r"^(\d{4})(\d{2})(\d{2})", raw_date)
    if mdate:
        date = f"{mdate.group(1)}-{mdate.group(2)}-{mdate.group(3)}"
    elif re.match(r"^\d{4}-\d{2}-\d{2}", raw_date):
        date = raw_date[:10]
    elif re.match(r"^\d{4}$", raw_date):
        date = raw_date
    else:
        date = ""
    genre = str(info.get("genre") or "").strip()
    if genre.lower() == "music":
        genre = ""
    raw_track = info.get("track_number") or info.get("track_no") or ""
    track_no = str(raw_track).strip() if str(raw_track).strip().isdigit() else ""
    return {
        "title": title,
        "artist": artist,
        "album": album,
        "date": date,
        "genre": genre,
        "track": track_no,
        "uploader": re.sub(r"\s*-\s*Topic$", "", uploader, flags=re.I).strip(),
        "parsed_artist": parsed_artist,
        "parsed_title": clean_title(parsed_title),
    }


def run_beets(work: Path, config: str, raw: Path) -> Path | None:
    cfg_text = Path(config).read_text()
    cfg_text = (cfg_text
                .replace("/tmp/beets_out", str(work / "beets_out"))
                .replace("/tmp/beets_temp.db", str(work / "beets_temp.db"))
                .replace("/tmp/beets.log", str(work / "beets.log")))
    cfg = work / "beets.yaml"
    cfg.write_text(cfg_text)
    subprocess.run(["beet", "-c", str(cfg), "import", "-q", str(raw)],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
    out_dir = work / "beets_out"
    if not out_dir.exists():
        return None
    outs = sorted(p for p in out_dir.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXTS)
    return outs[0] if outs else None


def read_tags(path: Path):
    try:
        from mutagen import File as MFile
        audio = MFile(str(path), easy=True)
        if audio is None:
            audio = MFile(str(path))
        if audio is None:
            return "", "", ""

        def get(key):
            v = audio.get(key)
            if isinstance(v, list) and v:
                return str(v[0])
            return str(v) if v else ""

        return get("title"), get("artist"), get("album")
    except Exception:
        return "", "", ""


def set_tags(path: Path, title: str, artist: str, album: str,
             date: str = "", genre: str = "", track: str = ""):
    try:
        from mutagen import File as MFile
        audio = MFile(str(path), easy=True)
        if audio is None:
            audio = MFile(str(path), easy=True)
        if audio is None:
            return
        audio["title"] = [title]
        audio["artist"] = [artist]
        audio["album"] = [album]
        audio["albumartist"] = [artist]
        if date:
            audio["date"] = [date]
        if genre:
            audio["genre"] = [genre]
        else:
            try:
                existing_genre = audio.get("genre")
                if existing_genre and str(existing_genre[0]).lower() == "music":
                    del audio["genre"]
            except Exception:
                pass
        if track:
            audio["tracknumber"] = [track]
        audio.save()
    except Exception:
        pass


def square_crop(src: Path, dst: Path) -> bool:
    try:
        from PIL import Image
        img = Image.open(src).convert("RGB")
        side = min(img.size)
        left = (img.width - side) // 2
        top = (img.height - side) // 2
        img.crop((left, top, left + side, top + side)).save(dst, "JPEG", quality=92)
        return True
    except Exception:
        return False


def embed_art(audio_path: Path, jpg: Path) -> bool:
    data = jpg.read_bytes()
    try:
        if audio_path.suffix.lower() == ".m4a":
            from mutagen.mp4 import MP4, MP4Cover
            m = MP4(str(audio_path))
            m["covr"] = [MP4Cover(data, imageformat=MP4Cover.FORMAT_JPEG)]
            m.save()
            return True
        if audio_path.suffix.lower() == ".mp3":
            from mutagen.id3 import APIC
            from mutagen.mp3 import MP3
            m = MP3(str(audio_path))
            if m.tags is None:
                m.add_tags()
            m.tags.add(APIC(encoding=3, mime="image/jpeg", type=3, desc="cover", data=data))
            m.save()
            return True
    except Exception:
        return False
    return False


def has_embedded_art(path: Path) -> bool:
    try:
        from mutagen import File as MFile
        audio = MFile(str(path))
        return bool(audio is not None and (audio.get("covr") or audio.get("APIC:")))
    except Exception:
        return False


def lyrics_queries(derived: dict, title: str, artist: str, uploader: str = "") -> list[str]:
    queries: list[str] = []

    def add(q: str):
        q = re.sub(r"\s+", " ", q or "").strip()
        if q and q not in queries:
            queries.append(q)

    clean_artist = re.sub(r"\s*-\s*Topic$", "", artist or uploader or "", flags=re.I).strip()
    ctitle = clean_title(title)
    add(f"{clean_artist} {ctitle}")
    if derived:
        da = re.sub(r"\s*-\s*Topic$", "", derived.get("artist") or "", flags=re.I).strip()
        add(f"{da} {derived.get('title', '')}")
        if derived.get("parsed_artist") and derived.get("parsed_title"):
            add(f"{derived['parsed_artist']} {derived['parsed_title']}")
        if derived.get("uploader"):
            add(f"{derived['uploader']} {ctitle}")
    add(ctitle)
    return queries[:1]


def fetch_lyrics(lrc: Path, queries: list[str]) -> bool:
    for q in queries:
        try:
            if lrc.exists():
                lrc.unlink()
        except OSError:
            pass
        try:
            subprocess.run(["syncedlyrics", q, "-o", str(lrc)],
                           stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                           timeout=5, check=False)
        except Exception:
            continue
        if lrc.exists() and lrc.stat().st_size > 0:
            return True
    return False


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--work", required=True)
    ap.add_argument("--dest", required=True)
    ap.add_argument("--config", required=True)
    ap.add_argument("--uploader", default="")
    args = ap.parse_args()
    os.umask(0o002)

    work = Path(args.work)
    dest = Path(args.dest)
    raw = find_raw(work)
    raw_jpg = next((p for p in work.iterdir() if p.is_file() and p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"}), None)
    info = load_info(work)
    derived = derive_metadata(info, raw.stem) if info else {}

    src = run_beets(work, args.config, raw)
    final_tmp = None
    date = genre = track_no = ""
    if src is not None:
        try:
            rel = src.resolve().relative_to((work / "beets_out").resolve())
        except ValueError:
            rel = Path("Unknown") / "YouTube Singles" / (safe_segment(raw.stem, "audio") + raw.suffix)
        title, artist, album = read_tags(src)
    else:
        ext = raw.suffix
        final_tmp = work / ("fallback" + ext)
        shutil.copy2(raw, final_tmp)
        title, artist, album = read_tags(final_tmp)
        if derived:
            title = derived.get("title") or title or raw.stem
            artist = derived.get("artist") or artist or args.uploader or "Unknown"
            album = derived.get("album") or album or "YouTube Singles"
            date = derived.get("date") or ""
            genre = derived.get("genre") or ""
            track_no = derived.get("track") or ""
        else:
            title = clean_title(title) or raw.stem
            artist = artist or args.uploader or "Unknown"
            album = album or "YouTube Singles"
        set_tags(final_tmp, title, artist, album, date, genre, track_no)
        src = final_tmp
        rel = (
            Path(safe_segment(artist, "Unknown"))
            / safe_segment(album, "Unknown")
            / (safe_segment(raw.stem, "audio") + ext)
        )

    if not title:
        title = src.stem
    if not artist:
        artist = "Unknown"
    if not album:
        album = "Unknown"

    target = dest / rel
    root = dest.resolve()
    try:
        checked = target.resolve(strict=False).relative_to(root)
    except ValueError:
        print("unsafe target path", file=sys.stderr)
        sys.exit(4)
    cur = root
    for part in checked.parts:
        cur = cur / part
        if cur.is_symlink():
            print("unsafe symlink path", file=sys.stderr)
            sys.exit(4)
    target.parent.mkdir(parents=True, exist_ok=True)
    if target.parent.resolve() != (dest.resolve() / checked.parent if str(checked.parent) != "." else root):
        print("unsafe parent path", file=sys.stderr)
        sys.exit(4)
    fd, tmp_name = tempfile.mkstemp(dir=target.parent, prefix=".tmp-")
    os.close(fd)
    try:
        shutil.copy2(src, tmp_name)
        os.chmod(tmp_name, 0o660)
        os.replace(tmp_name, target)
    except OSError as e:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        print(f"copy failed: {e}", file=sys.stderr)
        sys.exit(3)

    has_art = has_embedded_art(target)
    if not has_art and raw_jpg is not None:
        cropped = work / "cover.jpg"
        if square_crop(raw_jpg, cropped):
            has_art = embed_art(target, cropped)

    lrc = target.with_suffix(".lrc")
    tmp_lrc = work / "lyrics.lrc"
    has_lyrics = fetch_lyrics(tmp_lrc, lyrics_queries(derived, title, artist, args.uploader))
    if has_lyrics and tmp_lrc.exists():
        lrc_fd, lrc_tmp = tempfile.mkstemp(dir=lrc.parent, prefix=".lrc-")
        os.close(lrc_fd)
        try:
            shutil.copyfile(tmp_lrc, lrc_tmp)
            os.chmod(lrc_tmp, 0o660)
            os.replace(lrc_tmp, lrc)
        except OSError:
            try:
                os.unlink(lrc_tmp)
            except OSError:
                pass
            raise

    print(json.dumps({
        "path": str(target),
        "title": title,
        "artist": artist,
        "album": album,
        "hasArt": has_art,
        "hasLyrics": has_lyrics,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()