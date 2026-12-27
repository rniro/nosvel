import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack } from "./libraryCatalog.js";
import type { TrackCache } from "./trackCache.js";

export type CoverArt = { mime: string; data: Uint8Array };
export type CoverArtProvider = (memberId: string, trackId: string) => Promise<CoverArt | null>;

const MAX_CACHE_BYTES = 24 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 200;

export function createCoverArtProvider(deps: {
  db: DatabaseSync;
  cache: Pick<TrackCache, "ensureCached">;
  runFfmpeg?: (args: string[]) => Promise<Uint8Array>;
}): CoverArtProvider {
  const execFileAsync = promisify(execFile);
  const runFfmpeg = deps.runFfmpeg ?? (async (args: string[]) => {
    const result = await execFileAsync("ffmpeg", args, {
      encoding: "buffer",
      timeout: 20_000,
      maxBuffer: 20 * 1024 * 1024,
    }) as unknown as { stdout: Buffer };
    return new Uint8Array(result.stdout);
  });
  const memory = new Map<string, Uint8Array>();
  let cacheBytes = 0;

  const remember = (trackId: string, data: Uint8Array): void => {
    if (data.byteLength === 0 || data.byteLength > MAX_CACHE_BYTES) return;
    memory.set(trackId, data);
    cacheBytes += data.byteLength;
    for (const [id, value] of memory) {
      if (cacheBytes <= MAX_CACHE_BYTES && memory.size <= MAX_CACHE_ENTRIES) break;
      memory.delete(id);
      cacheBytes -= value.byteLength;
    }
  };

  return async (memberId, trackId) => {
    const track = getLibraryTrack(deps.db, memberId, trackId);
    if (!track) return null;
    const cached = memory.get(track.id);
    if (cached) return { mime: "image/jpeg", data: cached };
    let audioPath: string;
    try {
      audioPath = await deps.cache.ensureCached(track);
    } catch {
      return null;
    }
    try {
      const data = await runFfmpeg([
        "-hide_banner", "-loglevel", "error",
        "-i", audioPath,
        "-map", "0:v:0", "-an", "-vframes", "1",
        "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
      ]);
      if (!data || data.byteLength === 0) return null;
      remember(track.id, data);
      return { mime: "image/jpeg", data };
    } catch {
      return null;
    }
  };
}