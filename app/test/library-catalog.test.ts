import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, deleteMemberAccount } from "../src/members.js";
import {
  createLibraryTrack,
  getLibraryTrack,
  listLibraryTracks,
  listLibraryAlbums,
  memberLibraryBytes,
  deleteLibraryTrack,
} from "../src/libraryCatalog.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  return { db, member };
}

describe("library catalog", () => {
  it("creates, lists, groups, sums and soft-deletes tracks", () => {
    const { db, member } = setup();
    const base = {
      memberId: member.id,
      artist: "Artist",
      album: "Album",
      albumArtist: "Artist",
      mimeType: "audio/mp4",
      ext: ".m4a",
      sizeBytes: 100,
      sha256: "a".repeat(64),
    };
    const a = createLibraryTrack(db, { ...base, title: "Song A", trackNo: 2, objectKey: "member/1/tracks/a.m4a" });
    const b = createLibraryTrack(db, { ...base, title: "Song B", trackNo: 1, objectKey: "member/1/tracks/b.m4a", addedAt: "2026-01-02T00:00:00Z" });
    createLibraryTrack(db, { ...base, title: "Other", album: "Other Album", objectKey: "member/1/tracks/c.m4a", sizeBytes: 200 });

    expect(getLibraryTrack(db, member.id, a.id)?.title).toBe("Song A");
    expect(listLibraryTracks(db, member.id).map((t) => t.title)).toEqual(["Song B", "Song A", "Other"]);
    expect(listLibraryAlbums(db, member.id)).toMatchObject([
      { name: "Album", artist: "Artist", songCount: 2 },
      { name: "Other Album", artist: "Artist", songCount: 1 },
    ]);
    expect(memberLibraryBytes(db, member.id)).toBe(400);
    expect(deleteLibraryTrack(db, member.id, a.id)).toBe(true);
    expect(getLibraryTrack(db, member.id, a.id)).toBeNull();
    expect(deleteLibraryTrack(db, member.id, a.id)).toBe(false);
    expect(memberLibraryBytes(db, member.id)).toBe(300);
    expect(getLibraryTrack(db, "other", b.id)).toBeNull();
  });

  it("rejects invalid size or object metadata", () => {
    const { db, member } = setup();
    const base = { memberId: member.id, title: "T", artist: "A", album: "B", ext: ".mp3", mimeType: "audio/mpeg", sizeBytes: 1, sha256: "x", objectKey: "k" };
    expect(() => createLibraryTrack(db, { ...base, sizeBytes: 0 })).toThrow("invalid track size");
    expect(() => createLibraryTrack(db, { ...base, objectKey: "" })).toThrow("invalid object key");
    expect(() => createLibraryTrack(db, { ...base, sha256: "" })).toThrow("invalid sha256");
  });

  it("removes catalog rows when an account is deleted", () => {
    const { db, member } = setup();
    createLibraryTrack(db, { memberId: member.id, title: "T", artist: "A", album: "B", ext: ".mp3", mimeType: "audio/mpeg", sizeBytes: 1, sha256: "x", objectKey: "k" });
    deleteMemberAccount(db, member.id);
    expect(memberLibraryBytes(db, member.id)).toBe(0);
  });
});
