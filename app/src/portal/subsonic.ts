import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack, listLibraryTracks, type LibraryTrack } from "../libraryCatalog.js";
import { findByUsername, revokeMemberSessions } from "../members.js";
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
  setNavidromePassword?: (navidromeUserId: string, password: string) => Promise<void>;
  publicUrl?: string;
};

const API_VERSION = "1.16.1";
const SERVER_TYPE = "nosvel";
const SERVER_VERSION = "nosvel-1.0";

export type UserState = {
  stars: Map<string, string>;
  ratings: Map<string, number>;
  plays: Map<string, { count: number; last: string }>;
  positions: Map<string, number>;
};

function emptyState(): UserState {
  return { stars: new Map(), ratings: new Map(), plays: new Map(), positions: new Map() };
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
  const positions = db.prepare("SELECT track_id, position_ms FROM subsonic_playback_positions WHERE member_id = ?").all(memberId) as { track_id: string; position_ms: number }[];
  for (const row of positions) state.positions.set(row.track_id, Number(row.position_ms));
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
    discNumber: track.discNo ?? 1,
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
  if (track.bitRate !== null) song.bitRate = track.bitRate;
  if (track.sampleRate !== null) song.samplingRate = track.sampleRate;
  if (track.channels !== null) song.channelCount = track.channels;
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
  const pos = state.positions.get(track.id);
  if (pos && pos > 0) song.bookmarkPosition = Math.round(pos / 1000);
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

export function parseLyrics(raw: string): { synced: boolean; lines: { start?: number; value: string }[] } {
  const entries: { start: number; value: string }[] = [];
  const plain: string[] = [];
  const tagRe = /\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\[[a-zA-Z]+:/.test(line.trim())) continue;
    const tags = [...line.matchAll(tagRe)];
    if (!tags.length) {
      const value = line.trim();
      if (value) plain.push(value);
      continue;
    }
    const value = line.replace(tagRe, "").trim();
    for (const tag of tags) {
      const minutes = Number(tag[1]);
      const seconds = Number(tag[2]);
      const fraction = tag[3] ? Number(tag[3].padEnd(3, "0").slice(0, 3)) : 0;
      entries.push({ start: minutes * 60_000 + seconds * 1000 + fraction, value });
    }
  }
  if (entries.length) {
    entries.sort((a, b) => a.start - b.start);
    return { synced: true, lines: entries };
  }
  return { synced: false, lines: plain.map((value) => ({ value })) };
}

let fallbackCoverBytes: Uint8Array | null = null;
function fallbackCover(): Uint8Array {
  if (!fallbackCoverBytes) {
    try {
      fallbackCoverBytes = new Uint8Array(readFileSync(fileURLToPath(new URL("../../public/icon-192.png", import.meta.url))));
    } catch {
      fallbackCoverBytes = new Uint8Array();
    }
  }
  return fallbackCoverBytes;
}

function fallbackCoverResponse(): Response {
  return new Response(new Uint8Array(fallbackCover()), {
    status: 200,
    headers: { "content-type": "image/png", "cache-control": "private, max-age=300" },
  });
}

type ShareRow = {
  id: string;
  member_id: string;
  description: string;
  item_ids: string;
  expires_at: string | null;
  created_at: string;
  updated_at: string;
  last_visited_at: string | null;
  visit_count: number;
};

function shareJson(deps: SubsonicDeps, row: ShareRow, state: UserState, username: string): Record<string, unknown> {
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(row.item_ids);
    if (Array.isArray(parsed)) ids = parsed.filter((v): v is string => typeof v === "string");
  } catch {}
  const entries = ids
    .map((id) => getLibraryTrack(deps.db, row.member_id, id))
    .filter((t): t is LibraryTrack => Boolean(t))
    .map((t) => songJson(t, state));
  const json: Record<string, unknown> = {
    id: row.id,
    url: `${(deps.publicUrl ?? "").replace(/\/+$/, "")}/share/s/${row.id}`,
    description: row.description,
    username,
    created: row.created_at,
    visitCount: Number(row.visit_count),
    entry: entries,
  };
  if (row.expires_at) json.expires = row.expires_at;
  if (row.last_visited_at) json.lastVisited = row.last_visited_at;
  return json;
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
    if (endpoint === "getPodcasts") return subsonicOk({ podcasts: { channel: [] } });
    if (endpoint === "getNewestPodcasts") return subsonicOk({ newestPodcasts: { episode: [] } });
    if (endpoint === "refreshPodcasts") return subsonicOk();
    if (endpoint === "getPodcastEpisode") return subsonicError(70, "Requested data was not found");
    if (["createPodcastChannel", "deletePodcastChannel", "deletePodcastEpisode", "downloadPodcastEpisode", "getUsers", "createUser", "updateUser", "deleteUser", "jukeboxControl"].includes(endpoint)) {
      return subsonicError(0, "This feature is not supported");
    }

    if (endpoint === "stream" || endpoint === "download") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      if (!deps.library) return subsonicError(70, "Requested data was not found");
      const track = getLibraryTrack(deps.db, member.id, id);
      if (!track) return subsonicError(70, "Requested data was not found");
      const fmt = (q.format ?? "").toLowerCase();
      const bitrateRaw = Number(q.maxBitRate ?? 0);
      const wantsTranscode = endpoint === "stream"
        && ((fmt !== "" && fmt !== "raw") || (Number.isFinite(bitrateRaw) && bitrateRaw > 0));
      if (wantsTranscode) {
        const baseRes = await deps.library.stream(member.id, id);
        if (!baseRes || !baseRes.body) return subsonicError(70, "Requested data was not found");
        const kind = fmt === "ogg" || fmt === "opus" || fmt === "aac" ? fmt : "mp3";
        const target = kind === "aac" ? "adts" : kind;
        const codec = kind === "mp3" ? "libmp3lame" : kind === "ogg" ? "libvorbis" : kind === "opus" ? "libopus" : "aac";
        const bitrate = Number.isFinite(bitrateRaw) && bitrateRaw > 0 ? Math.max(8, Math.min(320, Math.round(bitrateRaw))) : 128;
        const mime = kind === "mp3" ? "audio/mpeg" : kind === "aac" ? "audio/aac" : "audio/ogg";
        try {
          const child = spawn("ffmpeg", [
            "-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn",
            "-b:a", `${bitrate}k`, "-c:a", codec, "-f", target, "pipe:1",
          ], { stdio: ["pipe", "pipe", "ignore"] });
          child.stdin.on("error", () => {});
          child.on("error", () => {});
          const src = Readable.fromWeb(baseRes.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
          src.on("error", () => { try { child.kill("SIGKILL"); } catch {} });
          src.pipe(child.stdin);
          const out = Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>;
          return new Response(out, { status: 200, headers: { "content-type": mime, "cache-control": "no-store" } });
        } catch {
          return subsonicError(0, "Transcoding failed");
        }
      }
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
    if (endpoint === "getInternetRadioStations") {
      const rows = deps.db.prepare("SELECT id, name, stream_url, homepage_url FROM subsonic_radio_stations WHERE member_id = ? ORDER BY created_at ASC").all(member.id) as { id: string; name: string; stream_url: string; homepage_url: string }[];
      return subsonicOk({
        internetRadioStations: {
          internetRadioStation: rows.map((r) => ({ id: r.id, name: r.name, streamUrl: r.stream_url, homepageUrl: r.homepage_url })),
        },
      });
    }
    if (endpoint === "createInternetRadioStation") {
      const name = (q.name ?? "").trim();
      const streamUrl = (q.streamUrl ?? "").trim();
      if (!name || !streamUrl) return subsonicError(10, "Required parameter is missing");
      const now = new Date().toISOString();
      deps.db.prepare(
        "INSERT INTO subsonic_radio_stations (id, member_id, name, stream_url, homepage_url, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(randomUUID(), member.id, name, streamUrl, q.homepageUrl ?? "", now, now);
      return subsonicOk();
    }
    if (endpoint === "updateInternetRadioStation") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const res = deps.db.prepare(
        "UPDATE subsonic_radio_stations SET name = ?, stream_url = ?, homepage_url = ?, updated_at = ? WHERE id = ? AND member_id = ?",
      ).run((q.name ?? "").trim(), (q.streamUrl ?? "").trim(), q.homepageUrl ?? "", new Date().toISOString(), id, member.id);
      if (Number(res.changes) !== 1) return subsonicError(70, "Requested data was not found");
      return subsonicOk();
    }
    if (endpoint === "deleteInternetRadioStation") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      deps.db.prepare("DELETE FROM subsonic_radio_stations WHERE id = ? AND member_id = ?").run(id, member.id);
      return subsonicOk();
    }
    if (endpoint === "getScanStatus" || endpoint === "startScan") {
      return subsonicOk({ scanStatus: { scanning: false, count: 0 } });
    }

    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);

    if (endpoint === "getShares") {
      const rows = deps.db.prepare(
        "SELECT id, member_id, description, item_ids, expires_at, created_at, updated_at, last_visited_at, visit_count FROM subsonic_shares WHERE member_id = ? ORDER BY created_at DESC",
      ).all(member.id) as ShareRow[];
      return subsonicOk({ shares: { share: rows.map((row) => shareJson(deps, row, state, member.username)) } });
    }
    if (endpoint === "createShare") {
      const ids = raw.getAll("id");
      if (!ids.length) return subsonicError(10, "Required parameter is missing");
      const validIds = ids.filter((id) => getLibraryTrack(deps.db, member.id, id));
      if (!validIds.length) return subsonicError(70, "Requested data was not found");
      const expiresRaw = raw.get("expires");
      let expiresAt: string | null = null;
      if (expiresRaw) {
        const ms = Number(expiresRaw);
        if (Number.isFinite(ms) && ms > 0) expiresAt = new Date(ms).toISOString();
      }
      const id = randomUUID();
      const now = new Date().toISOString();
      deps.db.prepare(
        "INSERT INTO subsonic_shares (id, member_id, description, item_ids, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(id, member.id, q.description ?? "", JSON.stringify(validIds), expiresAt, now, now);
      const row = deps.db.prepare(
        "SELECT id, member_id, description, item_ids, expires_at, created_at, updated_at, last_visited_at, visit_count FROM subsonic_shares WHERE id = ?",
      ).get(id) as ShareRow;
      return subsonicOk({ shares: { share: [shareJson(deps, row, state, member.username)] } });
    }
    if (endpoint === "updateShare") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const row = deps.db.prepare(
        "SELECT id, member_id, description, item_ids, expires_at, created_at, updated_at, last_visited_at, visit_count FROM subsonic_shares WHERE id = ? AND member_id = ?",
      ).get(id, member.id) as ShareRow | undefined;
      if (!row) return subsonicError(70, "Requested data was not found");
      const desc = q.description !== undefined ? q.description : row.description;
      let expiresAt = row.expires_at;
      if (raw.has("expires")) {
        const value = raw.get("expires") ?? "";
        const ms = Number(value);
        expiresAt = value && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
      }
      deps.db.prepare("UPDATE subsonic_shares SET description = ?, expires_at = ?, updated_at = ? WHERE id = ? AND member_id = ?")
        .run(desc, expiresAt, new Date().toISOString(), id, member.id);
      return subsonicOk();
    }
    if (endpoint === "deleteShare") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      deps.db.prepare("DELETE FROM subsonic_shares WHERE id = ? AND member_id = ?").run(id, member.id);
      return subsonicOk();
    }

    if (endpoint === "tokenInfo") return subsonicOk({ tokenInfo: { username: member.username } });
    if (endpoint === "nowPlaying") return subsonicOk({ nowPlaying: { entry: [] } });
    if (endpoint === "getMusicDirectory") {
      const id = q.id ?? "1";
      return subsonicOk({
        directory: { id, name: "Nosvel", parent: null, starred: null, userRating: null, averageRating: null, playCount: 0, entry: [] },
      });
    }
    if (endpoint === "getSongsByGenre") {
      const genre = q.genre ?? "";
      if (!genre) return subsonicError(10, "Required parameter is missing");
      const count = queryNumber(q.count, 50, 500);
      const offset = queryNumber(q.offset, 0, 1_000_000);
      const songs = tracks.filter((t) => t.genre === genre).slice(offset, offset + count).map((t) => songJson(t, state));
      return subsonicOk({ songsByGenre: { song: songs } });
    }
    if (endpoint === "getTopSongs") {
      const artist = q.artist ?? "";
      if (!artist) return subsonicError(10, "Required parameter is missing");
      const count = queryNumber(q.count, 50, 500);
      const songs = tracks
        .filter((t) => t.artist === artist || t.albumArtist === artist)
        .sort((a, b) => (state.plays.get(b.id)?.count ?? 0) - (state.plays.get(a.id)?.count ?? 0))
        .slice(0, count)
        .map((t) => songJson(t, state));
      return subsonicOk({ topSongs: { song: songs } });
    }
    if (endpoint === "getBookmarks") {
      const rows = deps.db.prepare(
        "SELECT track_id, position_ms, comment, created_at, updated_at FROM subsonic_bookmarks WHERE member_id = ? ORDER BY updated_at DESC",
      ).all(member.id) as { track_id: string; position_ms: number; comment: string; created_at: string; updated_at: string }[];
      const bookmarks = rows.map((row) => {
        const track = getLibraryTrack(deps.db, member.id, row.track_id);
        return track ? {
          position: Number(row.position_ms),
          username: member.username,
          comment: row.comment,
          created: row.created_at,
          changed: row.updated_at,
          entry: songJson(track, state),
        } : null;
      }).filter(Boolean);
      return subsonicOk({ bookmarks: { bookmark: bookmarks } });
    }
    if (endpoint === "createBookmark") {
      const id = q.id;
      const position = Number(q.position);
      if (!id || !Number.isFinite(position) || position < 0) return subsonicError(10, "Required parameter is missing");
      const track = getLibraryTrack(deps.db, member.id, id);
      if (!track) return subsonicError(70, "Requested data was not found");
      const now = new Date().toISOString();
      deps.db.prepare(
        "INSERT INTO subsonic_bookmarks (member_id, track_id, position_ms, comment, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(member_id, track_id) DO UPDATE SET position_ms = excluded.position_ms, comment = excluded.comment, updated_at = excluded.updated_at",
      ).run(member.id, id, Math.round(position), q.comment ?? "", now, now);
      return subsonicOk();
    }
    if (endpoint === "deleteBookmark") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      deps.db.prepare("DELETE FROM subsonic_bookmarks WHERE member_id = ? AND track_id = ?").run(member.id, id);
      return subsonicOk();
    }
    if (endpoint === "getPlayQueue" || endpoint === "getPlayQueueByIndex") {
      const row = deps.db.prepare(
        "SELECT current_id, position_ms, entry_ids, changed_at, changed_by FROM subsonic_play_queue WHERE member_id = ?",
      ).get(member.id) as { current_id: string; position_ms: number; entry_ids: string; changed_at: string; changed_by: string } | undefined;
      let ids: string[] = [];
      if (row) {
        try {
          const parsed = JSON.parse(row.entry_ids);
          if (Array.isArray(parsed)) ids = parsed.filter((v): v is string => typeof v === "string");
        } catch {}
      }
      const entries = ids.map((id) => getLibraryTrack(deps.db, member.id, id)).filter((t): t is LibraryTrack => Boolean(t)).map((t) => songJson(t, state));
      const queue = row ? {
        currentId: row.current_id,
        current: row.current_id,
        position: Number(row.position_ms),
        username: member.username,
        changed: row.changed_at,
        changedBy: row.changed_by,
        entry: entries,
      } : {
        currentId: "",
        current: "",
        position: 0,
        username: member.username,
        changed: new Date(0).toISOString(),
        changedBy: "nosvel",
        entry: [],
      };
      return subsonicOk({ playQueue: queue });
    }
    if (endpoint === "savePlayQueue" || endpoint === "savePlayQueueByIndex") {
      const ids = raw.getAll("id");
      const current = q.current ?? q.currentId ?? "";
      const position = Number(q.position ?? 0);
      const now = new Date().toISOString();
      deps.db.prepare(
        "INSERT INTO subsonic_play_queue (member_id, current_id, position_ms, entry_ids, changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(member_id) DO UPDATE SET current_id = excluded.current_id, position_ms = excluded.position_ms, entry_ids = excluded.entry_ids, changed_at = excluded.changed_at, changed_by = excluded.changed_by",
      ).run(member.id, current, Number.isFinite(position) ? Math.round(position) : 0, JSON.stringify(ids), now, q.c ?? "nosvel");
      return subsonicOk();
    }
    if (endpoint === "changePassword") {
      const username = q.username ?? "";
      const rawPw = q.password ?? "";
      let password = rawPw;
      if (rawPw.startsWith("enc:")) {
        try { password = Buffer.from(rawPw.slice(4), "hex").toString("utf8"); } catch { return subsonicError(0, "Invalid password"); }
      }
      if (username !== member.username) return subsonicError(70, "Requested data was not found");
      if (password.length < 8) return subsonicError(0, "Password must be at least 8 characters");
      if (!deps.setNavidromePassword) return subsonicError(0, "Password change is unavailable");
      try {
        await deps.setNavidromePassword(member.navidromeUserId, password);
        revokeMemberSessions(deps.db, member.id);
        return subsonicOk();
      } catch {
        return subsonicError(0, "Password change failed");
      }
    }

    if (endpoint === "getCoverArt") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      let track: LibraryTrack | undefined;
      if (id.startsWith("al-")) {
        const candidate = id.slice(3);
        const group = groupAlbums(tracks).find((g) => candidate === g.id || candidate.startsWith(g.id + "_"));
        track = group?.tracks.find((t) => t.hasArt) ?? group?.tracks[0];
      } else if (id.startsWith("ar-")) {
        const candidate = id.slice(3);
        const matches = tracks.filter((t) => artistId(t.artist) === candidate || artistId(t.albumArtist) === candidate);
        track = matches.find((t) => t.hasArt) ?? matches[0];
      } else if (id.startsWith("alb_")) {
        const group = groupAlbums(tracks).find((g) => g.id === id);
        track = group?.tracks.find((t) => t.hasArt) ?? group?.tracks[0];
      } else if (id.startsWith("art_")) {
        const matches = tracks.filter((t) => artistId(t.artist) === id || artistId(t.albumArtist) === id);
        track = matches.find((t) => t.hasArt) ?? matches[0];
      } else {
        track = getLibraryTrack(deps.db, member.id, id) ?? undefined;
      }
      if (!track || !deps.coverArt) return fallbackCoverResponse();
      const art = await deps.coverArt(member.id, track.id);
      if (!art) return fallbackCoverResponse();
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

    if (endpoint === "reportPlayback") {
      const mediaId = q.mediaId ?? q.id;
      const position = Number(q.positionMs ?? q.position ?? 0);
      if (mediaId && Number.isFinite(position) && getLibraryTrack(deps.db, member.id, mediaId)) {
        deps.db.prepare(
          "INSERT INTO subsonic_playback_positions (member_id, track_id, position_ms, state, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(member_id, track_id) DO UPDATE SET position_ms = excluded.position_ms, state = excluded.state, updated_at = excluded.updated_at",
        ).run(member.id, mediaId, Math.max(0, Math.round(position)), q.state ?? "", new Date().toISOString());
      }
      return subsonicOk();
    }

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
      const parsed = parseLyrics(track.lyrics);
      const structured = track.lyrics
        ? [{
            lang: "jpn",
            synced: parsed.synced,
            displayArtist: track.artist,
            displayTitle: track.title,
            offset: 0,
            line: parsed.lines,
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
