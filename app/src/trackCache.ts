import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { LibraryTrack } from "./libraryCatalog.js";
import type { TrackObjectStorage } from "./objectStorage.js";

export type TrackCache = {
  ensureCached(track: LibraryTrack): Promise<string>;
  removeTrack(trackId: string): Promise<void>;
  evict(): Promise<void>;
  pathOf(track: Pick<LibraryTrack, "id" | "ext">): string;
};

type CacheRow = {
  track_id: string;
  cache_path: string;
  size_bytes: number;
  last_accessed_at: string;
};

export function createTrackCache(deps: {
  db: DatabaseSync;
  storage: Pick<TrackObjectStorage, "get">;
  cacheDir: string;
  maxBytes: number;
  now?: () => Date;
}): TrackCache {
  mkdirSync(deps.cacheDir, { recursive: true });
  const cacheRoot = resolve(deps.cacheDir);
  const now = deps.now ?? (() => new Date());
  const inFlight = new Map<string, Promise<string>>();

  const safeName = (track: Pick<LibraryTrack, "id" | "ext">): string => {
    const id = track.id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "track";
    const ext = /^\.[A-Za-z0-9]{1,10}$/.test(track.ext) ? track.ext.toLowerCase() : "";
    return `${id}${ext}`;
  };

  const pathOf = (track: Pick<LibraryTrack, "id" | "ext">): string => {
    const full = resolve(cacheRoot, safeName(track));
    if (!full.startsWith(cacheRoot + sep)) throw new Error("invalid cache path");
    return full;
  };

  const removeRowAndFile = (row: CacheRow): void => {
    try {
      const full = resolve(row.cache_path);
      if (full.startsWith(cacheRoot + sep)) rmSync(full, { force: true });
    } catch {
      // ignore file cleanup failures
    }
    deps.db.prepare("DELETE FROM track_cache WHERE track_id = ?").run(row.track_id);
  };

  const evict = async (protectTrackId?: string): Promise<void> => {
    const all = deps.db
      .prepare("SELECT track_id, cache_path, size_bytes, last_accessed_at FROM track_cache ORDER BY last_accessed_at ASC, track_id ASC")
      .all() as CacheRow[];
    let total = all.reduce((sum, row) => sum + Number(row.size_bytes), 0);
    for (const row of all) {
      if (total <= deps.maxBytes) break;
      if (row.track_id === protectTrackId) continue;
      total -= Number(row.size_bytes);
      removeRowAndFile(row);
    }
  };

  const ensureCached = async (track: LibraryTrack): Promise<string> => {
    const target = pathOf(track);
    const row = deps.db
      .prepare("SELECT track_id, cache_path, size_bytes, last_accessed_at FROM track_cache WHERE track_id = ?")
      .get(track.id) as CacheRow | undefined;
    if (row && row.cache_path === target && existsSync(target)) {
      deps.db.prepare("UPDATE track_cache SET last_accessed_at = ? WHERE track_id = ?").run(now().toISOString(), track.id);
      return target;
    }
    if (row) deps.db.prepare("DELETE FROM track_cache WHERE track_id = ?").run(track.id);
    const existing = inFlight.get(track.id);
    if (existing) return existing;

    const pending = (async () => {
      mkdirSync(cacheRoot, { recursive: true });
      const tmp = resolve(cacheRoot, `.tmp-${randomUUID()}`);
      if (!tmp.startsWith(cacheRoot + sep)) throw new Error("invalid temp cache path");
      try {
        await deps.storage.get(track.objectKey, tmp, track.sha256);
        renameSync(tmp, target);
        const size = statSync(target).size;
        deps.db
          .prepare(
            `INSERT INTO track_cache (track_id, cache_path, size_bytes, last_accessed_at)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(track_id) DO UPDATE SET cache_path = excluded.cache_path, size_bytes = excluded.size_bytes, last_accessed_at = excluded.last_accessed_at`,
          )
          .run(track.id, target, size, now().toISOString());
        await evict(track.id);
        return target;
      } catch (err) {
        rmSync(tmp, { force: true });
        throw err;
      }
    })();
    inFlight.set(track.id, pending);
    try {
      return await pending;
    } finally {
      inFlight.delete(track.id);
    }
  };

  return {
    ensureCached,
    pathOf,
    async removeTrack(trackId) {
      const row = deps.db
        .prepare("SELECT track_id, cache_path, size_bytes, last_accessed_at FROM track_cache WHERE track_id = ?")
        .get(trackId) as CacheRow | undefined;
      if (row) removeRowAndFile(row);
    },
    evict,
  };
}