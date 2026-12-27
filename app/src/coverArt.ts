import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack } from "./libraryCatalog.js";
import type { TrackCache } from "./trackCache.js";

export type CoverArt = { mime: string; data: Uint8Array };
export type CoverArtProvider = (memberId: string, trackId: string) => Promise<CoverArt | null>;

export function deleteCoverArt(cacheDir: string, trackId: string): void {
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(trackId)) return;
  const root = resolve(cacheDir, "covers");
  for (const ext of [".jpg", ".none"]) {
    const file = resolve(root, `${trackId}${ext}`);
    if (!file.startsWith(root + sep)) continue;
    try { rmSync(file, { force: true }); } catch {}
  }
}

export function createCoverArtProvider(deps: {
  db: DatabaseSync;
  cache: Pick<TrackCache, "ensureCached">;
  cacheDir: string;
  runFfmpeg?: (args: string[]) => Promise<Uint8Array>;
}): CoverArtProvider {
  const coverRoot = resolve(deps.cacheDir, "covers");
  mkdirSync(coverRoot, { recursive: true });
  const execFileAsync = promisify(execFile);
  const runFfmpeg = deps.runFfmpeg ?? (async (args: string[]) => {
    const result = await execFileAsync("ffmpeg", args, {
      encoding: "buffer",
      timeout: 20_000,
      maxBuffer: 20 * 1024 * 1024,
    }) as unknown as { stdout: Buffer };
    return new Uint8Array(result.stdout);
  });
  const inFlight = new Map<string, Promise<CoverArt | null>>();

  const pathsFor = (trackId: string): { jpg: string; none: string } | null => {
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(trackId)) return null;
    const jpg = resolve(coverRoot, `${trackId}.jpg`);
    const none = resolve(coverRoot, `${trackId}.none`);
    if (!jpg.startsWith(coverRoot + sep) || !none.startsWith(coverRoot + sep)) return null;
    return { jpg, none };
  };

  const loadOrExtract = async (memberId: string, trackId: string): Promise<CoverArt | null> => {
    const track = getLibraryTrack(deps.db, memberId, trackId);
    if (!track) return null;
    const paths = pathsFor(track.id);
    if (!paths) return null;
    if (existsSync(paths.jpg) && statSync(paths.jpg).size > 0) {
      return { mime: "image/jpeg", data: readFileSync(paths.jpg) };
    }
    if (existsSync(paths.none)) return null;
    let audioPath: string;
    try {
      audioPath = await deps.cache.ensureCached(track);
    } catch {
      return null;
    }
    let data: Uint8Array;
    try {
      data = await runFfmpeg([
        "-hide_banner", "-loglevel", "error",
        "-i", audioPath,
        "-map", "0:v:0", "-an", "-vframes", "1",
        "-f", "image2pipe", "-c:v", "mjpeg", "pipe:1",
      ]);
    } catch {
      try { writeFileSync(paths.none, ""); } catch {}
      return null;
    }
    if (!data || data.byteLength === 0) {
      try { writeFileSync(paths.none, ""); } catch {}
      return null;
    }
    const tmp = `${paths.jpg}.tmp-${process.pid}-${Date.now()}`;
    try {
      writeFileSync(tmp, data);
      renameSync(tmp, paths.jpg);
    } catch (err) {
      try { rmSync(tmp, { force: true }); } catch {}
      throw err;
    }
    return { mime: "image/jpeg", data };
  };

  return async (memberId, trackId) => {
    const existing = inFlight.get(trackId);
    if (existing) return existing;
    const pending = loadOrExtract(memberId, trackId);
    inFlight.set(trackId, pending);
    try {
      return await pending;
    } finally {
      inFlight.delete(trackId);
    }
  };
}