import { describe, it, expect, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, deleteMemberAccount } from "../src/members.js";
import { setLicensePlan } from "../src/licenses.js";
import { createB2ObjectStorage } from "../src/objectStorage.js";
import { createTrackCache } from "../src/trackCache.js";
import {
  createCloudIngest,
  createCloudMemberLibrary,
  remainingLibraryQuota,
} from "../src/cloudLibrary.js";
import { createMemberAccount } from "../src/memberAccount.js";

function fakeTransport() {
  const objects = new Map<string, Buffer>();
  let gets = 0;
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "PUT") {
      objects.set(url, Buffer.from(init?.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    if (method === "GET") {
      gets++;
      const body = objects.get(url);
      return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("missing", { status: 404 });
    }
    if (method === "DELETE") {
      objects.delete(url);
      return new Response(null, { status: 204 });
    }
    return new Response("bad", { status: 400 });
  });
  return { objects, fetch, getGets: () => gets };
}

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-cloud-backend-")));
  const processedDir = join(root, "processed");
  const cacheDir = join(root, "cache");
  mkdirSync(processedDir, { recursive: true });
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const other = createMember(db, { navidromeUserId: "nd-2", username: "bob" });
  setLicensePlan(db, member.id, "custom", 1000);
  setLicensePlan(db, other.id, "custom", 1000);
  const transport = fakeTransport();
  const storage = createB2ObjectStorage({
    endpoint: "https://s3.test",
    region: "us-west-004",
    bucket: "bucket",
    accessKeyId: "key",
    secretAccessKey: "secret",
    encryptionKey: randomBytes(32).toString("base64"),
    transport: { fetch: transport.fetch },
  });
  const cache = createTrackCache({ db, storage, cacheDir, maxBytes: 1024 * 1024 });
  const library = createCloudMemberLibrary({ db, storage, cache });
  const ingest = createCloudIngest({ db, storage, processedDir });
  return { root, processedDir, cacheDir, db, member, other, storage, cache, library, ingest, transport };
}

function processedTrack(processedDir: string, jobId: string, name = "song.m4a", lyrics = "[00:00]hello") {
  const dir = join(processedDir, jobId, "Artist", "Album");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, "audio-data");
  if (lyrics !== null) writeFileSync(path.replace(/\.[^/.]+$/, ".lrc"), lyrics);
  return { path, title: "Song", artist: "Artist", album: "Album", hasArt: true, hasLyrics: Boolean(lyrics) };
}

describe("cloud library and ingest", () => {
  it("ingests processed audio to encrypted B2, indexes metadata, streams with range and caches", async () => {
    const s = setup();
    try {
      const result = processedTrack(s.processedDir, "job-1");
      const ingested = await s.ingest.ingestResult(s.member.id, result);
      expect(ingested).toMatchObject({ title: "Song", artist: "Artist", album: "Album", hasLyrics: true });
      expect(s.transport.objects.size).toBe(1);
      const stored = [...s.transport.objects.values()][0];
      expect(stored.subarray(0, 4).toString("ascii")).toBe("NSV1");
      expect(stored.toString("latin1")).not.toContain("audio-data");

      const rows = s.db.prepare("SELECT id, member_id, title, lyrics, has_lyrics, object_key, size_bytes FROM library_tracks").all() as {
        id: string; member_id: string; title: string; lyrics: string; has_lyrics: number; object_key: string; size_bytes: number;
      }[];
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ member_id: s.member.id, title: "Song", lyrics: "[00:00]hello", has_lyrics: 1, size_bytes: 10 });
      expect(rows[0].object_key).toContain(`member/${s.member.id}/tracks/`);

      expect(await s.library.albums(s.member.id)).toMatchObject([{ name: "Album", artist: "Artist", songCount: 1 }]);
      expect(await s.library.songs(s.member.id)).toMatchObject([{ title: "Song", artist: "Artist", album: "Album" }]);
      expect(await s.library.song(s.member.id, rows[0].id)).toMatchObject({ title: "Song", lyrics: "[00:00]hello", hasLyrics: true });
      expect(remainingLibraryQuota(s.db, s.member.id)).toBe(990);
      expect(remainingLibraryQuota(s.db, s.other.id)).toBe(1000);

      const full = await s.library.stream(s.member.id, rows[0].id);
      expect(full?.status).toBe(200);
      expect(full?.headers.get("content-type")).toBe("audio/mp4");
      expect(full?.headers.get("accept-ranges")).toBe("bytes");
      expect(Buffer.from(await full!.arrayBuffer()).toString()).toBe("audio-data");

      const partial = await s.library.stream(s.member.id, rows[0].id, "bytes=2-5");
      expect(partial?.status).toBe(206);
      expect(partial?.headers.get("content-range")).toBe("bytes 2-5/10");
      expect(partial?.headers.get("content-length")).toBe("4");
      expect(Buffer.from(await partial!.arrayBuffer()).toString()).toBe("dio-");

      const suffix = await s.library.stream(s.member.id, rows[0].id, "bytes=-3");
      expect(suffix?.status).toBe(206);
      expect(suffix?.headers.get("content-range")).toBe("bytes 7-9/10");
      expect(Buffer.from(await suffix!.arrayBuffer()).toString()).toBe("ata");

      const bad = await s.library.stream(s.member.id, rows[0].id, "bytes=99-100");
      expect(bad?.status).toBe(416);
      expect(s.transport.getGets()).toBe(1);

      // tenant isolation
      expect(await s.library.song(s.other.id, rows[0].id)).toBeNull();
      expect(await s.library.stream(s.other.id, rows[0].id)).toBeNull();
      expect(await s.library.songs(s.other.id)).toEqual([]);
      expect(await s.library.albums(s.other.id)).toEqual([]);
      expect(await s.library.deleteSong(s.other.id, rows[0].id)).toBe(false);
      expect(s.transport.objects.size).toBe(1);

      // owner delete removes B2 object, cache file and soft-deletes row
      const cachePath = s.cache.pathOf({ id: rows[0].id, ext: ".m4a" });
      expect(existsSync(cachePath)).toBe(true);
      expect(await s.library.deleteSong(s.member.id, rows[0].id)).toBe(true);
      expect(existsSync(cachePath)).toBe(false);
      expect(s.transport.objects.size).toBe(0);
      expect(await s.library.song(s.member.id, rows[0].id)).toBeNull();
      expect(remainingLibraryQuota(s.db, s.member.id)).toBe(1000);
      expect(await s.library.deleteSong(s.member.id, rows[0].id)).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("rejects processed paths outside the shared directory and cleans up on metadata failure", async () => {
    const s = setup();
    try {
      const outside = join(s.root, "outside.m4a");
      writeFileSync(outside, "x");
      await expect(s.ingest.ingestResult(s.member.id, {
        path: outside, title: "T", artist: "A", album: "B", hasArt: false, hasLyrics: false,
      })).rejects.toThrow("invalid processed file");

      const badExt = processedTrack(s.processedDir, "job-2", "song.exe", null);
      await expect(s.ingest.ingestResult(s.member.id, { ...badExt, hasLyrics: false })).rejects.toThrow("unsupported audio extension");
      expect(s.transport.objects.size).toBe(0);

      const missingLrc = processedTrack(s.processedDir, "job-3", "song.flac", null);
      const done = await s.ingest.ingestResult(s.member.id, { ...missingLrc, hasLyrics: false });
      expect(done.hasLyrics).toBe(false);
      expect(s.transport.objects.size).toBe(1);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("ingests fallback staged files and direct upload bytes", async () => {
    const s = setup();
    try {
      const stagedDir = join(s.root, "staged-1");
      mkdirSync(stagedDir);
      writeFileSync(join(stagedDir, "raw.mp3"), "raw-audio");
      const fallback = await s.ingest.ingestFallback(s.member.id, "raw.mp3", stagedDir);
      expect(fallback).toEqual({ storedAs: "raw.mp3" });
      expect(await s.library.songs(s.member.id)).toMatchObject([{ title: "raw", artist: "Unknown", album: "Unknown" }]);

      const direct = await s.ingest.ingestBytes(s.member.id, "direct.flac", new Uint8Array([1, 2, 3, 4]));
      expect(direct).toMatchObject({ storedAs: "direct.flac" });
      expect(await s.library.songs(s.member.id)).toHaveLength(2);
      await expect(s.ingest.ingestBytes(s.member.id, "direct.exe", new Uint8Array([1]))).rejects.toThrow("invalid media");
      await expect(s.ingest.ingestFallback(s.member.id, "missing.mp3", join(s.root, "nope"))).rejects.toThrow("staged file");
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("member account deletion removes cloud objects before soft-deleting the catalog", async () => {
    const s = setup();
    try {
      await s.ingest.ingestResult(s.member.id, { ...processedTrack(s.processedDir, "job-d", "d.m4a", null), hasLyrics: false });
      await s.ingest.ingestResult(s.other.id, { ...processedTrack(s.processedDir, "job-e", "e.m4a", null), hasLyrics: false });
      expect(s.transport.objects.size).toBe(2);
      const account = createMemberAccount({
        db: s.db,
        navidrome: {
          listLibraries: vi.fn(async () => []),
          deleteUser: vi.fn(async () => {}),
          deleteLibrary: vi.fn(async () => {}),
        } as never,
        provisioner: { deleteMember: vi.fn(async () => {}) },
        avatarDir: join(s.root, "avatars"),
        deleteCloudData: (memberId) => s.library.deleteMemberData(memberId),
      });
      await account.deleteAccount(s.member);
      expect(s.transport.objects.size).toBe(1);
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM library_tracks WHERE member_id = ?").get(s.member.id)).toEqual({ n: 0 });
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM track_cache").get()).toEqual({ n: 0 });
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM library_tracks WHERE member_id = ?").get(s.other.id)).toEqual({ n: 1 });
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("removes all member B2 objects and cache files including soft-deleted rows", async () => {
    const s = setup();
    try {
      const first = processedTrack(s.processedDir, "job-a", "a.m4a", null);
      const second = processedTrack(s.processedDir, "job-b", "b.m4a", null);
      await s.ingest.ingestResult(s.member.id, { ...first, hasLyrics: false });
      await s.ingest.ingestResult(s.member.id, { ...second, hasLyrics: false });
      await s.ingest.ingestResult(s.other.id, { ...processedTrack(s.processedDir, "job-c", "c.m4a", null), hasLyrics: false });
      const ids = (s.db.prepare("SELECT id FROM library_tracks WHERE member_id = ?").all(s.member.id) as { id: string }[]).map((r) => r.id);
      await s.library.stream(s.member.id, ids[0]);
      expect(await s.library.deleteSong(s.member.id, ids[0])).toBe(true);
      expect(s.transport.objects.size).toBe(2);
      await s.library.deleteMemberData(s.member.id);
      expect(s.transport.objects.size).toBe(1);
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM track_cache").get()).toEqual({ n: 0 });
      deleteMemberAccount(s.db, s.member.id);
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM library_tracks WHERE member_id = ?").get(s.member.id)).toEqual({ n: 0 });
      expect(s.db.prepare("SELECT COUNT(*) AS n FROM library_tracks WHERE member_id = ?").get(s.other.id)).toEqual({ n: 1 });
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
