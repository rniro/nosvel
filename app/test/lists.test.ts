import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, softDeleteMember } from "../src/members.js";
import { addTrack, listTracks, searchTracks, deleteTrack } from "../src/lists.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const a = createMember(db, { navidromeUserId: "nd-a", username: "a" });
  const b = createMember(db, { navidromeUserId: "nd-b", username: "b" });
  return { db, a, b };
}

describe("lists", () => {
  it("warns about a duplicate but still adds it", () => {
    const { db, a } = setup();
    addTrack(db, a.id, { title: "T", artist: "A", url: "https://x/1" });
    const second = addTrack(db, a.id, { title: "T", artist: "A", url: "https://x/1" });
    expect(second.duplicate).toBe(true);
    expect(listTracks(db)).toHaveLength(2);
  });

  it("lets only the adder or an admin delete", () => {
    const { db, a, b } = setup();
    const { track } = addTrack(db, a.id, { title: "T", artist: "A" });
    expect(deleteTrack(db, b.id, track.id, false)).toBe(false);
    expect(deleteTrack(db, a.id, track.id, false)).toBe(true);
  });

  it("searches by title or artist", () => {
    const { db, a } = setup();
    addTrack(db, a.id, { title: "Blue Train", artist: "Coltrane" });
    addTrack(db, a.id, { title: "So What", artist: "Davis" });
    expect(searchTracks(db, "Coltrane")).toHaveLength(1);
    expect(searchTracks(db, "So What")[0].artist).toBe("Davis");
  });

  it("refuses a deleted member", () => {
    const { db, a } = setup();
    softDeleteMember(db, a.id);
    expect(() => addTrack(db, a.id, { title: "T", artist: "A" })).toThrow();
  });
});
