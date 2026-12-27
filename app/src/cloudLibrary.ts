import { randomUUID } from "node:crypto";
import { createReadStream, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import type { DatabaseSync } from "node:sqlite";
import { safeExistingFile, safeReadText } from "./fsSafe.js";
import { getLicense } from "./licenses.js";
import {
  createLibraryTrack,
  deleteLibraryTrack,
  getLibraryTrack,
  listLibraryAlbums,
  listLibraryTracks,
  memberLibraryBytes,
} from "./libraryCatalog.js";
import { mimeTypeForExt, type TrackObjectStorage } from "./objectStorage.js";
import type { TrackResult } from "./pipeline.js";
import type { TrackCache } from "./trackCache.js";

export const ALLOWED_AUDIO_EXTS = new Set([".mp3", ".m4a", ".flac", ".ogg", ".opus", ".wav", ".aac"]);
const MAX_LYRICS_BYTES = 200 * 1024;

export function remainingLibraryQuota(db: DatabaseSync, memberId: string): number | null {
  const license = getLicense(db, memberId);
  return license ? Math.max(0, license.quotaBytes - memberLibraryBytes(db, memberId)) : null;
}

function parseRange(header: string | undefined, size: number): [number, number] | null | "invalid" {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || size <= 0 || (match[1] === "" && match[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (!Number.isInteger(suffix) || suffix <= 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Number(match[2]);
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start >= size) return "invalid";
    end = Math.min(end, size - 1);
  }
  return [start, end];
}

function streamResponse(path: string, requestRange: string | undefined, size: number, contentType: string): Response {
  const range = parseRange(requestRange, size);
  if (range === "invalid") {
    return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}`, "accept-ranges": "bytes" } });
  }
  if (range) {
    const [start, end] = range;
    const body = Readable.toWeb(createReadStream(path, { start, end })) as unknown as ReadableStream<Uint8Array>;
    return new Response(body, {
      status: 206,
      headers: {
        "content-type": contentType,
        "content-length": String(end - start + 1),
        "content-range": `bytes ${start}-${end}/${size}`,
        "accept-ranges": "bytes",
      },
    });
  }
  const body = Readable.toWeb(createReadStream(path)) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { "content-type": contentType, "content-length": String(size), "accept-ranges": "bytes" },
  });
}

export type CloudMemberLibrary = {
  albums(memberId: string): Promise<{ id: string; name: string; artist: string; songCount?: number }[]>;
  songs(memberId: string): Promise<{ id: string; title: string; artist: string; album: string; albumArtist?: string; date?: string; genre?: string; addedAt?: string }[]>;
  song(memberId: string, songId: string): Promise<{ id: string; title: string; artist: string; album: string; genre?: string; duration?: number; lyrics: string; hasLyrics: boolean } | null>;
  stream(memberId: string, songId: string, range?: string): Promise<Response | null>;
  deleteSong(memberId: string, songId: string): Promise<boolean>;
  deleteMemberData(memberId: string): Promise<void>;
};

export function createCloudMemberLibrary(deps: {
  db: DatabaseSync;
  storage: Pick<TrackObjectStorage, "remove">;
  cache: Pick<TrackCache, "ensureCached" | "removeTrack">;
  deleteCover?: (trackId: string) => void;
}): CloudMemberLibrary {
  const { db, storage, cache } = deps;
  return {
    async albums(memberId) {
      return listLibraryAlbums(db, memberId);
    },
    async songs(memberId) {
      return listLibraryTracks(db, memberId).map((t) => ({
        id: t.id,
        title: t.title,
        artist: t.artist,
        album: t.album,
        albumArtist: t.albumArtist,
        date: t.date,
        genre: t.genre,
        addedAt: t.addedAt,
      }));
    },
    async song(memberId, songId) {
      const track = getLibraryTrack(db, memberId, songId);
      if (!track) return null;
      return {
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        genre: track.genre,
        ...(track.durationSec !== null ? { duration: track.durationSec } : {}),
        lyrics: track.lyrics,
        hasLyrics: track.hasLyrics,
      };
    },
    async stream(memberId, songId, range) {
      const track = getLibraryTrack(db, memberId, songId);
      if (!track) return null;
      const path = await cache.ensureCached(track);
      const size = statSync(path).size;
      const mime = track.mimeType || mimeTypeForExt(track.ext);
      return streamResponse(path, range, size, mime);
    },
    async deleteSong(memberId, songId) {
      const track = getLibraryTrack(db, memberId, songId);
      if (!track) return false;
      await storage.remove(track.objectKey);
      await cache.removeTrack(track.id);
      try { deps.deleteCover?.(track.id); } catch {}
      return deleteLibraryTrack(db, memberId, track.id);
    },
    async deleteMemberData(memberId) {
      const rows = db
        .prepare("SELECT id, object_key FROM library_tracks WHERE member_id = ?")
        .all(memberId) as { id: string; object_key: string }[];
      for (const row of rows) {
        await storage.remove(row.object_key);
        await cache.removeTrack(row.id);
        try { deps.deleteCover?.(row.id); } catch {}
      }
    },
  };
}

export type CloudIngest = {
  ingestResult(memberId: string, result: TrackResult): Promise<TrackResult>;
  ingestFallback(memberId: string, filename: string, stagedDir: string): Promise<{ storedAs: string }>;
  ingestBytes(memberId: string, filename: string, data: Uint8Array): Promise<{ storedAs: string; trackId?: string }>;
};

export function createCloudIngest(deps: {
  db: DatabaseSync;
  storage: Pick<TrackObjectStorage, "put" | "remove">;
  processedDir: string;
}): CloudIngest {
  const { db, storage } = deps;
  const processedRoot = resolve(deps.processedDir);

  const storeTrack = async (
    memberId: string,
    rootDir: string,
    sourcePath: string,
    meta: { title: string; artist: string; album: string; albumArtist?: string; date?: string; genre?: string; trackNo?: number | null; hasArt: boolean; hasLyrics: boolean; readLyrics: boolean },
  ): Promise<{ id: string; title: string; artist: string; album: string; hasLyrics: boolean }> => {
    const full = safeExistingFile(rootDir, sourcePath);
    if (!full) throw new Error("invalid processed file");
    const ext = extname(full).toLowerCase();
    if (!ALLOWED_AUDIO_EXTS.has(ext)) throw new Error("unsupported audio extension");
    const size = lstatSync(full).size;
    if (size <= 0) throw new Error("invalid media");
    const lyrics = meta.readLyrics ? safeReadText(rootDir, full.replace(/\.[^/.]+$/, ".lrc"), MAX_LYRICS_BYTES) : "";
    const hasLyrics = meta.hasLyrics || Boolean(lyrics);
    const id = randomUUID();
    const stored = await storage.put(memberId, id, ext, full);
    try {
      createLibraryTrack(db, {
        id,
        memberId,
        title: meta.title || "Unknown",
        artist: meta.artist || "Unknown",
        album: meta.album || "Unknown",
        albumArtist: meta.albumArtist?.trim() || meta.artist || "Unknown",
        date: meta.date ?? "",
        genre: meta.genre?.trim() || "Other",
        trackNo: typeof meta.trackNo === "number" && Number.isFinite(meta.trackNo) ? meta.trackNo : null,
        hasArt: meta.hasArt,
        hasLyrics,
        lyrics,
        ext,
        mimeType: mimeTypeForExt(ext),
        objectKey: stored.objectKey,
        sizeBytes: stored.sizeBytes,
        sha256: stored.sha256,
      });
    } catch (err) {
      await storage.remove(stored.objectKey).catch(() => {});
      throw err;
    }
    return { id, title: meta.title || "Unknown", artist: meta.artist || "Unknown", album: meta.album || "Unknown", hasLyrics };
  };

  return {
    async ingestResult(memberId, result) {
      if (!result || typeof result.path !== "string" || !result.path) throw new Error("invalid processed path");
      const stored = await storeTrack(memberId, processedRoot, result.path, {
        title: result.title,
        artist: result.artist,
        album: result.album,
        albumArtist: result.albumArtist,
        date: result.date,
        genre: result.genre,
        trackNo: result.trackNo ?? null,
        hasArt: Boolean(result.hasArt),
        hasLyrics: Boolean(result.hasLyrics),
        readLyrics: true,
      });
      return {
        ...result,
        title: stored.title,
        artist: stored.artist,
        album: stored.album,
        hasLyrics: stored.hasLyrics,
      };
    },
    async ingestFallback(memberId, filename, stagedDir) {
      const root = resolve(stagedDir);
      const safeName = basename(filename).replace(/[\x00-\x1f\\]/g, "_") || "upload";
      let candidate = safeExistingFile(root, join(root, safeName));
      if (!candidate) {
        try {
          const entries = readdirSync(root);
          for (const entry of entries) {
            const found = safeExistingFile(root, join(root, entry));
            if (found) { candidate = found; break; }
          }
        } catch {}
      }
      if (!candidate) throw new Error("staged file is not a regular file");
      const ext = extname(candidate);
      const title = basename(candidate, ext).replace(/[_]+/g, " ").trim() || "Unknown";
      await storeTrack(memberId, root, candidate, {
        title,
        artist: "Unknown",
        album: "Unknown",
        hasArt: false,
        hasLyrics: false,
        readLyrics: false,
      });
      return { storedAs: basename(candidate) };
    },
    async ingestBytes(memberId, filename, data) {
      const safeName = basename(filename).replace(/[\x00-\x1f\\]/g, "_") || "upload";
      const ext = extname(safeName);
      if (!ALLOWED_AUDIO_EXTS.has(ext.toLowerCase())) throw new Error("invalid media");
      if (!data || data.byteLength <= 0) throw new Error("invalid media");
      mkdirSync(processedRoot, { recursive: true });
      const tmp = mkdtempSync(join(processedRoot, ".direct-"));
      try {
        const file = join(tmp, safeName);
        writeFileSync(file, data);
        const stem = basename(safeName, ext).trim() || "Unknown";
        const stored = await storeTrack(memberId, tmp, file, {
          title: stem,
          artist: "Unknown",
          album: "Unknown",
          hasArt: false,
          hasLyrics: false,
          readLyrics: false,
        });
        return { storedAs: safeName, trackId: stored.id };
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    },
  };
}
