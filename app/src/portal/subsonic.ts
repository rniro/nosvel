import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack, listLibraryTracks, type LibraryTrack } from "../libraryCatalog.js";
import { findByUsername } from "../members.js";
import {
  addPlaylistItem,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  listPlaylistItems,
  listPlaylists,
  renamePlaylist,
} from "../playlists.js";
import type { CoverArtProvider } from "../coverArt.js";

export type SubsonicAuthInput = {
  username: string;
  token?: string;
  salt?: string;
  password?: string;
  apiKey?: string;
};

export type SubsonicAuthVerifier = (input: SubsonicAuthInput) => Promise<boolean>;

export type SubsonicLibrary = {
  stream(memberId: string, songId: string, range?: string): Promise<Response | null>;
};

export type SubsonicDeps = {
  db: DatabaseSync;
  library?: SubsonicLibrary;
  coverArt?: CoverArtProvider;
  verifyCredentials: SubsonicAuthVerifier;
};

const API_VERSION = "1.16.1";
const SERVER_TYPE = "nosvel";
const SERVER_VERSION = "nosvel-1.0";

export type UserState = {
  stars: Map<string, string>;
  ratings: Map<string, number>;
  plays: Map<string, { count: number; last: string }>;
};

function emptyState(): UserState {
  return { stars: new Map(), ratings: new Map(), plays: new Map() };
}

export function loadState(db: DatabaseSync, memberId: string): UserState {
  const state = emptyState();
  const stars = db.prepare("SELECT item_id, starred_at FROM subsonic_stars WHERE member_id = ?").all(memberId) as { item_id: string; starred_at: string }[];
  for (const row of stars) state.stars.set(row.item_id, row.starred_at);
  const ratings = db.prepare("SELECT item_id, rating FROM subsonic_ratings WHERE member_id = ?").all(memberId) as { item_id: string; rating: number }[];
  for (const row of ratings) if (Number(row.rating) > 0) state.ratings.set(row.item_id, Number(row.rating));
  const plays = db.prepare(
    "SELECT track_id, COUNT(*) AS count, MAX(played_at) AS last FROM subsonic_play_history WHERE member_id = ? GROUP BY track_id",
  ).all(memberId) as { track_id: string; count: number; last: string }[];
  for (const row of plays) state.plays.set(row.track_id, { count: Number(row.count), last: row.last });
  return state;
}

export function createNavidromeSubsonicAuth(
  navidromeUrl: string,
  fetchImpl: typeof fetch = fetch,
): SubsonicAuthVerifier {
  const base = navidromeUrl.replace(/\/+$/, "");
  const cache = new Map<string, number>();
  const ttlMs = 2 * 60 * 1000;

  return async (input) => {
    if (!input.username || input.apiKey) return false;
    if (!(input.token && input.salt) && input.password === undefined) return false;
    const key = createHash("sha256")
      .update([input.username, input.token ?? "", input.salt ?? "", input.password ?? ""].join("\u0000"))
      .digest("hex");
    const cachedUntil = cache.get(key);
    if (cachedUntil && cachedUntil > Date.now()) return true;

    const q = new URLSearchParams({
      u: input.username,
      v: API_VERSION,
      c: "nosvel-subsonic",
      f: "json",
    });
    if (input.token && input.salt) {
      q.set("t", input.token);
      q.set("s", input.salt);
    } else {
      q.set("p", input.password ?? "");
    }
    try {
      const res = await fetchImpl(`${base}/rest/ping.view?${q.toString()}`, {
        signal: AbortSignal.timeout(5000),
      });
      if (!res.ok) return false;
      const data = (await res.json()) as { "subsonic-response"?: { status?: string } };
      if (data["subsonic-response"]?.status !== "ok") return false;
      if (cache.size > 1000) cache.clear();
      cache.set(key, Date.now() + ttlMs);
      return true;
    } catch {
      return false;
    }
  };
}

function hashId(prefix: string, value: string): string {
  return `${prefix}_${createHash("sha256").update(value).digest("hex").slice(0, 20)}`;
}

export function artistId(name: string): string {
  return hashId("art", name);
}

export function albumId(track: LibraryTrack): string {
  return hashId("alb", `${track.albumArtist}\u0000${track.album}`);
}

function yearOf(date: string): number | undefined {
  const match = /^(\d{4})/.exec(date);
  return match ? Number(match[1]) : undefined;
}

function songJson(track: LibraryTrack, state: UserState = emptyState()): Record<string, unknown> {
  const ext = track.ext.startsWith(".") ? track.ext.slice(1) : track.ext;
  const year = yearOf(track.date);
  const song: Record<string, unknown> = {
    id: track.id,
    title: track.title,
    artist: track.artist,
    artistId: artistId(track.artist),
    artists: [{ id: artistId(track.artist), name: track.artist }],
    albumArtists: [{ id: artistId(track.albumArtist), name: track.albumArtist }],
    displayArtist: track.artist,
    displayAlbumArtist: track.albumArtist,
    album: track.album,
    albumId: albumId(track),
    parent: "lib",
    discNumber: 1,
    duration: Math.round(track.durationSec ?? 0),
    playCount: state.plays.get(track.id)?.count ?? 0,
    size: track.sizeBytes,
    suffix: ext,
    contentType: track.mimeType,
    path: track.objectKey,
    created: track.addedAt,
    coverArt: albumId(track),
  };
  if (track.trackNo !== null) song.track = track.trackNo;
  if (year !== undefined) song.year = year;
  if (track.genre) {
    song.genre = track.genre;
    song.genres = [track.genre];
  } else {
    song.genres = [];
  }
  const starred = state.stars.get(track.id);
  if (starred) song.starred = starred;
  const rating = state.ratings.get(track.id);
  if (rating) song.userRating = rating;
  return song;
}

function albumJson(tracks: LibraryTrack[], includeSongs: boolean, state: UserState = emptyState()): Record<string, unknown> {
  const first = tracks[0];
  const artist = first.albumArtist || first.artist;
  const id = albumId(first);
  const created = tracks.reduce((min, t) => (t.addedAt < min ? t.addedAt : min), first.addedAt);
  const duration = Math.round(tracks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0));
  const year = tracks.map((t) => yearOf(t.date)).find((y) => y !== undefined);
  const genre = tracks.find((t) => t.genre)?.genre;
  const playCount = tracks.reduce((sum, t) => sum + (state.plays.get(t.id)?.count ?? 0), 0);
  const played = tracks.map((t) => state.plays.get(t.id)?.last).filter((v): v is string => Boolean(v)).sort().pop();
  const ratings = tracks.map((t) => state.ratings.get(t.id)).filter((v): v is number => Boolean(v));
  const avgRating = ratings.length ? Math.round(ratings.reduce((a, b) => a + b, 0) / ratings.length) : undefined;
  const album: Record<string, unknown> = {
    id,
    name: first.album,
    artist,
    artistId: artistId(artist),
    artists: [{ id: artistId(artist), name: artist }],
    displayArtist: artist,
    duration,
    playCount,
    songCount: tracks.length,
    created,
    coverArt: id,
  };
  if (year !== undefined) album.year = year;
  if (genre) {
    album.genre = genre;
    album.genres = [genre];
  } else {
    album.genres = [];
  }
  const starred = state.stars.get(id);
  if (starred) album.starred = starred;
  if (played) album.played = played;
  if (avgRating) album.userRating = avgRating;
  if (includeSongs) album.song = tracks.map((t) => songJson(t, state));
  return album;
}

export function groupAlbums(tracks: LibraryTrack[]): { id: string; tracks: LibraryTrack[] }[] {
  const map = new Map<string, LibraryTrack[]>();
  for (const track of tracks) {
    const id = albumId(track);
    const list = map.get(id);
    if (list) list.push(track);
    else map.set(id, [track]);
  }
  return [...map.entries()].map(([id, list]) => ({
    id,
    tracks: list.sort((a, b) => (a.trackNo ?? 999999) - (b.trackNo ?? 999999) || a.title.localeCompare(b.title)),
  }));
}

function artistJson(name: string, tracks: LibraryTrack[], state: UserState = emptyState()): Record<string, unknown> {
  const albums = new Set<string>();
  let cover: string | undefined;
  for (const track of tracks) {
    if (track.artist === name || track.albumArtist === name) {
      const id = albumId(track);
      albums.add(id);
      if (!cover) cover = id;
    }
  }
  const item: Record<string, unknown> = { id: artistId(name), name, albumCount: albums.size };
  if (cover) item.coverArt = cover;
  const starred = state.stars.get(artistId(name));
  if (starred) item.starred = starred;
  return item;
}

function subsonicOk(data?: Record<string, unknown>): Response {
  const body: Record<string, unknown> = {
    status: "ok",
    version: API_VERSION,
    type: SERVER_TYPE,
    serverVersion: SERVER_VERSION,
    openSubsonic: false,
  };
  if (data) Object.assign(body, data);
  return new Response(JSON.stringify({ "subsonic-response": body }), {
    status: 200,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function subsonicError(code: number, message: string): Response {
  return new Response(
    JSON.stringify({
      "subsonic-response": {
        status: "failed",
        version: API_VERSION,
        type: SERVER_TYPE,
        serverVersion: SERVER_VERSION,
        openSubsonic: false,
        error: { code, message },
      },
    }),
    { status: 200, headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

function queryNumber(value: string | undefined, fallback: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(max, Math.floor(n)));
}

export function registerSubsonic(app: Hono, deps: SubsonicDeps): void {
  app.all("/music/rest/:endpoint", async (c: Context) => {
    const endpoint = (c.req.param("endpoint") ?? "").replace(/\.view$/i, "");
    const raw = new URL(c.req.url).searchParams;
    const q = c.req.query();
    if (!q.u) return subsonicError(10, "Required parameter is missing");
    const verified = await deps.verifyCredentials({
      username: q.u,
      token: q.t,
      salt: q.s,
      password: q.p,
      apiKey: q.apiKey,
    });
    if (!verified) return subsonicError(40, "Wrong username or password");
    const member = findByUsername(deps.db, q.u);
    if (!member || member.status !== "active") return subsonicError(40, "Wrong username or password");

    if (endpoint === "ping") return subsonicOk();
    if (endpoint === "getOpenSubsonicExtensions") return subsonicOk({ openSubsonicExtensions: [] });
    if (endpoint === "getLicense") return subsonicOk({ license: { valid: true } });

    if (endpoint === "stream" || endpoint === "download") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      if (!deps.library) return subsonicError(70, "Requested data was not found");
      const res = await deps.library.stream(member.id, id, c.req.header("range"));
      if (!res) return subsonicError(70, "Requested data was not found");
      return res;
    }

    if (endpoint === "getMusicFolders") {
      return subsonicOk({ musicFolders: { musicFolder: [{ id: 1, name: "Nosvel" }] } });
    }

    if (endpoint === "getUser") {
      const requested = q.username || member.username;
      if (requested !== member.username) return subsonicError(70, "Requested data was not found");
      return subsonicOk({
        user: {
          username: member.username,
          email: "",
          scrobblingEnabled: true,
          folder: [1],
          streamRole: true,
          playlistRole: true,
          coverArtRole: true,
          downloadRole: true,
          adminRole: false,
          settingsRole: false,
          shareRole: false,
          uploadRole: false,
        },
      });
    }

    if (endpoint === "getChatMessages") return subsonicOk({ chatMessages: [] });
    if (endpoint === "getShares") return subsonicOk({ shares: [] });
    if (endpoint === "getInternetRadioStations") return subsonicOk({ internetRadioStations: { internetRadioStation: [] } });
    if (endpoint === "getScanStatus" || endpoint === "startScan") {
      return subsonicOk({ scanStatus: { scanning: false, count: 0 } });
    }

    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);

    if (endpoint === "getCoverArt") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      if (!deps.coverArt) return subsonicError(70, "Requested data was not found");
      let track: LibraryTrack | undefined;
      if (id.startsWith("al-")) {
        const candidate = id.slice(3);
        const group = groupAlbums(tracks).find((g) => candidate === g.id || candidate.startsWith(g.id + "_"));
        track = group?.tracks.find((t) => t.hasArt) ?? group?.tracks[0];
      } else if (id.startsWith("alb_")) {
        const group = groupAlbums(tracks).find((g) => g.id === id);
        track = group?.tracks.find((t) => t.hasArt) ?? group?.tracks[0];
      } else if (id.startsWith("art_")) {
        const matches = tracks.filter((t) => artistId(t.artist) === id || artistId(t.albumArtist) === id);
        track = matches.find((t) => t.hasArt) ?? matches[0];
      } else {
        track = getLibraryTrack(deps.db, member.id, id) ?? undefined;
      }
      if (!track) return subsonicError(70, "Requested data was not found");
      const art = await deps.coverArt(member.id, track.id);
      if (!art) return subsonicError(70, "Requested data was not found");
      return new Response(new Uint8Array(art.data), {
        status: 200,
        headers: { "content-type": art.mime, "cache-control": "private, max-age=86400" },
      });
    }

    if (endpoint === "getAvatar") return subsonicError(70, "Requested data was not found");

    if (endpoint === "star" || endpoint === "unstar") {
      const ids = raw.getAll("id");
      if (!ids.length) return subsonicError(10, "Required parameter is missing");
      const star = endpoint === "star";
      for (const id of ids) {
        if (star) {
          deps.db.prepare(
            "INSERT INTO subsonic_stars (member_id, item_id, starred_at) VALUES (?, ?, ?) ON CONFLICT(member_id, item_id) DO UPDATE SET starred_at = excluded.starred_at",
          ).run(member.id, id, new Date().toISOString());
        } else {
          deps.db.prepare("DELETE FROM subsonic_stars WHERE member_id = ? AND item_id = ?").run(member.id, id);
        }
      }
      return subsonicOk();
    }

    if (endpoint === "setRating") {
      const id = q.id;
      const ratingRaw = q.rating;
      if (!id || ratingRaw === undefined) return subsonicError(10, "Required parameter is missing");
      const rating = Number(ratingRaw);
      if (!Number.isInteger(rating) || rating < 0 || rating > 5) return subsonicError(10, "Invalid rating");
      if (rating === 0) {
        deps.db.prepare("DELETE FROM subsonic_ratings WHERE member_id = ? AND item_id = ?").run(member.id, id);
      } else {
        deps.db.prepare(
          "INSERT INTO subsonic_ratings (member_id, item_id, rating, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(member_id, item_id) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at",
        ).run(member.id, id, rating, new Date().toISOString());
      }
      return subsonicOk();
    }

    if (endpoint === "scrobble") {
      const ids = raw.getAll("id");
      if (!ids.length) return subsonicError(10, "Required parameter is missing");
      const submission = q.submission !== "false";
      const timeMs = Number(q.time);
      const playedAt = new Date(Number.isFinite(timeMs) && timeMs > 0 ? timeMs : Date.now()).toISOString();
      if (submission) {
        for (const id of ids) {
          if (!getLibraryTrack(deps.db, member.id, id)) continue;
          deps.db.prepare(
            "INSERT INTO subsonic_play_history (member_id, track_id, played_at) VALUES (?, ?, ?)",
          ).run(member.id, id, playedAt);
        }
      }
      return subsonicOk();
    }

    if (endpoint === "reportPlayback") return subsonicOk();

    if (endpoint === "getPlaylists") {
      const playlists = listPlaylists(deps.db, member.id).map((pl) => playlistJson(deps.db, pl, false, state, member.username, member.id));
      return subsonicOk({ playlists: { playlist: playlists } });
    }

    if (endpoint === "getPlaylist") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const pl = getPlaylist(deps.db, id);
      if (!pl || pl.memberId !== member.id) return subsonicError(70, "Requested data was not found");
      return subsonicOk({ playlist: playlistJson(deps.db, pl, true, state, member.username, member.id) });
    }

    if (endpoint === "createPlaylist") {
      const name = (q.name ?? "").trim();
      if (!name) return subsonicError(10, "Required parameter is missing");
      const created = createPlaylist(deps.db, member.id, name);
      if (!created.ok) return subsonicError(0, created.reason);
      for (const songId of raw.getAll("songId")) {
        const track = getLibraryTrack(deps.db, member.id, songId);
        if (!track) continue;
        ensureAddedTrack(deps.db, member.id, track);
        addPlaylistItem(deps.db, member.id, created.id, track.id);
      }
      const pl = getPlaylist(deps.db, created.id)!;
      return subsonicOk({ playlist: playlistJson(deps.db, pl, true, state, member.username, member.id) });
    }

    if (endpoint === "updatePlaylist") {
      const id = q.playlistId ?? q.id ?? "";
      const pl = id ? getPlaylist(deps.db, id) : null;
      if (!pl || pl.memberId !== member.id) return subsonicError(70, "Requested data was not found");
      if (q.name !== undefined && q.name !== "" && !renamePlaylist(deps.db, member.id, id, q.name)) {
        return subsonicError(0, "Invalid playlist name");
      }
      for (const songId of raw.getAll("songIdToAdd")) {
        const track = getLibraryTrack(deps.db, member.id, songId);
        if (!track) continue;
        ensureAddedTrack(deps.db, member.id, track);
        addPlaylistItem(deps.db, member.id, id, track.id);
      }
      const removeIndexes = raw.getAll("songIndexToRemove").map(Number).filter((n) => Number.isInteger(n) && n >= 0);
      if (removeIndexes.length) {
        const items = playlistLibTracks(deps.db, member.id, id);
        for (const index of [...removeIndexes].sort((a, b) => b - a)) {
          const item = items[index];
          if (!item) continue;
          deps.db.prepare("DELETE FROM playlist_items WHERE id = ? AND playlist_id = ?").run(item.itemId, id);
        }
        deps.db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      }
      return subsonicOk();
    }

    if (endpoint === "deletePlaylist") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      if (!deletePlaylist(deps.db, member.id, id)) return subsonicError(70, "Requested data was not found");
      return subsonicOk();
    }

    if (endpoint === "getStarred" || endpoint === "getStarred2") {
      const albumIds = new Set(groupAlbums(tracks).map((g) => g.id));
      const artistNames = new Set<string>();
      for (const t of tracks) { artistNames.add(t.artist); artistNames.add(t.albumArtist || t.artist); }
      const artistIds = new Set([...artistNames].map(artistId));
      const starredArtists: Record<string, unknown>[] = [];
      const starredAlbums: Record<string, unknown>[] = [];
      const starredSongs: Record<string, unknown>[] = [];
      for (const itemId of state.stars.keys()) {
        if (artistIds.has(itemId)) {
          const name = [...artistNames].find((n) => artistId(n) === itemId);
          if (name) starredArtists.push(artistJson(name, tracks, state));
        } else if (albumIds.has(itemId)) {
          const group = groupAlbums(tracks).find((g) => g.id === itemId);
          if (group) starredAlbums.push(albumJson(group.tracks, false, state));
        } else {
          const track = tracks.find((t) => t.id === itemId);
          if (track) starredSongs.push(songJson(track, state));
        }
      }
      return subsonicOk({
        [endpoint === "getStarred2" ? "starred2" : "starred"]: {
          artist: starredArtists,
          album: starredAlbums,
          song: starredSongs,
        },
      });
    }

    if (endpoint === "getGenres") {
      const genres = new Map<string, { songCount: number; albums: Set<string> }>();
      for (const track of tracks) {
        if (!track.genre) continue;
        const entry = genres.get(track.genre) ?? { songCount: 0, albums: new Set<string>() };
        entry.songCount += 1;
        entry.albums.add(albumId(track));
        genres.set(track.genre, entry);
      }
      return subsonicOk({
        genres: [...genres.entries()].map(([value, v]) => ({
          value,
          songCount: v.songCount,
          albumCount: v.albums.size,
        })),
      });
    }

    if (endpoint === "getAlbumList" || endpoint === "getAlbumList2") {
      const size = queryNumber(q.size, 10, 500);
      const offset = queryNumber(q.offset, 0, 1_000_000);
      const type = q.type || "alphabeticalByName";
      let albums = groupAlbums(tracks).map((g) => ({
        id: g.id,
        tracks: g.tracks,
        data: albumJson(g.tracks, false, state),
      }));
      if (type === "newest") {
        albums.sort((a, b) => String(b.data.created).localeCompare(String(a.data.created)));
      } else if (type === "recent") {
        albums.sort((a, b) => String(b.data.played ?? "").localeCompare(String(a.data.played ?? "")));
      } else if (type === "frequent") {
        albums.sort((a, b) => Number(b.data.playCount ?? 0) - Number(a.data.playCount ?? 0));
      } else if (type === "highest") {
        albums.sort((a, b) => Number(b.data.userRating ?? 0) - Number(a.data.userRating ?? 0));
      } else if (type === "starred") {
        albums = albums.filter((a) => state.stars.has(a.id));
      } else if (type === "alphabeticalByArtist") {
        albums.sort((a, b) => String(a.data.artist).localeCompare(String(b.data.artist)) || String(a.data.name).localeCompare(String(b.data.name)));
      } else if (type === "byYear") {
        const from = Number(q.fromYear ?? 0);
        const to = Number(q.toYear ?? 9999);
        albums = albums.filter((a) => {
          const y = a.data.year;
          return typeof y === "number" && y >= from && y <= to;
        });
      } else if (type === "byGenre") {
        albums = albums.filter((a) => a.tracks.some((t) => t.genre === q.genre));
      } else if (type === "random") {
        albums.sort((a, b) => a.id.localeCompare(b.id));
      } else {
        albums.sort((a, b) => String(a.data.name).localeCompare(String(b.data.name)));
      }
      const page = albums.slice(offset, offset + size).map((a) => a.data);
      const key = endpoint === "getAlbumList2" ? "albumList2" : "albumList";
      return subsonicOk({ [key]: { album: page } });
    }

    if (endpoint === "getAlbum") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const group = groupAlbums(tracks).find((g) => g.id === id);
      if (!group) return subsonicError(70, "Requested data was not found");
      return subsonicOk({ album: albumJson(group.tracks, true, state) });
    }

    if (endpoint === "getSong") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const track = getLibraryTrack(deps.db, member.id, id);
      if (!track) return subsonicError(70, "Requested data was not found");
      return subsonicOk({ song: songJson(track, state) });
    }

    if (endpoint === "getArtists" || endpoint === "getIndexes") {
      const names = new Set<string>();
      for (const track of tracks) {
        names.add(track.artist);
        names.add(track.albumArtist || track.artist);
      }
      const byIndex = new Map<string, Record<string, unknown>[]>();
      for (const name of names) {
        const item = artistJson(name, tracks, state);
        const ch = name.trim().charAt(0).toUpperCase();
        const key = /^[A-Z0-9]$/.test(ch) ? ch : "#";
        const list = byIndex.get(key) ?? [];
        list.push(item);
        byIndex.set(key, list);
      }
      const indexes = [...byIndex.entries()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, artists]) => ({
          name,
          artist: artists.sort((a, b) => String(a.name).localeCompare(String(b.name))),
        }));
      if (endpoint === "getIndexes") return subsonicOk({ indexes: { ignoredArticles: "The ", index: indexes } });
      return subsonicOk({ artists: { ignoredArticles: "The ", index: indexes } });
    }

    if (endpoint === "getArtist") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const names = new Set<string>();
      for (const track of tracks) {
        names.add(track.artist);
        names.add(track.albumArtist || track.artist);
      }
      const name = [...names].find((n) => artistId(n) === id);
      if (!name) return subsonicError(70, "Requested data was not found");
      const albums = groupAlbums(tracks)
        .filter((g) => g.tracks.some((t) => t.artist === name || t.albumArtist === name))
        .map((g) => albumJson(g.tracks, true, state));
      return subsonicOk({ artist: { ...artistJson(name, tracks, state), album: albums } });
    }

    if (endpoint === "getArtistInfo" || endpoint === "getArtistInfo2") {
      return subsonicOk({
        artistInfo: { biography: "", smallImageUrl: "", mediumImageUrl: "", largeImageUrl: "", similarArtist: [] },
      });
    }
    if (endpoint === "getAlbumInfo" || endpoint === "getAlbumInfo2") {
      return subsonicOk({ albumInfo: {} });
    }

    if (endpoint === "search2" || endpoint === "search3") {
      const needle = (q.query ?? "").trim().toLowerCase();
      const albums = groupAlbums(tracks).filter((g) =>
        !needle || g.tracks.some((t) => t.title.toLowerCase().includes(needle) || t.artist.toLowerCase().includes(needle) || t.album.toLowerCase().includes(needle))
      );
      const songs = tracks.filter((t) =>
        !needle || t.title.toLowerCase().includes(needle) || t.artist.toLowerCase().includes(needle) || t.album.toLowerCase().includes(needle)
      );
      const names = new Set<string>();
      for (const track of tracks) {
        names.add(track.artist);
        names.add(track.albumArtist || track.artist);
      }
      const artists = [...names].filter((n) => !needle || n.toLowerCase().includes(needle));
      const aCount = queryNumber(q.albumCount, 20, 500);
      const sCount = queryNumber(q.songCount, 20, 500);
      const arCount = queryNumber(q.artistCount, 20, 500);
      const data = {
        artist: artists.slice(queryNumber(q.artistOffset, 0, 100000), queryNumber(q.artistOffset, 0, 100000) + arCount).map((n) => artistJson(n, tracks, state)),
        album: albums.slice(queryNumber(q.albumOffset, 0, 100000), queryNumber(q.albumOffset, 0, 100000) + aCount).map((g) => albumJson(g.tracks, false, state)),
        song: songs.slice(queryNumber(q.songOffset, 0, 100000), queryNumber(q.songOffset, 0, 100000) + sCount).map((t) => songJson(t, state)),
      };
      return subsonicOk({ [endpoint === "search3" ? "searchResult3" : "searchResult2"]: data });
    }

    if (endpoint === "getLyricsBySongId") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const track = getLibraryTrack(deps.db, member.id, id);
      if (!track) return subsonicError(70, "Requested data was not found");
      const structured = track.lyrics
        ? [{
            lang: "jpn",
            synced: false,
            displayArtist: track.artist,
            displayTitle: track.title,
            offset: 0,
            line: track.lyrics.split(/\r?\n/).map((value) => ({ value })),
          }]
        : [];
      return subsonicOk({ lyricsList: { structuredLyrics: structured } });
    }

    if (endpoint === "getLyrics") {
      const title = q.title ?? "";
      const artist = q.artist ?? "";
      const track = tracks.find((t) => t.title === title && (!artist || t.artist === artist));
      if (!track?.lyrics) return subsonicOk({ lyrics: { artist: artist || track?.artist || "", title: title || track?.title || "", value: "" } });
      return subsonicOk({ lyrics: { artist: track.artist, title: track.title, value: track.lyrics } });
    }

    if (endpoint === "getRandomSongs") {
      const size = queryNumber(q.size, 10, 500);
      return subsonicOk({ randomSongs: { song: tracks.slice(0, size).map((t) => songJson(t, state)) } });
    }

    if (endpoint === "getSimilarSongs" || endpoint === "getSimilarSongs2") {
      return subsonicOk({ similarSongs: { song: [] } });
    }

    return subsonicError(70, "Requested data was not found");
  });
}

function ensureAddedTrack(db: DatabaseSync, memberId: string, track: LibraryTrack): void {
  db.prepare(
    "INSERT OR IGNORE INTO added_tracks (id, member_id, job_id, url, title, artist, album, has_art, has_lyrics, added_at) VALUES (?, ?, 'library', ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    track.id,
    memberId,
    track.objectKey,
    track.title,
    track.artist,
    track.album,
    track.hasArt ? 1 : 0,
    track.hasLyrics ? 1 : 0,
    track.addedAt,
  );
}

function playlistLibTracks(db: DatabaseSync, memberId: string, playlistId: string): { itemId: string; track: LibraryTrack }[] {
  const result: { itemId: string; track: LibraryTrack }[] = [];
  for (const item of listPlaylistItems(db, playlistId)) {
    const track = getLibraryTrack(db, memberId, item.trackId);
    if (track) result.push({ itemId: item.id, track });
  }
  return result;
}

function playlistJson(
  db: DatabaseSync,
  pl: { id: string; memberId: string; name: string; createdAt: string; updatedAt: string },
  includeSongs: boolean,
  state: UserState,
  owner: string,
  memberId: string,
): Record<string, unknown> {
  const items = playlistLibTracks(db, memberId, pl.id);
  const duration = Math.round(items.reduce((sum, it) => sum + (it.track.durationSec ?? 0), 0));
  const json: Record<string, unknown> = {
    id: pl.id,
    name: pl.name,
    owner,
    comment: "",
    public: true,
    readonly: false,
    duration,
    songCount: items.length,
    created: pl.createdAt,
    changed: pl.updatedAt,
  };
  if (includeSongs) json.entry = items.map((it) => songJson(it.track, state));
  return json;
}
