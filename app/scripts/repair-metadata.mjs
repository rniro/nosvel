#!/usr/bin/env node
import { loadConfig } from "../dist/config.js";
import { openDb } from "../dist/db.js";
import { listLibraryTracks, updateLibraryTrackMetadata } from "../dist/libraryCatalog.js";
import { fixTrackMetadata, primaryArtistName } from "../dist/libraryQuality.js";

const args = process.argv.slice(2);
const dryRun = !args.includes("--apply");
const userArg = args.find((a) => a.startsWith("--username="));
const memberArg = args.find((a) => a.startsWith("--member-id="));
const username = userArg?.slice("--username=".length);
const memberIdFilter = memberArg?.slice("--member-id=".length);
const delayMs = Number(process.env.REPAIR_DELAY_MS ?? 250);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function norm(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^0-9a-zぁ-んァ-ヶ一-龠]+/g, "");
}

function titleMatches(local, remote) {
  if (!local || !remote) return false;
  if (local === remote) return true;
  return local.length >= 2 && remote.length >= 2 && (local.includes(remote) || remote.includes(local));
}

function baseTitle(value) {
  return norm(String(value ?? "").normalize("NFKC").replace(/[（(\[【][^）)\]】]*[）)\]】]/g, " "));
}

function stripParens(value) {
  return String(value ?? "").normalize("NFKC").replace(/\s*[（(\[【][\s\S]*$/u, "").trim();
}

function versionKind(value) {
  const t = String(value ?? "").normalize("NFKC");
  if (/(remix|re-mix|リミックス|mashup|bootleg|rework|flip|club mix|dub mix|extended mix|radio edit|nightcore|slowed|sped up|speed up|reverb|edit)/i.test(t)) return "remix";
  if (/(cover|カバー|歌ってみた|弾いてみた|covered by|cover ver)/i.test(t)) return "cover";
  if (/(\blive\b|ライブ|live ver)/i.test(t)) return "live";
  if (/(acoustic|アコースティック|instrumental|インスト|off vocal|オフボーカル|karaoke)/i.test(t)) return "alternate";
  return "";
}

async function itunesLookup(title, artist, album) {
  const terms = [...new Set([
    [artist, title].filter(Boolean).join(" ").trim(),
    [artist, stripParens(title)].filter(Boolean).join(" ").trim(),
  ].filter(Boolean))];
  if (!terms.length) return null;
  const nt = norm(title), ntBase = baseTitle(title);
  const na = norm(primaryArtistName(artist)), nalb = norm(album);
  const localVersion = versionKind(title);
  let lastError;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      let best = null, bestScore = 0;
      for (const term of terms) {
        const url = "https://itunes.apple.com/search?" + new URLSearchParams({
          term, entity: "song", limit: "25", country: "JP", lang: "ja_jp",
        }).toString();
        const res = await fetch(url, {
          headers: { "user-agent": "Nosvel/1.0" },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) throw new Error("iTunes HTTP " + res.status);
        const data = await res.json();
        for (const item of data.results ?? []) {
          const remoteTitle = String(item.trackName ?? "");
          const t = norm(remoteTitle);
          const baseMatch = titleMatches(ntBase, baseTitle(remoteTitle));
          const directMatch = titleMatches(nt, t);
          if (!directMatch && !baseMatch) continue;
          const remoteVersion = versionKind(remoteTitle);
          if (remoteVersion !== localVersion) continue;
          const a = norm(item.artistName);
          const alb = norm(item.collectionName);
          let score = t === nt ? 2 : 1;
          if (a && na && (a === na || a.includes(na) || na.includes(a))) score += 2;
          if (alb && nalb && (alb === nalb || alb.startsWith(nalb) || nalb.startsWith(alb))) score += 3;
          if (remoteVersion && remoteVersion === localVersion) score += 1;
          if (Number.isInteger(item.trackCount) && item.trackCount >= 4) score += 1;
          if (score > bestScore) {
            bestScore = score;
            best = item;
          }
        }
        if (bestScore >= 3) break;
      }
      if (!best || bestScore < 2) return null;
      return {
        album: String(best.collectionName ?? "").trim(),
        genre: String(best.primaryGenreName ?? "").trim(),
        date: String(best.releaseDate ?? "").slice(0, 10),
        trackNo: Number.isInteger(best.trackNumber) && best.trackNumber > 0 && best.trackNumber <= 999
          ? best.trackNumber : null,
      };
    } catch (err) {
      lastError = err;
      await sleep(400 * (attempt + 1));
    }
  }
  throw lastError ?? new Error("iTunes lookup failed");
}

const config = loadConfig(process.env);
const db = openDb(config.dbPath);
const members = memberIdFilter
  ? [{ id: memberIdFilter, username: "(member-id)" }]
  : username
    ? db.prepare("SELECT id, username FROM members WHERE username = ? AND deleted_at IS NULL").all(username)
    : db.prepare("SELECT id, username FROM members WHERE deleted_at IS NULL").all();

const summary = { dryRun, members: members.length, total: 0, changed: 0, failed: 0, withTrackNo: 0, withGenre: 0 };
const changes = [];
try {
  for (const member of members) {
    const tracks = listLibraryTracks(db, member.id);
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      summary.total++;
      const fixed = fixTrackMetadata(track);
      let remote = null;
      try {
        remote = await itunesLookup(fixed.title, fixed.artist, fixed.album);
      } catch {
        summary.failed++;
      }
      if (remote) {
        if (!fixed.trackNo && remote.trackNo) fixed.trackNo = remote.trackNo;
        if ((!fixed.genre || fixed.genre === "Other") && remote.genre && remote.genre.toLowerCase() !== "music") {
          fixed.genre = remote.genre.slice(0, 50);
        }
        if (!fixed.date && /^\d{4}-\d{2}-\d{2}$/.test(remote.date)) fixed.date = remote.date;
      }
      const changed = fixed.title !== track.title || fixed.artist !== track.artist
        || fixed.album !== track.album || fixed.albumArtist !== track.albumArtist
        || fixed.date !== track.date || fixed.genre !== track.genre || fixed.trackNo !== track.trackNo;
      if (fixed.trackNo) summary.withTrackNo++;
      if (fixed.genre && fixed.genre !== "Other") summary.withGenre++;
      if (changed) {
        summary.changed++;
        changes.push({
          member: member.username, id: track.id, title: fixed.title, artist: fixed.artist,
          before: {
            title: track.title, artist: track.artist, albumArtist: track.albumArtist,
            trackNo: track.trackNo, genre: track.genre, date: track.date,
          },
          after: {
            albumArtist: fixed.albumArtist, trackNo: fixed.trackNo, genre: fixed.genre, date: fixed.date,
          },
        });
        if (!dryRun) {
          if (!updateLibraryTrackMetadata(db, member.id, track.id, fixed)) {
            throw new Error("failed to update " + track.id);
          }
          db.prepare("INSERT INTO audit_logs (id, actor_member_id, action, detail, created_at) VALUES (lower(hex(randomblob(16))), ?, ?, ?, ?)")
            .run(member.id, "library.metadata_repair", track.id, new Date().toISOString());
        }
      }
      if (i < tracks.length - 1 && delayMs > 0) await sleep(delayMs);
    }
  }
  console.log(JSON.stringify({ summary, changes }, null, 2));
} finally {
  db.close();
}
