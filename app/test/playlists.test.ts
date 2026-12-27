import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createDownloadJob, markItemDone, markJobFinished } from "../src/downloadJobs.js";
import { acceptFriend, requestFriend } from "../src/friends.js";
import { addPlaylistItem, canViewPlaylist, createPlaylist, deletePlaylist, getPlaylist, listPlaylistItems, listPlaylists, removePlaylistItem, renamePlaylist } from "../src/playlists.js";
import { createLibraryTrack, deleteLibraryTrack } from "../src/libraryCatalog.js";

describe("playlists", () => {
  it("manages named playlists visible only to owner and accepted friends", () => {
    const db = openDb(":memory:"); migrate(db);
    const a = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
    const b = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
    const c = createMember(db, { navidromeUserId: "nd-c", username: "carol" });
    const job = createDownloadJob(db, a.id, [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Song" }]);
    const item = (db.prepare("SELECT id FROM download_items WHERE job_id = ?").get(job) as { id: string }).id;
    markItemDone(db, item, { path: "/music/a.m4a", title: "Song", artist: "Artist", album: "Album", hasArt: false, hasLyrics: false });
    markJobFinished(db, job, "done");
    const track = (db.prepare("SELECT id FROM added_tracks WHERE member_id = ?").get(a.id) as { id: string }).id;
    const created = createPlaylist(db, a.id, "Favorites");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const pl = getPlaylist(db, created.id)!;
    expect(pl.name).toBe("Favorites");
    expect(canViewPlaylist(db, a.id, pl)).toBe(true);
    expect(canViewPlaylist(db, b.id, pl)).toBe(false);
    expect(canViewPlaylist(db, c.id, pl)).toBe(false);
    requestFriend(db, a.id, "bob");
    acceptFriend(db, b.id, a.id);
    expect(canViewPlaylist(db, b.id, pl)).toBe(true);
    expect(addPlaylistItem(db, a.id, pl.id, track)).toBe(true);
    expect(addPlaylistItem(db, b.id, pl.id, track)).toBe(false);
    expect(listPlaylistItems(db, pl.id).map((i) => i.title)).toEqual(["Song"]);
    expect(listPlaylists(db, a.id)[0].itemCount).toBe(1);
    expect(renamePlaylist(db, a.id, pl.id, "Best")).toBe(true);
    expect(renamePlaylist(db, b.id, pl.id, "Hack")).toBe(false);
    expect(removePlaylistItem(db, a.id, pl.id, listPlaylistItems(db, pl.id)[0].id)).toBe(true);
    expect(deletePlaylist(db, a.id, pl.id)).toBe(true);
    expect(listPlaylists(db, a.id)).toEqual([]);
  });

  it("stores current library tracks without added_tracks mirrors and removes them on track delete", () => {
    const db = openDb(":memory:"); migrate(db);
    const a = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
    const b = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
    const track = createLibraryTrack(db, {
      memberId: a.id, title: "Library Song", artist: "Artist", album: "Album", albumArtist: "Artist",
      genre: "J-Pop", trackNo: 1, hasArt: true, hasLyrics: true, lyrics: "[00:00.00]Lyrics",
      ext: ".m4a", mimeType: "audio/mp4", objectKey: "member/a/tracks/1.m4a", sizeBytes: 100, sha256: "a".repeat(64),
    });
    const created = createPlaylist(db, a.id, "Library Mix");
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(addPlaylistItem(db, a.id, created.id, track.id)).toBe(true);
    expect(addPlaylistItem(db, b.id, created.id, track.id)).toBe(false);
    expect(addPlaylistItem(db, a.id, created.id, track.id)).toBe(false);
    expect(listPlaylistItems(db, created.id)).toMatchObject([{ trackId: track.id, title: "Library Song", artist: "Artist", album: "Album" }]);
    expect(listPlaylists(db, a.id)[0].itemCount).toBe(1);
    expect(deleteLibraryTrack(db, a.id, track.id)).toBe(true);
    expect(listPlaylistItems(db, created.id)).toEqual([]);
    expect(listPlaylists(db, a.id)[0].itemCount).toBe(0);
  });
});
