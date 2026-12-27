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
import unicodedata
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


VERSION_CONTEXT_RE = re.compile(
    r"(?:[（(\[【][^）)\]】]*(?:remix|re-mix|mix|cover|live|acoustic|instrumental|off vocal|karaoke|nightcore|slowed|reverb|sped up|speed up|bootleg|mashup|edit|rework|flip|extended|radio edit|club mix|dub)[^）)\]】]*[）)\]】]"
    r"|(?:^|\s)[-–—]\s*[^-–—]{0,40}\b(?:remix|cover|live|acoustic|instrumental|off vocal|karaoke|nightcore|slowed|sped up|speed up|bootleg|mashup|edit|rework|flip|extended|radio edit|club mix|dub)\b"
    r"|リミックス|カバー|歌ってみた|弾いてみた|ライブ|インスト|アコースティック|オフボーカル|covered by|cover ver|live ver)",
    re.I,
)


def detect_version(text: str) -> str:
    t = unicodedata.normalize("NFKC", text or "")
    if not VERSION_CONTEXT_RE.search(t):
        return ""
    if re.search(r"remix|re-mix|リミックス|mashup|bootleg|rework|flip|club mix|dub mix|extended mix|radio edit|nightcore|slowed|sped up|speed up|reverb|edit", t, re.I):
        return "Remix"
    if re.search(r"cover|カバー|歌ってみた|弾いてみた|covered by|cover ver", t, re.I):
        return "Cover"
    if re.search(r"\blive\b|ライブ|live ver", t, re.I):
        return "Live"
    if re.search(r"acoustic|アコースティック|instrumental|インスト|off vocal|オフボーカル|karaoke", t, re.I):
        return "Instrumental"
    return "Alternate"


COVER_MARKER_RE = re.compile(r"【[^】]*(?:歌ってみた|cover|カバー|弾いてみた)[^】]*】|\[[^\]]*(?:歌ってみた|cover|カバー|弾いてみた)[^\]]*\]", re.I)
BRACKET_RE = re.compile(r"【[^】]*】|\[[^\]]*\]")


def primary_artist(value: str) -> str:
    s = unicodedata.normalize("NFKC", value or "").strip()
    if not s:
        return ""
    s = re.split(r"\s+covered\s+by\s+", s, maxsplit=1, flags=re.I)[0].strip()
    parts = re.split(r"\s*(?:[,，、]|&|\bfeat\.?\b|\bft\.?\b)\s*", s, maxsplit=1, flags=re.I)
    return (parts[0] or s).strip()


def is_swapped_title_artist(title: str, artist: str) -> bool:
    t, a = (title or "").strip(), (artist or "").strip()
    if not t or not a:
        return False
    if COVER_MARKER_RE.search(a) and not COVER_MARKER_RE.search(t):
        return True
    if BRACKET_RE.search(a) and not BRACKET_RE.search(t):
        return True
    if re.search(r"\bcovered\s+by\b", t, re.I) and BRACKET_RE.search(a):
        return True
    return False


def swap_title_artist(title: str, artist: str) -> tuple[str, str]:
    old_title, old_artist = (title or "").strip(), (artist or "").strip()
    next_title = re.sub(r"^\s*(?:【[^】]*】|\[[^\]]*\])\s*", "", old_artist)
    next_title = re.sub(r"\s*[/／]\s*(?:cover|歌ってみた).*$", "", next_title, flags=re.I).strip()
    next_artist = re.sub(r"\s+covered\s+by\s+.*$", "", old_title, flags=re.I).strip()
    return (next_title or old_title, next_artist or old_artist)


def canonical_album(album: str, version_label: str = "") -> str:
    value = re.sub(r"\s+", " ", unicodedata.normalize("NFKC", album or "").strip())
    if not value:
        value = "YouTube Singles"
    if version_label and version_label.lower() not in value.lower():
        value = f"{value} ({version_label})"
    return value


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


def needs_beets_lookup(meta: dict, derived: dict, uploader: str = "", version_label: str = "") -> bool:
    if version_label:
        return False
    if derived and (str(derived.get("title") or "").strip() or str(derived.get("artist") or "").strip()):
        return False
    title = str(meta.get("title") or "").strip()
    artist = str(meta.get("artist") or "").strip() or (uploader or "").strip()
    album = str(meta.get("album") or "").strip()
    if not title or not artist or artist.lower() == "unknown":
        return True
    if not album or album.lower() in {"unknown", "youtube singles"}:
        return True
    return False


def run_beets(work: Path, config: str, raw: Path) -> Path | None:
    cfg_text = Path(config).read_text()
    cfg_text = (cfg_text
                .replace("/tmp/beets_out", str(work / "beets_out"))
                .replace("/tmp/beets_temp.db", str(work / "beets_temp.db"))
                .replace("/tmp/beets.log", str(work / "beets.log")))
    cfg = work / "beets.yaml"
    cfg.write_text(cfg_text)
    template = Path(config).with_name("beets-template.db")
    db_path = work / "beets_temp.db"
    if template.is_file() and not db_path.exists():
        try:
            shutil.copyfile(template, db_path)
        except OSError:
            pass
    try:
        subprocess.run(["beet", "-c", str(cfg), "import", "-q", "-s", str(raw)],
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False, timeout=90)
    except (OSError, subprocess.TimeoutExpired):
        return None
    out_dir = work / "beets_out"
    if not out_dir.exists():
        return None
    outs = sorted(p for p in out_dir.rglob("*") if p.is_file() and p.suffix.lower() in AUDIO_EXTS)
    return outs[0] if outs else None


def read_meta(path: Path) -> dict:
    out = {"title": "", "artist": "", "album": "", "albumartist": "", "date": "", "genre": "", "track": ""}
    try:
        from mutagen import File as MFile
        audio = MFile(str(path), easy=True)
        if audio is None:
            audio = MFile(str(path))
        if audio is None:
            return out
        for key, field in (("title", "title"), ("artist", "artist"), ("album", "album"), ("albumartist", "albumartist"), ("date", "date"), ("genre", "genre"), ("tracknumber", "track")):
            v = audio.get(key)
            if isinstance(v, list) and v:
                out[field] = str(v[0]).strip()
            elif v:
                out[field] = str(v).strip()
    except Exception:
        pass
    return out


def _norm_match(value: str) -> str:
    return re.sub(r"[^0-9a-zぁ-んァ-ヶ一-龠]+", "", (value or "").lower())


def _base_title(value: str) -> str:
    value = unicodedata.normalize("NFKC", value or "")
    value = re.sub(r"[\(（\[【][^\)）\]】]*[\)）\]】]", " ", value)
    return _norm_match(value)


def itunes_lookup(artist: str, title: str, album: str = "") -> dict:
    if not title:
        return {}
    stripped = re.sub(r"\s*[（(\[【][\s\S]*$", "", unicodedata.normalize("NFKC", title)).strip()
    terms = list(dict.fromkeys(
        term for term in (f"{artist} {title}".strip(), f"{artist} {stripped}".strip()) if term
    ))
    if not terms:
        return {}
    nt, nt_base = _norm_match(title), _base_title(title)
    na, nalb = _norm_match(primary_artist(artist)), _norm_match(album)
    local_version = detect_version(title).lower()
    best = None
    best_score = 0
    try:
        import requests
        from urllib.parse import urlencode
        for term in terms:
            url = "https://itunes.apple.com/search?" + urlencode({
                "term": term, "entity": "song", "limit": 25,
                "country": "JP", "lang": "ja_jp",
            })
            res = requests.get(url, timeout=8, headers={"User-Agent": "Nosvel/1.0"})
            if res.status_code != 200:
                continue
            items = res.json().get("results", [])
            for item in items:
                if not isinstance(item, dict):
                    continue
                remote_title = str(item.get("trackName") or "")
                t, t_base = _norm_match(remote_title), _base_title(remote_title)
                direct_match = bool(t and nt and (t == nt or nt in t or t in nt))
                base_match = bool(nt_base and t_base and (t_base == nt_base or t_base in nt_base or nt_base in t_base))
                if not direct_match and not base_match:
                    continue
                remote_version = detect_version(remote_title).lower()
                if remote_version != local_version:
                    continue
                a = _norm_match(str(item.get("artistName") or ""))
                alb = _norm_match(str(item.get("collectionName") or ""))
                score = 2 if t == nt else 1
                if a and na and (a == na or a in na or na in a):
                    score += 2
                if alb and nalb and (alb == nalb or alb.startswith(nalb) or nalb.startswith(alb)):
                    score += 3
                if remote_version and remote_version == local_version:
                    score += 1
                track_count = item.get("trackCount")
                if isinstance(track_count, int) and track_count >= 4:
                    score += 1
                if score > best_score:
                    best_score = score
                    best = item
            if best_score >= 3:
                break
    except Exception:
        return {}
    if not best or best_score < 2:
        return {}
    date = str(best.get("releaseDate") or "")[:10]
    track = best.get("trackNumber")
    art = str(best.get("artworkUrl100") or "")
    if art:
        art = art.replace("100x100bb", "600x600bb")
    return {
        "album": str(best.get("collectionName") or "").strip(),
        "genre": str(best.get("primaryGenreName") or "").strip(),
        "date": date if re.match(r"^\d{4}-\d{2}-\d{2}$", date) else "",
        "track": str(track) if isinstance(track, int) and track > 0 else "",
        "artwork": art,
    }


def download_art(url: str, dst: Path) -> bool:
    try:
        import requests
        res = requests.get(url, timeout=10, headers={"User-Agent": "Nosvel/1.0"})
        if res.status_code != 200 or len(res.content) < 128 or len(res.content) > 8 * 1024 * 1024:
            return False
        dst.write_bytes(res.content)
        return True
    except Exception:
        return False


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
             date: str = "", genre: str = "", track: str = "", albumartist: str = ""):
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
        audio["albumartist"] = [albumartist or artist]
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
    return queries[:3]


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
                           timeout=12, check=False)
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

    version_source = " ".join(str(x) for x in [
        derived.get("title", ""), derived.get("parsed_title", ""),
        info.get("title", ""), info.get("track", ""), raw.stem,
    ] if x)
    version_label = detect_version(version_source)
    raw_meta = read_meta(raw)
    use_beets = needs_beets_lookup(raw_meta, derived, args.uploader, version_label)
    src = run_beets(work, args.config, raw) if use_beets else None
    if src is None:
        final_tmp = work / ("fallback" + raw.suffix)
        shutil.copy2(raw, final_tmp)
        src = final_tmp

    meta = read_meta(src)
    if version_label:
        title = derived.get("title") or clean_title(meta.get("title") or "") or raw.stem
        artist = derived.get("artist") or args.uploader or meta.get("artist") or "Unknown"
        album = derived.get("album") or ""
        date = derived.get("date") or ""
        genre = derived.get("genre") or ""
        track_no = derived.get("track") or ""
    else:
        title = meta.get("title") or ""
        artist = meta.get("artist") or ""
        album = meta.get("album") or ""
        date = meta.get("date") or ""
        genre = meta.get("genre") or ""
        track_no = meta.get("track") or ""
        if derived:
            if not title:
                title = derived.get("title") or ""
            if not artist:
                artist = derived.get("artist") or args.uploader or ""
            if not album or album in {"Unknown", "YouTube Singles"}:
                album = derived.get("album") or album
            if not date:
                date = derived.get("date") or ""
            if not genre or genre.lower() == "music":
                genre = derived.get("genre") or ""
            if not track_no:
                track_no = derived.get("track") or ""
    if not title:
        title = clean_title(meta.get("title") or "") or raw.stem
    if not artist:
        artist = args.uploader or "Unknown"
    if is_swapped_title_artist(title, artist):
        title, artist = swap_title_artist(title, artist)
    artist = primary_artist(artist) or artist
    if not album:
        album = "YouTube Singles"

    itunes = {}
    if (not meta.get("title") or not meta.get("artist") or album in {"Unknown", "YouTube Singles"} or not genre or not date or not track_no or not has_embedded_art(src)):
        itunes = itunes_lookup(artist, title, album)
    if itunes:
        if not album or album in {"Unknown", "YouTube Singles"}:
            album = itunes.get("album") or album
        if not genre or genre.lower() == "music":
            genre = itunes.get("genre") or genre
        if not date:
            date = itunes.get("date") or date
        if not track_no:
            track_no = itunes.get("track") or track_no

    album = canonical_album(album, version_label)
    base_artist = meta.get("albumartist") or artist
    group_artist = primary_artist(base_artist) or artist or "Unknown"
    set_tags(src, title, artist, album, date, genre, track_no, albumartist=group_artist)
    if not title:
        title = src.stem
    if not artist:
        artist = "Unknown"
    suffix = (src.suffix or raw.suffix).lower()
    stem_name = safe_segment(title, raw.stem)
    if str(track_no).isdigit():
        stem_name = f"{int(track_no):02d} - {stem_name}"
    rel = Path(safe_segment(group_artist, "Unknown")) / safe_segment(album, "Unknown") / (stem_name[:120] + suffix)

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
    if not has_art:
        art_src = None
        if itunes.get("artwork"):
            itunes_art = work / "itunes-art.jpg"
            if download_art(itunes["artwork"], itunes_art):
                art_src = itunes_art
        if art_src is None:
            art_src = raw_jpg
        if art_src is not None:
            cropped = work / "cover.jpg"
            if square_crop(art_src, cropped):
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
        "albumArtist": group_artist,
        "date": date,
        "genre": genre if genre and genre.lower() != "music" else "",
        "trackNo": int(track_no) if str(track_no).isdigit() else None,
        "hasArt": has_art,
        "hasLyrics": has_lyrics,
    }, ensure_ascii=False))


if __name__ == "__main__":
    main()