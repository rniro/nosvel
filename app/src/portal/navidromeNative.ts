import { createHash, randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack, listLibraryTracks, type LibraryTrack } from "../libraryCatalog.js";
import { findByUsername } from "../members.js";
import {
  deletePlaylistCover,
  getPlaylist,
  listPlaylistItems,
  listPlaylists,
  playlistHasCover,
  setPlaylistCover,
} from "../playlists.js";
import { albumId, artistId, groupAlbums, loadState, type UserState } from "./subsonic.js";

export type NavidromeNativeAuth = (token: string) => Promise<string | null>;

export type NavidromeNativeDeps = {
  db: DatabaseSync;
  authenticate: NavidromeNativeAuth;
};

export function createNavidromeNativeAuth(
  navidromeUrl: string,
  fetchImpl: typeof fetch = fetch,
): NavidromeNativeAuth {
  const base = navidromeUrl.replace(/\/+$/, "");
  const cache = new Map<string, { username: string; expiresAt: number }>();
  const ttlMs = 2 * 60 * 1000;

  return async (token) => {
    if (!token) return null;
    const key = createHash("sha256").update(token).digest("hex");
    const cached = cache.get(key);
    if (cached && cached.expiresAt > Date.now()) return cached.username;
    const parts = token.split(".");
    if (parts.length < 2) return null;
    let uid = "";
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { uid?: unknown };
      if (typeof payload.uid === "string") uid = payload.uid;
    } catch {
      return null;
    }
    if (!uid) return null;
    try {
      const res = await fetchImpl(`${base}/api/user/${encodeURIComponent(uid)}`, {
        headers: { "x-nd-authorization": `Bearer ${token}` },
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { id?: unknown; userName?: unknown };
      if (data.id !== uid || typeof data.userName !== "string") return null;
      if (cache.size > 1000) cache.clear();
      cache.set(key, { username: data.userName, expiresAt: Date.now() + ttlMs });
      return data.userName;
    } catch {
      return null;
    }
  };
}

function yearOf(date: string): number | undefined {
  const m = /^(\d{4})/.exec(date);
  return m ? Number(m[1]) : undefined;
}

function nativeAlbumJson(group: { id: string; tracks: LibraryTrack[] }, state: UserState): Record<string, unknown> {
  const first = group.tracks[0];
  const artist = first.albumArtist || first.artist;
  const years = group.tracks.map((t) => yearOf(t.date)).filter((y): y is number => y !== undefined);
  const created = group.tracks.reduce((min, t) => (t.addedAt < min ? t.addedAt : min), first.addedAt);
  const genre = group.tracks.find((t) => t.genre)?.genre;
  const playCount = group.tracks.reduce((sum, t) => sum + (state.plays.get(t.id)?.count ?? 0), 0);
  const playDates = group.tracks.map((t) => state.plays.get(t.id)?.last).filter((v): v is string => Boolean(v)).sort();
  const ratings = group.tracks.map((t) => state.ratings.get(t.id)).filter((v): v is number => Boolean(v));
  const avgRating = ratings.length ? ratings.reduce((a, b) => a + b, 0) / ratings.length : undefined;
  const starred = state.stars.get(group.id);
  const item: Record<string, unknown> = {
    id: group.id,
    libraryId: 1,
    name: first.album,
    albumArtist: artist,
    albumArtistId: artistId(artist),
    songCount: group.tracks.length,
    duration: Math.round(group.tracks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0)),
    size: group.tracks.reduce((sum, t) => sum + t.sizeBytes, 0),
    date: first.date || undefined,
    imageHash: "v1",
    genre: genre || undefined,
    genres: genre ? [{ name: genre }] : [],
    createdAt: created,
    starred: Boolean(starred),
    playCount,
  };
  if (years.length) {
    item.minYear = Math.min(...years);
    item.maxYear = Math.max(...years);
  }
  if (starred) item.starredAt = starred;
  if (playDates.length) item.playDate = playDates[playDates.length - 1];
  if (avgRating !== undefined) item.rating = Math.round(avgRating);
  return item;
}

function nativeSongJson(track: LibraryTrack, state: UserState): Record<string, unknown> {
  const ext = track.ext.startsWith(".") ? track.ext.slice(1) : track.ext;
  const year = yearOf(track.date);
  const starred = state.stars.get(track.id);
  const rating = state.ratings.get(track.id);
  const play = state.plays.get(track.id);
  const item: Record<string, unknown> = {
    id: track.id,
    libraryId: 1,
    title: track.title,
    album: track.album,
    albumId: albumId(track),
    albumArtistId: artistId(track.albumArtist),
    albumArtist: track.albumArtist,
    artistId: artistId(track.artist),
    artist: track.artist,
    path: track.objectKey,
    libraryPath: "/music",
    mediaType: "song",
    hasCoverArt: false,
    trackNumber: track.trackNo ?? undefined,
    discNumber: track.discNo ?? 1,
    size: track.sizeBytes,
    suffix: ext,
    duration: track.durationSec ?? 0,
    imageHash: "v1",
    genre: track.genre || undefined,
    genres: track.genre ? [{ name: track.genre }] : [],
    createdAt: track.addedAt,
    starred: Boolean(starred),
    playCount: play?.count ?? 0,
  };
  if (year !== undefined) item.year = year;
  if (track.bitRate !== null) item.bitRate = track.bitRate;
  if (track.sampleRate !== null) item.sampleRate = track.sampleRate;
  if (track.channels !== null) item.channels = track.channels;
  if (starred) item.starredAt = starred;
  if (play?.last) item.playDate = play.last;
  if (rating) item.rating = rating;
  return item;
}

function pageSlice<T>(items: T[], startRaw: string | undefined, endRaw: string | undefined): T[] {
  const start = Math.max(0, Number(startRaw ?? 0) || 0);
  const end = Number(endRaw ?? 0) || 0;
  if (start === 0 && end === 0) return items;
  if (end <= start) return [];
  return items.slice(start, end);
}

function sortItems<T extends Record<string, unknown>>(items: T[], sort: string, order: string): T[] {
  const dir = order.toUpperCase() === "DESC" ? -1 : 1;
  const compare = (a: T, b: T): number => {
    if (sort === "album") {
      return String(a.album ?? "").localeCompare(String(b.album ?? ""))
        || Number(a.discNumber ?? 0) - Number(b.discNumber ?? 0)
        || Number(a.trackNumber ?? 0) - Number(b.trackNumber ?? 0);
    }
    if (sort === "artist" || sort === "albumArtist") {
      return String(a.artist ?? a.albumArtist ?? "").localeCompare(String(b.artist ?? b.albumArtist ?? ""));
    }
    if (sort === "title") return String(a.title ?? a.name ?? "").localeCompare(String(b.title ?? b.name ?? ""));
    if (sort === "year") return Number(a.year ?? a.maxYear ?? 0) - Number(b.year ?? b.maxYear ?? 0);
    return String(a.name ?? a.title ?? "").localeCompare(String(b.name ?? b.title ?? ""));
  };
  return [...items].sort((a, b) => compare(a, b) * dir);
}

export function registerNavidromeNative(app: Hono, deps: NavidromeNativeDeps): void {
  async function authenticate(c: Context) {
    const header = c.req.header("x-nd-authorization") ?? "";
    const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!token) return null;
    const username = await deps.authenticate(token);
    if (!username) return null;
    const member = findByUsername(deps.db, username);
    return member && member.status === "active" ? member : null;
  }

  app.get("/music/api/album", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);
    let albums = groupAlbums(tracks).map((g) => nativeAlbumJson(g, state));
    albums = sortItems(albums, c.req.query("_sort") ?? "name", c.req.query("_order") ?? "ASC");
    return c.json(pageSlice(albums, c.req.query("_start"), c.req.query("_end")));
  });

  app.get("/music/api/album/:id", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const tracks = listLibraryTracks(deps.db, member.id);
    const group = groupAlbums(tracks).find((g) => g.id === c.req.param("id"));
    if (!group) return c.json({ error: "Not found" }, 404);
    return c.json(nativeAlbumJson(group, loadState(deps.db, member.id)));
  });

  app.get("/music/api/song", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);
    let filters: Record<string, unknown> = {};
    const rawFilters = c.req.query("_filters");
    if (rawFilters) {
      try {
        const parsed = JSON.parse(rawFilters);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) filters = parsed as Record<string, unknown>;
      } catch {}
    }
    const filterValue = (key: string) => {
      const value = filters[key];
      return typeof value === "string" || typeof value === "number" ? String(value) : undefined;
    };
    const albumFilter = c.req.query("album_id") ?? filterValue("album_id");
    const artistFilter = c.req.query("artist_id") ?? filterValue("artist_id");
    let songs = tracks.map((t) => nativeSongJson(t, state));
    if (albumFilter) songs = songs.filter((s) => s.albumId === albumFilter);
    if (artistFilter) songs = songs.filter((s) => s.artistId === artistFilter || s.albumArtistId === artistFilter);
    songs = sortItems(songs, c.req.query("_sort") ?? "album", c.req.query("_order") ?? "ASC");
    return c.json(pageSlice(songs, c.req.query("_start"), c.req.query("_end")));
  });

  app.get("/music/api/song/:id", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const track = getLibraryTrack(deps.db, member.id, c.req.param("id"));
    if (!track) return c.json({ error: "Not found" }, 404);
    return c.json(nativeSongJson(track, loadState(deps.db, member.id)));
  });

  app.get("/music/api/artist", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);
    const names = new Set<string>();
    for (const t of tracks) { names.add(t.artist); names.add(t.albumArtist); }
    const artists = [...names].map((name) => {
      const own = tracks.filter((t) => t.artist === name || t.albumArtist === name);
      const albums = new Set(own.map(albumId));
      const cover = state.stars.get(artistId(name));
      const item: Record<string, unknown> = {
        id: artistId(name), name, albumCount: albums.size, songCount: own.length,
        imageHash: "v1", createdAt: own.map((t) => t.addedAt).sort()[0],
      };
      // coverArtId computed by Navidrome mapper from id when imageHash/updatedAt are absent
      if (cover) { item.starred = true; item.starredAt = cover; }
      return item;
    }).sort((a, b) => String(a.name).localeCompare(String(b.name)));
    return c.json(artists);
  });

  app.get("/music/api/genre", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const tracks = listLibraryTracks(deps.db, member.id);
    const names = [...new Set(tracks.map((t) => t.genre).filter(Boolean))];
    return c.json(names.map((name) => ({ id: createHash("sha256").update(name).digest("hex").slice(0, 16), name })));
  });

  app.get("/music/api/playlist", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const lists = listPlaylists(deps.db, member.id).map((pl) => nativePlaylistJson(deps.db, pl, member));
    return c.json(lists);
  });

  app.get("/music/api/playlist/:id", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const pl = getPlaylist(deps.db, c.req.param("id") ?? "");
    if (!pl || pl.memberId !== member.id) return c.json({ error: "Not found" }, 404);
    return c.json(nativePlaylistJson(deps.db, pl, member));
  });

  app.get("/music/api/playlist/:id/tracks", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const pl = getPlaylist(deps.db, c.req.param("id") ?? "");
    if (!pl || pl.memberId !== member.id) return c.json({ error: "Not found" }, 404);
    const state = loadState(deps.db, member.id);
    const tracks = listPlaylistItems(deps.db, pl.id)
      .map((item) => getLibraryTrack(deps.db, member.id, item.trackId))
      .filter((t): t is LibraryTrack => Boolean(t))
      .map((t) => nativeSongJson(t, state));
    return c.json(tracks);
  });

  app.post("/music/api/playlist/:id/image", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const pl = getPlaylist(deps.db, c.req.param("id") ?? "");
    if (!pl || pl.memberId !== member.id) return c.json({ error: "Not found" }, 404);
    let file: unknown;
    try {
      const form = await c.req.parseBody();
      file = form.image;
    } catch {
      return c.json({ error: "Invalid multipart upload" }, 400);
    }
    if (!(file instanceof File) || file.size <= 0 || file.size > 5 * 1024 * 1024) {
      return c.json({ error: "Image must be 1B to 5MB" }, 400);
    }
    const data = new Uint8Array(await file.arrayBuffer());
    const isPng = data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
    const isJpg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    const isWebp = data.length > 12
      && String.fromCharCode(...data.slice(0, 4)) === "RIFF"
      && String.fromCharCode(...data.slice(8, 12)) === "WEBP";
    const mime = isPng ? "image/png" : isJpg ? "image/jpeg" : isWebp ? "image/webp" : "";
    if (!mime) return c.json({ error: "PNG/JPEG/WebP image required" }, 400);
    if (!setPlaylistCover(deps.db, member.id, pl.id, mime, data)) {
      return c.json({ error: "Not found" }, 404);
    }
    return c.body(null, 204);
  });

  app.delete("/music/api/playlist/:id/image", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    const pl = getPlaylist(deps.db, c.req.param("id") ?? "");
    if (!pl || pl.memberId !== member.id) return c.json({ error: "Not found" }, 404);
    deletePlaylistCover(deps.db, member.id, pl.id);
    return c.body(null, 204);
  });

  app.post("/music/api/share", async (c) => {
    const member = await authenticate(c);
    if (!member) return c.json({ error: "Unauthorized" }, 401);
    let body: Record<string, unknown>;
    try {
      const parsed = await c.req.json();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return c.json({ error: "Invalid JSON" }, 400);
      body = parsed as Record<string, unknown>;
    } catch {
      return c.json({ error: "Invalid JSON" }, 400);
    }
    const rawIds = Array.isArray(body.resourceIds)
      ? body.resourceIds.map(String).join(",")
      : String(body.resourceIds ?? "");
    const resourceIds = [...new Set(rawIds.split(",").map((v) => v.trim()).filter(Boolean))];
    if (!resourceIds.length) return c.json({ error: "resourceIds is required" }, 400);
    const tracks = listLibraryTracks(deps.db, member.id);
    const albumGroups = groupAlbums(tracks);
    const validIds: string[] = [];
    for (const id of resourceIds) {
      if (getLibraryTrack(deps.db, member.id, id)) {
        validIds.push(id);
        continue;
      }
      const group = albumGroups.find((g) => g.id === id);
      if (group) validIds.push(...group.tracks.map((t) => t.id));
    }
    const uniqueIds = [...new Set(validIds)];
    if (!uniqueIds.length) return c.json({ error: "Requested data was not found" }, 404);
    let expiresAt: string | null = null;
    if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
      const parsed = typeof body.expiresAt === "number" ? new Date(body.expiresAt) : new Date(String(body.expiresAt));
      if (!Number.isNaN(parsed.getTime())) expiresAt = parsed.toISOString();
    }
    const description = typeof body.description === "string" ? body.description.trim().slice(0, 500) : "";
    const id = randomUUID();
    const now = new Date().toISOString();
    deps.db.prepare(
      "INSERT INTO subsonic_shares (id, member_id, description, item_ids, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, member.id, description, JSON.stringify(uniqueIds), expiresAt, now, now);
    return c.json({ id });
  });
}

function nativePlaylistJson(
  db: DatabaseSync,
  pl: { id: string; name: string; createdAt: string; updatedAt: string },
  member: { id: string; username: string },
): Record<string, unknown> {
  const tracks = listPlaylistItems(db, pl.id)
    .map((item) => getLibraryTrack(db, member.id, item.trackId))
    .filter((t): t is LibraryTrack => Boolean(t));
  const hasCover = playlistHasCover(db, pl.id);
  return {
    id: pl.id,
    name: pl.name,
    comment: "",
    duration: Math.round(tracks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0)),
    size: tracks.reduce((sum, t) => sum + t.sizeBytes, 0),
    songCount: tracks.length,
    ownerName: member.username,
    ownerId: member.id,
    public: true,
    path: "",
    sync: false,
    uploadedImage: hasCover ? "uploaded" : "",
    createdAt: pl.createdAt,
    updatedAt: pl.updatedAt,
    imageAbsent: !hasCover,
    rules: null,
    evaluatedAt: null,
  };
}