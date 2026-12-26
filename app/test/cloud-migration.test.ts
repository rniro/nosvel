import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, softDeleteMember } from "../src/members.js";
import { migrateLegacyLibrary } from "../src/cloudMigration.js";

function fakeStorage(failName?: string) {
  const objects = new Map<string, Buffer>();
  const put = vi.fn(async (memberId: string, trackId: string, ext: string, sourcePath: string) => {
    if (failName && sourcePath.endsWith(failName)) throw new Error("upload boom");
    const data = readFileSync(sourcePath);
    const objectKey = `member/${memberId}/tracks/${trackId}${ext}`;
    objects.set(objectKey, data);
    return { objectKey, sizeBytes: data.length, sha256: createHash("sha256").update(data).digest("hex") };
  });
  const remove = vi.fn(async (objectKey: string) => { objects.delete(objectKey); });
  return { put, remove, objects };
}

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-migrate-")));
  const memberMusicRoot = join(root, "member");
  mkdirSync(memberMusicRoot, { recursive: true });
  const db = openDb(":memory:");
  migrate(db);
  const a = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
  const b = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
  const deleted = createMember(db, { navidromeUserId: "nd-d", username: "gone" });
  softDeleteMember(db, deleted.id);
  const aDir = join(memberMusicRoot, a.id, "music", "Artist", "Album");
  const bDir = join(memberMusicRoot, b.id, "music");
  const dDir = join(memberMusicRoot, deleted.id, "music");
  mkdirSync(aDir, { recursive: true });
  mkdirSync(bDir, { recursive: true });
  mkdirSync(dDir, { recursive: true });
  writeFileSync(join(aDir, "song.mp3"), "audio-a-song");
  writeFileSync(join(aDir, "song.lrc"), "[00:00]hello");
  writeFileSync(join(aDir, "unknown_song.flac"), "audio-a-fallback");
  writeFileSync(join(aDir, "notes.txt"), "ignore me");
  writeFileSync(join(bDir, "bob.m4a"), "audio-b");
  writeFileSync(join(dDir, "deleted.mp3"), "audio-deleted");
  const legacyTracks = [
    {
      path: `/music/member/${a.id}/music/Artist/Album/song.mp3`,
      title: "Song Title",
      artist: "Artist Name",
      album: "Album Name",
      albumArtist: "Album Artist",
      genre: "Rock",
      trackNo: 3,
      durationSec: 123.5,
      hasArt: true,
    },
    {
      path: `member/${b.id}/music/bob.m4a`,
      title: "Bob Song",
      artist: "Bob",
      album: "Bob Album",
    },
  ];
  return { root, memberMusicRoot, db, a, b, deleted, legacyTracks };
}

describe("cloud migration", () => {
  it("dry-runs active members only and writes nothing", async () => {
    const { root, memberMusicRoot, db, a, b, deleted, legacyTracks } = setup();
    try {
      const storage = fakeStorage();
      const summary = await migrateLegacyLibrary(
        { db, storage, memberMusicRoot, legacyTracks },
        { dryRun: true },
      );
      expect(summary.dryRun).toBe(true);
      expect(summary.scannedMembers).toBe(2);
      expect(summary.ignoredDirectories).toContain(deleted.id);
      expect(summary.scannedFiles).toBe(3);
      expect(summary.migrated).toBe(0);
      expect(summary.errors).toBe(0);
      expect(summary.items.filter((i) => i.status === "dry-run")).toHaveLength(3);
      expect(summary.bytes).toBe(Buffer.byteLength("audio-a-song") + Buffer.byteLength("audio-a-fallback") + Buffer.byteLength("audio-b"));
      expect(storage.put).not.toHaveBeenCalled();
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_tracks").get()).toEqual({ n: 0 });
      expect(summary.items.some((i) => i.memberId === deleted.id)).toBe(false);
      expect(a.id).not.toBe(b.id);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("migrates metadata, lyrics and fallback tracks, then skips on rerun", async () => {
    const { root, memberMusicRoot, db, a, legacyTracks } = setup();
    try {
      const storage = fakeStorage();
      const logs: string[] = [];
      const summary = await migrateLegacyLibrary(
        { db, storage, memberMusicRoot, legacyTracks },
        { log: (line) => logs.push(line) },
      );
      expect(summary.errors).toBe(0);
      expect(summary.migrated).toBe(3);
      expect(summary.skipped).toBe(0);
      expect(storage.put).toHaveBeenCalledTimes(3);
      expect(logs.some((l) => l.startsWith("migrated ") && l.includes("Artist/Album/song.mp3"))).toBe(true);

      const rows = db
        .prepare("SELECT title, artist, album, album_artist, genre, track_no, duration_sec, has_art, has_lyrics, lyrics, ext, mime_type, object_key, size_bytes, sha256 FROM library_tracks WHERE member_id = ? ORDER BY title")
        .all(a.id) as Record<string, unknown>[];
      expect(rows).toHaveLength(2);
      const song = rows.find((r) => r.title === "Song Title")!;
      expect(song).toMatchObject({
        artist: "Artist Name",
        album: "Album Name",
        album_artist: "Album Artist",
        genre: "Rock",
        track_no: 3,
        duration_sec: 123.5,
        has_art: 1,
        has_lyrics: 1,
        lyrics: "[00:00]hello",
        ext: ".mp3",
        mime_type: "audio/mpeg",
        size_bytes: Buffer.byteLength("audio-a-song"),
      });
      expect(String(song.object_key)).toMatch(/^member\/.*\/tracks\/.*\.mp3$/);
      const fallback = rows.find((r) => r.title === "unknown song")!;
      expect(fallback).toMatchObject({ artist: "Unknown", album: "Unknown", has_lyrics: 0, ext: ".flac", mime_type: "audio/flac" });
      expect(storage.objects.size).toBe(3);

      storage.put.mockClear();
      const second = await migrateLegacyLibrary({ db, storage, memberMusicRoot, legacyTracks });
      expect(second.migrated).toBe(0);
      expect(second.skipped).toBe(3);
      expect(storage.put).not.toHaveBeenCalled();
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_tracks").get()).toEqual({ n: 3 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("records per-file upload errors and continues", async () => {
    const { root, memberMusicRoot, db, legacyTracks } = setup();
    try {
      const storage = fakeStorage("song.mp3");
      const summary = await migrateLegacyLibrary({ db, storage, memberMusicRoot, legacyTracks });
      expect(summary.errors).toBe(1);
      expect(summary.migrated).toBe(2);
      expect(summary.items.find((i) => i.status === "error")?.error).toContain("upload boom");
      expect(storage.put).toHaveBeenCalledTimes(3);
      expect(storage.objects.size).toBe(2);
      expect(db.prepare("SELECT COUNT(*) AS n FROM library_tracks").get()).toEqual({ n: 2 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
