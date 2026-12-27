import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { ALLOWED_AUDIO_EXTS } from "./cloudLibrary.js";
import { safeExistingFile, safeReadText } from "./fsSafe.js";
import { createLibraryTrack } from "./libraryCatalog.js";
import { mimeTypeForExt, type TrackObjectStorage } from "./objectStorage.js";

const MAX_LYRICS_BYTES = 200 * 1024;

export type LegacyTrackMeta = {
  path: string;
  title?: string | null;
  artist?: string | null;
  album?: string | null;
  albumArtist?: string | null;
  date?: string | null;
  genre?: string | null;
  trackNo?: number | null;
  discNo?: number | null;
  bitRate?: number | null;
  sampleRate?: number | null;
  channels?: number | null;
  durationSec?: number | null;
  hasArt?: boolean;
  hasLyrics?: boolean;
};

export type MigrationItem = {
  memberId: string;
  relativePath: string;
  status: "dry-run" | "migrated" | "skipped" | "error";
  bytes?: number;
  error?: string;
};

export type MigrationSummary = {
  dryRun: boolean;
  scannedMembers: number;
  ignoredDirectories: string[];
  scannedFiles: number;
  migrated: number;
  skipped: number;
  errors: number;
  bytes: number;
  items: MigrationItem[];
};

export type CloudMigrationDeps = {
  db: DatabaseSync;
  storage: Pick<TrackObjectStorage, "put" | "remove">;
  memberMusicRoot: string;
  legacyTracks?: LegacyTrackMeta[];
};

export function deterministicTrackId(memberId: string, relativePath: string): string {
  const hex = createHash("sha256").update(`nosvel-migration:v1:${memberId}:${relativePath}`).digest("hex");
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function normalizeLegacyPath(raw: string, containerRoot: string): string | null {
  const clean = raw.replace(/\\/g, "/").trim();
  if (!clean) return null;
  if (!clean.startsWith("/")) return resolve(containerRoot, clean);
  const abs = resolve(clean);
  if (abs === containerRoot || abs.startsWith(containerRoot + sep)) return abs;
  if (clean.startsWith("/music/")) return resolve(containerRoot, clean.slice("/music/".length));
  return abs;
}

function buildMetadataIndex(tracks: LegacyTrackMeta[], containerRoot: string): Map<string, LegacyTrackMeta> {
  const index = new Map<string, LegacyTrackMeta>();
  for (const track of tracks) {
    const full = normalizeLegacyPath(track.path, containerRoot);
    if (full) index.set(full, track);
  }
  return index;
}

function walkAudioFiles(root: string): { full: string; rel: string }[] {
  const out: { full: string; rel: string }[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, relDir: string): void => {
    const entries = (() => {
      try { return readdirSync(dir, { withFileTypes: true }); } catch { return []; }
    })();
    for (const entry of entries.sort((a, b) => String(a.name).localeCompare(String(b.name)))) {
      const name = String(entry.name);
      const full = join(dir, name);
      const rel = relDir ? relDir + "/" + name : name;
      let st;
      try { st = lstatSync(full); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!st.isFile() || st.size <= 0) continue;
      if (!ALLOWED_AUDIO_EXTS.has(extname(name).toLowerCase())) continue;
      if (seen.has(full)) continue;
      seen.add(full);
      out.push({ full, rel });
    }
  };
  walk(root, "");
  return out;
}

export async function migrateLegacyLibrary(
  deps: CloudMigrationDeps,
  opts: { dryRun?: boolean; log?: (line: string) => void } = {},
): Promise<MigrationSummary> {
  const dryRun = Boolean(opts.dryRun);
  const log = opts.log ?? (() => {});
  const musicRoot = resolve(deps.memberMusicRoot);
  const containerRoot = resolve(dirname(musicRoot));
  const metaIndex = buildMetadataIndex(deps.legacyTracks ?? [], containerRoot);
  const summary: MigrationSummary = {
    dryRun,
    scannedMembers: 0,
    ignoredDirectories: [],
    scannedFiles: 0,
    migrated: 0,
    skipped: 0,
    errors: 0,
    bytes: 0,
    items: [],
  };

  const activeRows = deps.db
    .prepare("SELECT id FROM members WHERE status = 'active'")
    .all() as { id: string }[];
  const activeIds = new Set(activeRows.map((r) => r.id));

  const dirEntries = (() => {
    try { return readdirSync(musicRoot, { withFileTypes: true }); } catch (err) {
      throw new Error("member music root is not readable: " + (err instanceof Error ? err.message : String(err)));
    }
  })();

  for (const entry of dirEntries) {
    if (typeof entry === "string" || !entry.isDirectory()) continue;
    const memberId = String(entry.name);
    if (!activeIds.has(memberId)) {
      summary.ignoredDirectories.push(memberId);
      continue;
    }
    const memberDir = join(musicRoot, memberId, "music");
    let st;
    try { st = lstatSync(memberDir); } catch { continue; }
    if (st.isSymbolicLink() || !st.isDirectory()) continue;
    summary.scannedMembers++;
    const files = walkAudioFiles(memberDir);
    log(`member ${memberId}: ${files.length} audio file(s)`);
    for (const item of files) {
      summary.scannedFiles++;
      const relativePath = relative(musicRoot, item.full).split(sep).join("/");
      const full = resolve(item.full);
      try {
        const safe = safeExistingFile(memberDir, full);
        if (!safe) throw new Error("not a regular file inside member library");
        const ext = extname(full).toLowerCase();
        if (!ALLOWED_AUDIO_EXTS.has(ext)) throw new Error("unsupported audio extension");
        const id = deterministicTrackId(memberId, relativePath);
        const existing = deps.db
          .prepare("SELECT id, deleted_at FROM library_tracks WHERE id = ? AND member_id = ?")
          .get(id, memberId) as { id: string; deleted_at: string | null } | undefined;
        if (existing) {
          summary.skipped++;
          summary.items.push({ memberId, relativePath, status: "skipped" });
          log(`skip ${relativePath} (already migrated)`);
          continue;
        }
        const stFile = lstatSync(safe);
        if (!stFile.isFile() || stFile.size <= 0) throw new Error("invalid media size");
        const meta = metaIndex.get(full);
        const lyricsPath = full.replace(/\.[^/.]+$/, ".lrc");
        const lyrics = safeReadText(memberDir, lyricsPath, MAX_LYRICS_BYTES);
        const hasLyrics = Boolean(meta?.hasLyrics) || Boolean(lyrics);
        const stem = basename(full, extname(full)).replace(/[_]+/g, " ").trim();
        const title = meta?.title?.trim() || stem || "Unknown";
        const artist = meta?.artist?.trim() || "Unknown";
        const album = meta?.album?.trim() || "Unknown";
        const albumArtist = meta?.albumArtist?.trim() || undefined;
        if (dryRun) {
          summary.bytes += stFile.size;
          summary.items.push({ memberId, relativePath, status: "dry-run", bytes: stFile.size });
          log(`dry-run ${relativePath} (${stFile.size} bytes)`);
          continue;
        }
        const stored = await deps.storage.put(memberId, id, ext, safe);
        if (stored.sizeBytes !== stFile.size || stored.sizeBytes <= 0) {
          await deps.storage.remove(stored.objectKey).catch(() => {});
          throw new Error("stored size mismatch");
        }
        try {
          createLibraryTrack(deps.db, {
            id,
            memberId,
            title,
            artist,
            album,
            albumArtist,
            date: meta?.date ?? "",
            genre: meta?.genre?.trim() || "Other",
            trackNo: typeof meta?.trackNo === "number" && Number.isFinite(meta.trackNo) ? meta.trackNo : null,
            discNo: typeof meta?.discNo === "number" && Number.isFinite(meta.discNo) ? meta.discNo : null,
            bitRate: typeof meta?.bitRate === "number" && Number.isFinite(meta.bitRate) ? meta.bitRate : null,
            sampleRate: typeof meta?.sampleRate === "number" && Number.isFinite(meta.sampleRate) ? meta.sampleRate : null,
            channels: typeof meta?.channels === "number" && Number.isFinite(meta.channels) ? meta.channels : null,
            durationSec: typeof meta?.durationSec === "number" && Number.isFinite(meta.durationSec) ? meta.durationSec : null,
            hasArt: Boolean(meta?.hasArt),
            hasLyrics,
            lyrics,
            ext,
            mimeType: mimeTypeForExt(ext),
            objectKey: stored.objectKey,
            sizeBytes: stored.sizeBytes,
            sha256: stored.sha256,
          });
        } catch (err) {
          await deps.storage.remove(stored.objectKey).catch(() => {});
          throw err;
        }
        summary.migrated++;
        summary.bytes += stored.sizeBytes;
        summary.items.push({ memberId, relativePath, status: "migrated", bytes: stored.sizeBytes });
        log(`migrated ${relativePath} -> ${title}`);
      } catch (err) {
        summary.errors++;
        const message = err instanceof Error ? err.message : String(err);
        summary.items.push({ memberId, relativePath, status: "error", error: message });
        log(`error ${relativePath}: ${message}`);
      }
    }
  }
  return summary;
}
