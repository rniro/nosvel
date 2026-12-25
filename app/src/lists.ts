import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type Track = {
  id: string;
  title: string;
  artist: string;
  url: string | null;
  note: string | null;
  addedBy: string;
};

type TrackRow = {
  id: string;
  title: string;
  artist: string;
  url: string | null;
  note: string | null;
  added_by: string;
};

const SELECT = "SELECT id, title, artist, url, note, added_by FROM shared_tracks";

function toTrack(row: TrackRow): Track {
  return { id: row.id, title: row.title, artist: row.artist, url: row.url, note: row.note, addedBy: row.added_by };
}

function requireActiveMember(db: DatabaseSync, memberId: string): void {
  const row = db.prepare("SELECT status FROM members WHERE id = ?").get(memberId) as { status: string } | undefined;
  if (!row || row.status !== "active") throw new Error("member is not active");
}

export function addTrack(
  db: DatabaseSync,
  memberId: string,
  input: { title: string; artist: string; url?: string; note?: string },
): { track: Track; duplicate: boolean } {
  requireActiveMember(db, memberId);
  const url = input.url ?? null;
  const duplicate = url
    ? db.prepare("SELECT 1 FROM shared_tracks WHERE deleted_at IS NULL AND url = ?").get(url) !== undefined
    : db
        .prepare("SELECT 1 FROM shared_tracks WHERE deleted_at IS NULL AND title = ? AND artist = ? AND url IS NULL")
        .get(input.title, input.artist) !== undefined;
  const id = randomUUID();
  const note = input.note ?? null;
  db.prepare(
    "INSERT INTO shared_tracks (id, title, artist, url, note, added_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(id, input.title, input.artist, url, note, memberId, new Date().toISOString());
  return { track: { id, title: input.title, artist: input.artist, url, note, addedBy: memberId }, duplicate };
}

export function listTracks(db: DatabaseSync, limit = 50): Track[] {
  const rows = db
    .prepare(`${SELECT} WHERE deleted_at IS NULL ORDER BY created_at DESC LIMIT ?`)
    .all(limit) as TrackRow[];
  return rows.map(toTrack);
}

export function searchTracks(db: DatabaseSync, query: string): Track[] {
  const like = `%${query}%`;
  const rows = db
    .prepare(`${SELECT} WHERE deleted_at IS NULL AND (title LIKE ? OR artist LIKE ?) ORDER BY created_at DESC`)
    .all(like, like) as TrackRow[];
  return rows.map(toTrack);
}

export function deleteTrack(db: DatabaseSync, memberId: string, trackId: string, isAdmin: boolean): boolean {
  requireActiveMember(db, memberId);
  const now = new Date().toISOString();
  const res = isAdmin
    ? db.prepare("UPDATE shared_tracks SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(now, trackId)
    : db
        .prepare("UPDATE shared_tracks SET deleted_at = ? WHERE id = ? AND added_by = ? AND deleted_at IS NULL")
        .run(now, trackId, memberId);
  return Number(res.changes) > 0;
}
