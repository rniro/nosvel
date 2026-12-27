#!/usr/bin/env node
import { loadConfig } from "../dist/config.js";
import { openDb } from "../dist/db.js";

const dryRun = process.argv.includes("--dry-run");
const delayMs = Number(process.env.GENRE_REFRESH_DELAY_MS ?? 1500);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function norm(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/【[^】]*】/g, " ")
    .replace(/\([^)]*\)|（[^）]*）|\[[^\]]*\]/g, " ")
    .replace(/[^0-9a-zぁ-んァ-ヶ一-龠]+/g, "");
}
function sim(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 3;
  if (a.length >= 2 && b.length >= 2 && (a.includes(b) || b.includes(a))) return 1;
  return 0;
}
function scoreMatch(title, artist, trackName, artistName) {
  const nt = norm(title), na = norm(artist), tt = norm(trackName), ta = norm(artistName);
  const direct = sim(nt, tt) + sim(na, ta);
  const swapped = sim(nt, ta) + sim(na, tt);
  const best = Math.max(direct, swapped);
  const primary = Math.max(sim(nt, tt), sim(nt, ta));
  return primary >= 1 ? best : 0;
}

async function lookupGenre(title, artist) {
  const term = (title + " " + artist).trim();
  const url = "https://itunes.apple.com/search?" + new URLSearchParams({
    term, entity: "song", limit: "10", country: "JP", lang: "ja_jp",
  }).toString();
  const res = await fetch(url, { headers: { "user-agent": "Nosvel/1.0" }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error("iTunes HTTP " + res.status);
  const data = await res.json();
  let best = null, bestScore = 0;
  for (const item of data.results ?? []) {
    const score = scoreMatch(title, artist, item.trackName, item.artistName);
    if (score > bestScore) { bestScore = score; best = item; }
  }
  if (!best || bestScore < 3) return null;
  const genre = String(best.primaryGenreName ?? "").trim();
  if (!genre || genre.toLowerCase() === "music") return null;
  return genre;
}

const config = loadConfig(process.env);
const db = openDb(config.dbPath);
const rows = db.prepare("SELECT id, member_id, title, artist, genre FROM library_tracks WHERE deleted_at IS NULL AND (genre IS NULL OR TRIM(genre) = '' OR genre = 'Other')").all();
let updated = 0, skipped = 0, failed = 0;
const updates = [];
try {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    try {
      const genre = await lookupGenre(row.title, row.artist);
      if (genre) {
        updates.push({ id: row.id, title: row.title, artist: row.artist, genre });
        if (!dryRun) {
          db.prepare("UPDATE library_tracks SET genre = ?, updated_at = ? WHERE id = ? AND member_id = ?")
            .run(genre, new Date().toISOString(), row.id, row.member_id);
        }
        updated++;
      } else {
        skipped++;
      }
    } catch {
      failed++;
    }
    if (i < rows.length - 1 && delayMs > 0) await sleep(delayMs);
  }
  console.log(JSON.stringify({ total: rows.length, updated, skipped, failed, dryRun, updates }, null, 2));
} finally {
  db.close();
}
