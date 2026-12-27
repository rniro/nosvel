import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack, listLibraryTracks, type LibraryTrack } from "../libraryCatalog.js";
import { findByUsername } from "../members.js";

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
  verifyCredentials: SubsonicAuthVerifier;
};

const API_VERSION = "1.16.1";
const SERVER_TYPE = "nosvel";
const SERVER_VERSION = "nosvel-1.0";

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

function artistId(name: string): string {
  return hashId("art", name);
}

function albumId(track: LibraryTrack): string {
  return hashId("alb", `${track.albumArtist}\u0000${track.album}`);
}

function yearOf(date: string): number | undefined {
  const match = /^(\d{4})/.exec(date);
  return match ? Number(match[1]) : undefined;
}

function songJson(track: LibraryTrack): Record<string, unknown> {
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
    playCount: 0,
    size: track.sizeBytes,
    suffix: ext,
    contentType: track.mimeType,
    path: track.objectKey,
    created: track.addedAt,
  };
  if (track.trackNo !== null) song.track = track.trackNo;
  if (year !== undefined) song.year = year;
  if (track.genre) {
    song.genre = track.genre;
    song.genres = [track.genre];
  } else {
    song.genres = [];
  }
  return song;
}

function albumJson(tracks: LibraryTrack[], includeSongs: boolean): Record<string, unknown> {
  const first = tracks[0];
  const artist = first.albumArtist || first.artist;
  const created = tracks.reduce((min, t) => (t.addedAt < min ? t.addedAt : min), first.addedAt);
  const duration = Math.round(tracks.reduce((sum, t) => sum + (t.durationSec ?? 0), 0));
  const year = tracks.map((t) => yearOf(t.date)).find((y) => y !== undefined);
  const genre = tracks.find((t) => t.genre)?.genre;
  const album: Record<string, unknown> = {
    id: albumId(first),
    name: first.album,
    artist,
    artistId: artistId(artist),
    artists: [{ id: artistId(artist), name: artist }],
    displayArtist: artist,
    duration,
    songCount: tracks.length,
    created,
  };
  if (year !== undefined) album.year = year;
  if (genre) {
    album.genre = genre;
    album.genres = [genre];
  } else {
    album.genres = [];
  }
  if (includeSongs) album.song = tracks.map(songJson);
  return album;
}

function groupAlbums(tracks: LibraryTrack[]): { id: string; tracks: LibraryTrack[] }[] {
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

function artistJson(name: string, tracks: LibraryTrack[]): Record<string, unknown> {
  const albums = new Set<string>();
  for (const track of tracks) {
    if (track.artist === name || track.albumArtist === name) albums.add(albumId(track));
  }
  return { id: artistId(name), name, albumCount: albums.size };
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
    if (endpoint === "getPlaylists") return subsonicOk({ playlists: { playlist: [] } });
    if (endpoint === "getPlaylist") return subsonicError(70, "Requested data was not found");
    if (endpoint === "getScanStatus" || endpoint === "startScan") {
      return subsonicOk({ scanStatus: { scanning: false, count: 0 } });
    }
    if (["star", "unstar", "setRating", "scrobble", "reportPlayback"].includes(endpoint)) {
      return subsonicOk();
    }
    if (endpoint === "getCoverArt" || endpoint === "getAvatar") return subsonicError(70, "Requested data was not found");

    const tracks = listLibraryTracks(deps.db, member.id);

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
        data: albumJson(g.tracks, false),
      }));
      if (type === "newest" || type === "recent") {
        albums.sort((a, b) => String(b.data.created).localeCompare(String(a.data.created)));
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
        // deterministic ordering by album ID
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
      return subsonicOk({ album: albumJson(group.tracks, true) });
    }

    if (endpoint === "getSong") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const track = getLibraryTrack(deps.db, member.id, id);
      if (!track) return subsonicError(70, "Requested data was not found");
      return subsonicOk({ song: songJson(track) });
    }

    if (endpoint === "getArtists" || endpoint === "getIndexes") {
      const names = new Set<string>();
      for (const track of tracks) {
        names.add(track.artist);
        names.add(track.albumArtist || track.artist);
      }
      const byIndex = new Map<string, Record<string, unknown>[]>();
      for (const name of names) {
        const item = artistJson(name, tracks);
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
        .map((g) => albumJson(g.tracks, true));
      return subsonicOk({ artist: { ...artistJson(name, tracks), album: albums } });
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
        artist: artists.slice(queryNumber(q.artistOffset, 0, 100000), queryNumber(q.artistOffset, 0, 100000) + arCount).map((n) => artistJson(n, tracks)),
        album: albums.slice(queryNumber(q.albumOffset, 0, 100000), queryNumber(q.albumOffset, 0, 100000) + aCount).map((g) => albumJson(g.tracks, false)),
        song: songs.slice(queryNumber(q.songOffset, 0, 100000), queryNumber(q.songOffset, 0, 100000) + sCount).map(songJson),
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
      return subsonicOk({ randomSongs: { song: tracks.slice(0, size).map(songJson) } });
    }

    if (endpoint === "getSimilarSongs" || endpoint === "getSimilarSongs2") {
      return subsonicOk({ similarSongs: { song: [] } });
    }

    return subsonicError(70, "Requested data was not found");
  });
}