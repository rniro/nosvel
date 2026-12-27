import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";

describe("migrate", () => {
  it("creates the tables and is idempotent", () => {
    const db = openDb(":memory:");
    migrate(db);
    migrate(db);
    const names = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).all().map((r: any) => r.name);
    expect(names).toEqual(expect.arrayContaining(["members", "setup_tokens", "shared_tracks"]));
  });

  it("adds newer download job columns to an existing database", () => {
    const db = openDb(":memory:");
    db.exec(`
      CREATE TABLE download_jobs (
        id TEXT PRIMARY KEY, member_id TEXT NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, finished_at TEXT
      );
      CREATE TABLE download_items (
        id TEXT PRIMARY KEY, job_id TEXT NOT NULL, position INTEGER NOT NULL,
        url TEXT NOT NULL, uploader TEXT, candidate_title TEXT NOT NULL,
        status TEXT NOT NULL, error TEXT, title TEXT, artist TEXT, album TEXT,
        has_art INTEGER NOT NULL DEFAULT 0, has_lyrics INTEGER NOT NULL DEFAULT 0, added_at TEXT
      );
    `);
    migrate(db);
    const jobCols = (db.prepare("PRAGMA table_info(download_jobs)").all() as { name: string }[]).map((c) => c.name);
    const itemCols = (db.prepare("PRAGMA table_info(download_items)").all() as { name: string }[]).map((c) => c.name);
    expect(jobCols).toEqual(expect.arrayContaining(["notification_text", "notified_at"]));
    expect(itemCols).toEqual(expect.arrayContaining(["failed_at", "dismissed_at"]));
  });

  it("rejects a track for an unknown member", () => {
    const db = openDb(":memory:");
    migrate(db);
    expect(() => db.prepare(
      "INSERT INTO shared_tracks (id,title,artist,added_by,created_at) VALUES ('t','T','A','nobody','2026-01-01')"
    ).run()).toThrow();
  });

  it("migrates playlist_items to allow library tracks without added_tracks mirrors", () => {
    const db = openDb(":memory:");
    migrate(db);
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec(`
      DROP TABLE playlist_items;
      CREATE TABLE playlist_items (
        id TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL REFERENCES playlists(id),
        track_id TEXT NOT NULL REFERENCES added_tracks(id),
        added_at TEXT NOT NULL,
        UNIQUE(playlist_id, track_id)
      );
      CREATE INDEX idx_playlist_items_playlist ON playlist_items(playlist_id, added_at);
    `);
    db.exec("PRAGMA foreign_keys = ON");
    const before = db.prepare("PRAGMA foreign_key_list(playlist_items)").all() as { table: string }[];
    expect(before.some((fk) => fk.table === "added_tracks")).toBe(true);
    migrate(db);
    migrate(db);
    const after = db.prepare("PRAGMA foreign_key_list(playlist_items)").all() as { table: string }[];
    expect(after.some((fk) => fk.table === "added_tracks")).toBe(false);
    expect(after.some((fk) => fk.table === "playlists")).toBe(true);
    const member = createMember(db, { navidromeUserId: "nd", username: "m1" });
    db.prepare("INSERT INTO playlists (id, member_id, name, created_at, updated_at) VALUES ('p1', ?, 'P', '2026-01-01', '2026-01-01')").run(member.id);
    expect(() => db.prepare("INSERT INTO playlist_items (id, playlist_id, track_id, added_at) VALUES ('i1','p1','library-only-track','2026-01-01')").run()).not.toThrow();
  });
});
