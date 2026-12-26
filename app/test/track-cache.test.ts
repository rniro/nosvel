import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack } from "../src/libraryCatalog.js";
import { createTrackCache } from "../src/trackCache.js";

function setup(maxBytes = 8) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-cache-")));
  const cacheDir = join(root, "cache");
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const payloads = new Map<string, Buffer>([
    ["k-a", Buffer.alloc(4, 1)],
    ["k-b", Buffer.alloc(4, 2)],
    ["k-c", Buffer.alloc(4, 3)],
  ]);
  const get = vi.fn(async (objectKey: string, dest: string) => {
    if (!payloads.has(objectKey)) throw new Error("missing");
    const data = payloads.get(objectKey)!;
    writeFileSync(dest, data);
    return { sizeBytes: data.length, sha256: "sha" };
  });
  let clock = 1000;
  const now = () => new Date(clock++);
  const cache = createTrackCache({ db, storage: { get }, cacheDir, maxBytes, now });
  const track = (id: string, key: string) => createLibraryTrack(db, {
    id, memberId: member.id, title: id, artist: "A", album: "B", ext: ".m4a",
    mimeType: "audio/mp4", sizeBytes: 4, sha256: "sha-" + id, objectKey: key,
  });
  return { root, cacheDir, db, member, get, cache, track, payloads };
}

describe("track cache", () => {
  it("fetches once, serves cache hits and removes files on delete", async () => {
    const { root, cacheDir, db, get, cache, track } = setup();
    try {
      const t = track("a", "k-a");
      const path = await cache.ensureCached(t);
      expect(path).toBe(cache.pathOf(t));
      expect(readFileSync(path).length).toBe(4);
      expect(get).toHaveBeenCalledTimes(1);
      await cache.ensureCached(t);
      expect(get).toHaveBeenCalledTimes(1);
      const row = db.prepare("SELECT size_bytes FROM track_cache WHERE track_id = 'a'").get() as { size_bytes: number };
      expect(Number(row.size_bytes)).toBe(4);
      await cache.removeTrack("a");
      expect(existsSync(path)).toBe(false);
      expect(db.prepare("SELECT COUNT(*) AS n FROM track_cache").get()).toEqual({ n: 0 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("evicts least recently used tracks when over capacity", async () => {
    const { root, cache, track } = setup(8);
    try {
      const a = track("a", "k-a");
      const b = track("b", "k-b");
      const c = track("c", "k-c");
      const pa = await cache.ensureCached(a);
      const pb = await cache.ensureCached(b);
      await cache.ensureCached(a);
      const pc = await cache.ensureCached(c);
      expect(existsSync(pa)).toBe(true);
      expect(existsSync(pb)).toBe(false);
      expect(existsSync(pc)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deduplicates concurrent downloads and cleans temp files on failure", async () => {
    const { root, cacheDir, get, cache, track } = setup(16);
    try {
      const t = track("a", "k-a");
      await Promise.all([cache.ensureCached(t), cache.ensureCached(t)]);
      expect(get).toHaveBeenCalledTimes(1);
      const bad = track("b", "missing");
      await expect(cache.ensureCached(bad)).rejects.toThrow("missing");
      expect(existsSync(cache.pathOf(bad))).toBe(false);
      const { readdirSync } = await import("node:fs");
      expect(readdirSync(cacheDir).filter((n) => n.startsWith(".tmp-"))).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
