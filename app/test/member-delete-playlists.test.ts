import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, deleteMemberAccount } from "../src/members.js";
import { createPlaylist, addPlaylistItem, listPlaylists } from "../src/playlists.js";

describe("member account playlist cleanup", () => {
  it("deletes playlist items before added tracks", () => {
    const db = openDb(":memory:");
    migrate(db);
    const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
    const pl = createPlaylist(db, member.id, "Mix");
    if (!pl.ok) throw new Error("playlist create failed");
    db.prepare("INSERT INTO added_tracks (id, member_id, job_id, url, title, artist, album, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run("t1", member.id, "library", "k", "T", "A", "B", "2026-01-01T00:00:00.000Z");
    expect(addPlaylistItem(db, member.id, pl.id, "t1")).toBe(true);
    deleteMemberAccount(db, member.id);
    expect(listPlaylists(db, member.id)).toEqual([]);
    expect((db.prepare("SELECT COUNT(*) AS n FROM added_tracks WHERE member_id = ?").get(member.id) as { n: number }).n).toBe(0);
  });
});
