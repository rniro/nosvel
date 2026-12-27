import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { areFriends } from "./friends.js";

export type Playlist = { id: string; memberId: string; name: string; comment: string; public: boolean; itemCount: number; createdAt: string; updatedAt: string };
export type PlaylistItem = { id: string; trackId: string; title: string; artist: string; album: string; addedAt: string };

type Row = { id: string; member_id: string; name: string; comment: string; public: number; created_at: string; updated_at: string };

export function listPlaylists(db: DatabaseSync, memberId: string): Playlist[] {
  const rows = db
    .prepare(
      `SELECT p.id, p.member_id, p.name, p.comment, p.public, p.created_at, p.updated_at,
       (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS item_count
       FROM playlists p WHERE p.member_id = ? AND p.deleted_at IS NULL ORDER BY p.created_at DESC, p.rowid DESC`,
    )
    .all(memberId) as (Row & { item_count: number })[];
  return rows.map((r) => ({
    id: r.id, memberId: r.member_id, name: r.name, comment: r.comment ?? "",
    public: Number(r.public) !== 0, itemCount: Number(r.item_count), createdAt: r.created_at, updatedAt: r.updated_at,
  }));
}

export function getPlaylist(db: DatabaseSync, playlistId: string): Playlist | null {
  const r = db
    .prepare(
      `SELECT p.id, p.member_id, p.name, p.comment, p.public, p.created_at, p.updated_at,
       (SELECT COUNT(*) FROM playlist_items i WHERE i.playlist_id = p.id) AS item_count
       FROM playlists p WHERE p.id = ? AND p.deleted_at IS NULL`,
    )
    .get(playlistId) as (Row & { item_count: number }) | undefined;
  return r ? {
    id: r.id, memberId: r.member_id, name: r.name, comment: r.comment ?? "",
    public: Number(r.public) !== 0, itemCount: Number(r.item_count), createdAt: r.created_at, updatedAt: r.updated_at,
  } : null;
}

export function canViewPlaylist(db: DatabaseSync, viewerId: string, playlist: Playlist): boolean {
  return playlist.memberId === viewerId || areFriends(db, viewerId, playlist.memberId);
}

export function createPlaylist(db: DatabaseSync, memberId: string, rawName: string): { ok: true; id: string } | { ok: false; reason: string } {
  const name = rawName.trim();
  if (name.length < 1 || name.length > 60) return { ok: false, reason: "プレイリスト名は1〜60文字にしてください" };
  const count = (db.prepare("SELECT COUNT(*) AS n FROM playlists WHERE member_id = ? AND deleted_at IS NULL").get(memberId) as { n: number }).n;
  if (Number(count) >= 50) return { ok: false, reason: "プレイリストは50個までです" };
  const id = randomUUID();
  const now = new Date().toISOString();
  db.prepare("INSERT INTO playlists (id, member_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(id, memberId, name, now, now);
  return { ok: true, id };
}

export function renamePlaylist(db: DatabaseSync, memberId: string, playlistId: string, rawName: string): boolean {
  const name = rawName.trim();
  if (name.length < 1 || name.length > 60) return false;
  const res = db.prepare("UPDATE playlists SET name = ?, updated_at = ? WHERE id = ? AND member_id = ? AND deleted_at IS NULL").run(name, new Date().toISOString(), playlistId, memberId);
  return Number(res.changes) === 1;
}

export function updatePlaylistDetails(
  db: DatabaseSync,
  memberId: string,
  playlistId: string,
  patch: { name?: string; comment?: string; public?: boolean },
): { ok: true } | { ok: false; reason: string } {
  const current = db.prepare(
    "SELECT name, comment, public FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL",
  ).get(playlistId, memberId) as { name: string; comment: string; public: number } | undefined;
  if (!current) return { ok: false, reason: "プレイリストが見つかりません" };
  let name = current.name;
  if (patch.name !== undefined) {
    name = patch.name.trim();
    if (name.length < 1 || name.length > 60) return { ok: false, reason: "プレイリスト名は1〜60文字にしてください" };
  }
  let comment = current.comment ?? "";
  if (patch.comment !== undefined) {
    comment = patch.comment.trim();
    if (comment.length > 500) return { ok: false, reason: "コメントは500文字以内にしてください" };
  }
  const isPublic = patch.public === undefined ? Number(current.public) !== 0 : patch.public;
  db.prepare("UPDATE playlists SET name = ?, comment = ?, public = ?, updated_at = ? WHERE id = ? AND member_id = ? AND deleted_at IS NULL")
    .run(name, comment, isPublic ? 1 : 0, new Date().toISOString(), playlistId, memberId);
  return { ok: true };
}

export function deletePlaylist(db: DatabaseSync, memberId: string, playlistId: string): boolean {
  const res = db.prepare("UPDATE playlists SET deleted_at = ? WHERE id = ? AND member_id = ? AND deleted_at IS NULL").run(new Date().toISOString(), playlistId, memberId);
  return Number(res.changes) === 1;
}

export function listPlaylistItems(db: DatabaseSync, playlistId: string): PlaylistItem[] {
  const rows = db
    .prepare(
      `SELECT i.id, i.track_id,
         COALESCE(lt.title, at.title, '') AS title,
         COALESCE(lt.artist, at.artist, '') AS artist,
         COALESCE(lt.album, at.album, '') AS album,
         i.added_at
       FROM playlist_items i
       JOIN playlists p ON p.id = i.playlist_id AND p.deleted_at IS NULL
       LEFT JOIN library_tracks lt ON lt.id = i.track_id AND lt.member_id = p.member_id AND lt.deleted_at IS NULL
       LEFT JOIN added_tracks at ON at.id = i.track_id AND at.member_id = p.member_id
       WHERE i.playlist_id = ? AND (lt.id IS NOT NULL OR at.id IS NOT NULL)
       ORDER BY i.position ASC, i.added_at ASC, i.rowid ASC`,
    )
    .all(playlistId) as { id: string; track_id: string; title: string; artist: string; album: string; added_at: string }[];
  return rows.map((r) => ({ id: r.id, trackId: r.track_id, title: r.title, artist: r.artist, album: r.album, addedAt: r.added_at }));
}

export function addPlaylistItem(db: DatabaseSync, memberId: string, playlistId: string, trackId: string): boolean {
  const pl = db.prepare("SELECT id FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(playlistId, memberId);
  if (!pl) return false;
  const libraryTrack = db.prepare("SELECT id FROM library_tracks WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(trackId, memberId);
  const legacyTrack = libraryTrack ? null : db.prepare("SELECT id FROM added_tracks WHERE id = ? AND member_id = ?").get(trackId, memberId);
  if (!libraryTrack && !legacyTrack) return false;
  const next = (db.prepare("SELECT COALESCE(MAX(position), -1) + 1 AS n FROM playlist_items WHERE playlist_id = ?").get(playlistId) as { n: number }).n;
  const res = db.prepare("INSERT OR IGNORE INTO playlist_items (id, playlist_id, track_id, position, added_at) VALUES (?, ?, ?, ?, ?)").run(randomUUID(), playlistId, trackId, Number(next), new Date().toISOString());
  if (Number(res.changes) > 0) db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), playlistId);
  return Number(res.changes) > 0;
}

export function movePlaylistItem(
  db: DatabaseSync,
  memberId: string,
  playlistId: string,
  itemId: string,
  direction: "up" | "down",
): boolean {
  const pl = db.prepare("SELECT id FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(playlistId, memberId);
  if (!pl) return false;
  const rows = db.prepare(
    "SELECT id FROM playlist_items WHERE playlist_id = ? ORDER BY position ASC, added_at ASC, rowid ASC",
  ).all(playlistId) as { id: string }[];
  const index = rows.findIndex((row) => row.id === itemId);
  if (index < 0) return false;
  const target = direction === "up" ? index - 1 : index + 1;
  if (target < 0 || target >= rows.length) return false;
  [rows[index], rows[target]] = [rows[target], rows[index]];
  const stmt = db.prepare("UPDATE playlist_items SET position = ? WHERE id = ?");
  rows.forEach((row, i) => stmt.run(i, row.id));
  db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), playlistId);
  return true;
}

export function removePlaylistItem(db: DatabaseSync, memberId: string, playlistId: string, itemId: string): boolean {
  const pl = db.prepare("SELECT id FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(playlistId, memberId);
  if (!pl) return false;
  const res = db.prepare("DELETE FROM playlist_items WHERE id = ? AND playlist_id = ?").run(itemId, playlistId);
  if (Number(res.changes) > 0) db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), playlistId);
  return Number(res.changes) > 0;
}

export type PlaylistCover = { mime: string; data: Uint8Array };

export function setPlaylistCover(db: DatabaseSync, memberId: string, playlistId: string, mime: string, data: Uint8Array): boolean {
  const owned = db.prepare("SELECT id FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(playlistId, memberId);
  if (!owned) return false;
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO playlist_covers (playlist_id, mime, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(playlist_id) DO UPDATE SET mime = excluded.mime, data = excluded.data, updated_at = excluded.updated_at",
  ).run(playlistId, mime, data, now);
  db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(now, playlistId);
  return true;
}

export function getPlaylistCover(db: DatabaseSync, memberId: string, playlistId: string): PlaylistCover | null {
  const row = db.prepare(
    "SELECT c.mime, c.data FROM playlist_covers c JOIN playlists p ON p.id = c.playlist_id WHERE c.playlist_id = ? AND p.member_id = ? AND p.deleted_at IS NULL",
  ).get(playlistId, memberId) as { mime: string; data: Uint8Array } | undefined;
  return row ? { mime: row.mime, data: row.data } : null;
}

export function playlistHasCover(db: DatabaseSync, playlistId: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM playlist_covers WHERE playlist_id = ?").get(playlistId));
}

export function deletePlaylistCover(db: DatabaseSync, memberId: string, playlistId: string): boolean {
  const owned = db.prepare("SELECT id FROM playlists WHERE id = ? AND member_id = ? AND deleted_at IS NULL").get(playlistId, memberId);
  if (!owned) return false;
  const res = db.prepare("DELETE FROM playlist_covers WHERE playlist_id = ?").run(playlistId);
  db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), playlistId);
  return Number(res.changes) === 1;
}
