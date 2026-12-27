import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type LibraryTrack = {
  id: string;
  memberId: string;
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  date: string;
  genre: string;
  trackNo: number | null;
  discNo: number | null;
  durationSec: number | null;
  bitRate: number | null;
  sampleRate: number | null;
  channels: number | null;
  hasArt: boolean;
  hasLyrics: boolean;
  lyrics: string;
  ext: string;
  mimeType: string;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
  addedAt: string;
  updatedAt: string;
  deletedAt: string | null;
};

export type LibraryTrackInput = {
  id?: string;
  memberId: string;
  title: string;
  artist: string;
  album: string;
  albumArtist?: string | null;
  date?: string | null;
  genre?: string | null;
  trackNo?: number | null;
  discNo?: number | null;
  durationSec?: number | null;
  bitRate?: number | null;
  sampleRate?: number | null;
  channels?: number | null;
  hasArt?: boolean;
  hasLyrics?: boolean;
  lyrics?: string;
  ext: string;
  mimeType: string;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
  addedAt?: string;
  updatedAt?: string;
};

type TrackRow = {
  id: string;
  member_id: string;
  title: string;
  artist: string;
  album: string;
  album_artist: string | null;
  date: string | null;
  genre: string | null;
  track_no: number | null;
  disc_no: number | null;
  duration_sec: number | null;
  bit_rate: number | null;
  sample_rate: number | null;
  channels: number | null;
  has_art: number;
  has_lyrics: number;
  lyrics: string | null;
  ext: string;
  mime_type: string;
  object_key: string;
  size_bytes: number;
  sha256: string;
  added_at: string;
  updated_at: string;
  deleted_at: string | null;
};

function toTrack(row: TrackRow): LibraryTrack {
  return {
    id: row.id,
    memberId: row.member_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    albumArtist: row.album_artist ?? row.artist,
    date: row.date ?? "",
    genre: row.genre?.trim() || "Other",
    trackNo: row.track_no === null ? null : Number(row.track_no),
    discNo: row.disc_no === null || row.disc_no === undefined ? null : Number(row.disc_no),
    durationSec: row.duration_sec === null ? null : Number(row.duration_sec),
    bitRate: row.bit_rate === null || row.bit_rate === undefined ? null : Number(row.bit_rate),
    sampleRate: row.sample_rate === null || row.sample_rate === undefined ? null : Number(row.sample_rate),
    channels: row.channels === null || row.channels === undefined ? null : Number(row.channels),
    hasArt: Number(row.has_art) === 1,
    hasLyrics: Number(row.has_lyrics) === 1,
    lyrics: row.lyrics ?? "",
    ext: row.ext,
    mimeType: row.mime_type,
    objectKey: row.object_key,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    addedAt: row.added_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

const COLUMNS = "id, member_id, title, artist, album, album_artist, date, genre, track_no, disc_no, duration_sec, bit_rate, sample_rate, channels, has_art, has_lyrics, lyrics, ext, mime_type, object_key, size_bytes, sha256, added_at, updated_at, deleted_at";

export function createLibraryTrack(db: DatabaseSync, input: LibraryTrackInput): LibraryTrack {
  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) throw new Error("invalid track size");
  if (!input.objectKey) throw new Error("invalid object key");
  if (!input.sha256) throw new Error("invalid sha256");
  const now = (input.updatedAt ?? input.addedAt ?? new Date().toISOString());
  const id = input.id ?? randomUUID();
  const albumArtist = input.albumArtist?.trim() || input.artist;
  db.prepare(
    `INSERT INTO library_tracks (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.memberId,
    input.title,
    input.artist,
    input.album,
    albumArtist,
    input.date ?? "",
    input.genre?.trim() || "Other",
    input.trackNo ?? null,
    input.discNo ?? null,
    input.durationSec ?? null,
    input.bitRate ?? null,
    input.sampleRate ?? null,
    input.channels ?? null,
    input.hasArt ? 1 : 0,
    input.hasLyrics ? 1 : 0,
    input.lyrics ?? "",
    input.ext,
    input.mimeType,
    input.objectKey,
    Math.round(input.sizeBytes),
    input.sha256,
    input.addedAt ?? now,
    now,
    null,
  );
  return getLibraryTrack(db, input.memberId, id)!;
}

export function getLibraryTrack(db: DatabaseSync, memberId: string, id: string): LibraryTrack | null {
  const row = db
    .prepare(`SELECT ${COLUMNS} FROM library_tracks WHERE id = ? AND member_id = ? AND deleted_at IS NULL`)
    .get(id, memberId) as TrackRow | undefined;
  return row ? toTrack(row) : null;
}

export function listLibraryTracks(db: DatabaseSync, memberId: string): LibraryTrack[] {
  const rows = db
    .prepare(`SELECT ${COLUMNS} FROM library_tracks WHERE member_id = ? AND deleted_at IS NULL ORDER BY artist COLLATE NOCASE, album COLLATE NOCASE, COALESCE(track_no, 999999), title COLLATE NOCASE`)
    .all(memberId) as TrackRow[];
  return rows.map(toTrack);
}

export function listLibraryAlbums(
  db: DatabaseSync,
  memberId: string,
): { id: string; name: string; artist: string; songCount: number }[] {
  const rows = db.prepare(
    `SELECT album, COALESCE(album_artist, artist) AS artist, COUNT(*) AS n
       FROM library_tracks
      WHERE member_id = ? AND deleted_at IS NULL
      GROUP BY album, COALESCE(album_artist, artist)
      ORDER BY COALESCE(album_artist, artist) COLLATE NOCASE, album COLLATE NOCASE`,
  ).all(memberId) as { album: string; artist: string; n: number }[];
  return rows.map((r) => ({
    id: `${r.artist}\u0000${r.album}`,
    name: r.album,
    artist: r.artist,
    songCount: Number(r.n),
  }));
}

export function countLibraryTracks(db: DatabaseSync, memberId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM library_tracks WHERE member_id = ? AND deleted_at IS NULL").get(memberId) as { n: number };
  return Number(row.n);
}

export function memberLibraryBytes(db: DatabaseSync, memberId: string): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM library_tracks WHERE member_id = ? AND deleted_at IS NULL")
    .get(memberId) as { n: number };
  return Number(row.n);
}

export function deleteLibraryTrack(db: DatabaseSync, memberId: string, id: string, now: Date = new Date()): boolean {
  const at = now.toISOString();
  const res = db
    .prepare("UPDATE library_tracks SET deleted_at = ?, updated_at = ? WHERE id = ? AND member_id = ? AND deleted_at IS NULL")
    .run(at, at, id, memberId);
  if (Number(res.changes) === 1) {
    db.prepare("DELETE FROM playlist_items WHERE track_id = ? AND playlist_id IN (SELECT id FROM playlists WHERE member_id = ?)").run(id, memberId);
  }
  return Number(res.changes) === 1;
}

export type LibraryTrackMetadataPatch = {
  title: string;
  artist: string;
  album: string;
  albumArtist?: string | null;
  date?: string | null;
  genre?: string | null;
  trackNo?: number | null;
};

export function updateLibraryTrackMetadata(
  db: DatabaseSync,
  memberId: string,
  id: string,
  patch: LibraryTrackMetadataPatch,
): boolean {
  const title = patch.title.trim();
  const artist = patch.artist.trim();
  if (!title || title.length > 200 || !artist || artist.length > 200) return false;
  const album = patch.album.trim().slice(0, 200) || "YouTube Singles";
  const albumArtist = (patch.albumArtist ?? "").trim().slice(0, 200) || artist;
  const date = (patch.date ?? "").trim().slice(0, 32);
  const genre = (patch.genre ?? "").trim().slice(0, 50) || "Other";
  const trackNo = patch.trackNo === null || patch.trackNo === undefined
    ? null
    : Number.isInteger(patch.trackNo) && patch.trackNo > 0 && patch.trackNo <= 999
      ? patch.trackNo
      : null;
  const now = new Date().toISOString();
  const res = db
    .prepare(`UPDATE library_tracks
                 SET title = ?, artist = ?, album = ?, album_artist = ?, date = ?, genre = ?, track_no = ?, updated_at = ?
               WHERE id = ? AND member_id = ? AND deleted_at IS NULL`)
    .run(title, artist, album, albumArtist, date, genre, trackNo, now, id, memberId);
  return Number(res.changes) === 1;
}

export function updateLibraryTrackGenre(
  db: DatabaseSync,
  memberId: string,
  id: string,
  genre: string,
): boolean {
  const value = genre.trim().slice(0, 50) || "Other";
  const now = new Date().toISOString();
  const res = db
    .prepare("UPDATE library_tracks SET genre = ?, updated_at = ? WHERE id = ? AND member_id = ? AND deleted_at IS NULL")
    .run(value, now, id, memberId);
  return Number(res.changes) === 1;
}
