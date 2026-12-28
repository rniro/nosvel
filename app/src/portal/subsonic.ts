import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import { getLibraryTrack, listLibraryTracks, type LibraryTrack } from "../libraryCatalog.js";
import { findByUsername, revokeMemberSessions } from "../members.js";
import { fetchPodcastFeed, safeFetchBytes } from "../podcasts.js";
import { insertOrUpdatePodcastFeed, type PodcastChannelRow, type PodcastEpisodeRow } from "../podcastStore.js";
import {
  addPlaylistItem,
  createPlaylist,
  deletePlaylist,
  getPlaylist,
  getPlaylistCover,
  listPlaylistItems,
  listPlaylists,
  playlistHasCover,
  updatePlaylistDetails,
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
  avatar?: { get(memberId: string): Promise<{ mime: string; data: Uint8Array } | null> };
  verifyCredentials: SubsonicAuthVerifier;
  setNavidromePassword?: (navidromeUserId: string, password: string) => Promise<void>;
  publicUrl?: string;
  isAdminMember?: (memberId: string) => boolean;
  adminCreateUser?: (username: string, password: string) => Promise<{ id: string; username: string }>;
  adminUpdateUser?: (memberId: string, input: { username?: string; password?: string }) => Promise<void>;
  adminDeleteUser?: (memberId: string) => Promise<void>;
  ingestPodcast?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ trackId?: string }>;
  deleteTrack?: (memberId: string, trackId: string) => Promise<boolean>;
};

const API_VERSION = "1.16.1";
const SERVER_TYPE = "navidrome";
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
    mediaType: "song",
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
    song.genres = [{ name: track.genre }];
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
    mediaType: "album",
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
    album.genres = [{ name: genre }];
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

export function expandLibraryResourceIds(db: DatabaseSync, memberId: string, ids: string[]): string[] {
  const tracks = listLibraryTracks(db, memberId);
  const groups = groupAlbums(tracks);
  const artistNames = new Set<string>();
  for (const track of tracks) {
    artistNames.add(track.artist);
    artistNames.add(track.albumArtist || track.artist);
  }
  const out = new Set<string>();
  for (const raw of ids) {
    const id = (raw ?? "").trim();
    if (!id) continue;
    if (getLibraryTrack(db, memberId, id)) {
      out.add(id);
      continue;
    }
    const group = groups.find((g) => g.id === id);
    if (group) {
      for (const track of group.tracks) out.add(track.id);
      continue;
    }
    const playlist = getPlaylist(db, id);
    if (playlist && playlist.memberId === memberId) {
      for (const item of listPlaylistItems(db, id)) {
        if (getLibraryTrack(db, memberId, item.trackId)) out.add(item.trackId);
      }
      continue;
    }
    const artistName = [...artistNames].find((name) => artistId(name) === id);
    if (artistName) {
      for (const track of tracks) {
        if (track.artist === artistName || track.albumArtist === artistName) out.add(track.id);
      }
    }
  }
  return [...out];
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
  const item: Record<string, unknown> = { id: artistId(name), mediaType: "artist", name, albumCount: albums.size };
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
    openSubsonic: true,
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
        openSubsonic: true,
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

function podcastEpisodeJson(row: PodcastEpisodeRow): Record<string, unknown> {
  return {
    id: row.id,
    streamId: row.stream_id ?? null,
    channelId: row.channel_id,
    title: row.title,
    description: row.description,
    coverArt: null,
    status: row.status,
    publishDate: row.published_at ?? null,
    starred: null,
    musicBrainzId: null,
    sortName: null,
    isExternal: false,
  };
}

function podcastChannelJson(channel: PodcastChannelRow, episodes: PodcastEpisodeRow[], includeEpisodes: boolean): Record<string, unknown> {
  return {
    id: channel.id,
    title: channel.title,
    url: channel.url,
    description: channel.description,
    coverArt: null,
    originalImageUrl: channel.image_url || null,
    status: channel.status,
    errorMessage: channel.error_message || null,
    episode: includeEpisodes ? episodes.map(podcastEpisodeJson) : [],
  };
}

const jukeboxState = new Map<string, { playing: boolean; gain: number; position: number; index: number; queue: string[] }>();
function getJukebox(memberId: string) {
  let box = jukeboxState.get(memberId);
  if (!box) {
    box = { playing: false, gain: 0.8, position: 0, index: 0, queue: [] };
    jukeboxState.set(memberId, box);
  }
  return box;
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
    if (endpoint === "getOpenSubsonicExtensions") return subsonicOk({ openSubsonicExtensions: [{ name: "playbackReport", versions: [1] }, { name: "songLyrics", versions: [1] }] });
    if (endpoint === "getLicense") return subsonicOk({ license: { valid: true, email: null, licenseExpires: null, trialExpires: null } });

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

    if (endpoint === "getTranscodeStream") {
      const mediaId = q.mediaId ?? q.id;
      if (!mediaId) return subsonicError(10, "Required parameter is missing");
      if (!deps.library) return subsonicError(70, "Requested data was not found");
      const track = getLibraryTrack(deps.db, member.id, mediaId);
      if (!track) return subsonicError(70, "Requested data was not found");
      const res = await deps.library.stream(member.id, track.id, c.req.header("range"));
      if (!res) return subsonicError(70, "Requested data was not found");
      return res;
    }

    if (endpoint === "getMusicFolders") {
      return subsonicOk({ musicFolders: { musicFolder: [{ id: "1", name: "Nosvel" }] } });
    }

    const isAdmin = Boolean(deps.isAdminMember?.(member.id));
    const userJson = (m: { id: string; username: string }) => ({
      username: m.username,
      email: "",
      scrobblingEnabled: true,
      folder: [1],
      streamRole: true,
      playlistRole: true,
      coverArtRole: true,
      downloadRole: true,
      adminRole: Boolean(deps.isAdminMember?.(m.id)),
      settingsRole: Boolean(deps.isAdminMember?.(m.id)),
      shareRole: true,
      uploadRole: true,
    });
    if (endpoint === "getUser") {
      const requested = q.username || member.username;
      if (requested !== member.username && !isAdmin) return subsonicError(70, "Requested data was not found");
      const target = requested === member.username ? member : findByUsername(deps.db, requested);
      if (!target || target.status !== "active") return subsonicError(70, "Requested data was not found");
      return subsonicOk({ user: userJson(target) });
    }
    if (endpoint === "getUsers") {
      if (!isAdmin) return subsonicError(50, "User is not authorized for the given operation");
      const rows = deps.db.prepare("SELECT id, username FROM members WHERE status = 'active' ORDER BY username").all() as { id: string; username: string }[];
      return subsonicOk({ users: { user: rows.map(userJson) } });
    }
    if (endpoint === "createUser") {
      if (!isAdmin) return subsonicError(50, "User is not authorized for the given operation");
      const username = (q.username ?? "").trim();
      const password = q.password ?? "";
      if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username) || password.length < 8) return subsonicError(10, "Invalid username or password");
      if (!deps.adminCreateUser) return subsonicError(0, "User management is unavailable");
      try {
        await deps.adminCreateUser(username, password);
        return subsonicOk();
      } catch (err) {
        return subsonicError(0, err instanceof Error ? err.message : "User creation failed");
      }
    }
    if (endpoint === "updateUser") {
      if (!isAdmin) return subsonicError(50, "User is not authorized for the given operation");
      const username = (q.username ?? "").trim();
      const target = username ? findByUsername(deps.db, username) : null;
      if (!target || target.status !== "active") return subsonicError(70, "Requested data was not found");
      if (!deps.adminUpdateUser) return subsonicError(0, "User management is unavailable");
      const password = q.password || undefined;
      if (password !== undefined && password.length < 8) return subsonicError(10, "Invalid password");
      try {
        await deps.adminUpdateUser(target.id, password ? { password } : {});
        return subsonicOk();
      } catch (err) {
        return subsonicError(0, err instanceof Error ? err.message : "User update failed");
      }
    }
    if (endpoint === "deleteUser") {
      if (!isAdmin) return subsonicError(50, "User is not authorized for the given operation");
      const username = (q.username ?? "").trim();
      const target = username ? findByUsername(deps.db, username) : null;
      if (!target || target.status !== "active") return subsonicError(70, "Requested data was not found");
      if (target.id === member.id) return subsonicError(0, "Cannot delete the current user");
      if (!deps.adminDeleteUser) return subsonicError(0, "User management is unavailable");
      try {
        await deps.adminDeleteUser(target.id);
        return subsonicOk();
      } catch (err) {
        return subsonicError(0, err instanceof Error ? err.message : "User deletion failed");
      }
    }

    if (endpoint === "getChatMessages") {
      const rows = deps.db.prepare(
        "SELECT username, message, created_at_ms FROM subsonic_chat_messages ORDER BY created_at_ms ASC, id ASC LIMIT 200",
      ).all() as { username: string; message: string; created_at_ms: number }[];
      return subsonicOk({
        chatMessages: {
          chatMessage: rows.map((r) => ({ username: r.username, time: Number(r.created_at_ms), message: r.message })),
        },
      });
    }
    if (endpoint === "addChatMessage") {
      const message = String(q.message ?? "").trim();
      if (!message) return subsonicError(10, "Required parameter is missing");
      if (message.length > 1000) return subsonicError(0, "Message is too long");
      const now = Date.now();
      deps.db.prepare(
        "INSERT INTO subsonic_chat_messages (id, member_id, username, message, created_at_ms, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(randomUUID(), member.id, member.username, message, now, new Date(now).toISOString());
      return subsonicOk();
    }
    if (endpoint === "getInternetRadioStations") {
      const rows = deps.db.prepare("SELECT id, name, stream_url, homepage_url FROM subsonic_radio_stations WHERE member_id = ? ORDER BY created_at ASC").all(member.id) as { id: string; name: string; stream_url: string; homepage_url: string }[];
      return subsonicOk({
        internetRadioStations: {
          internetRadioStation: rows.map((r) => ({ id: r.id, name: r.name, streamUrl: r.stream_url, homepageUrl: r.homepage_url, coverArt: null })),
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

    if (endpoint === "jukeboxControl") {
      const box = getJukebox(member.id);
      const action = (q.action ?? "status").toLowerCase();
      const idx = Number(q.index ?? 0);
      if (action === "start") box.playing = true;
      else if (action === "stop") box.playing = false;
      else if (action === "shuffle") box.queue = [...box.queue].sort(() => Math.random() - 0.5);
      else if (action === "clear") { box.queue = []; box.index = 0; box.position = 0; }
      else if (action === "setgain") box.gain = Math.max(0, Math.min(1, Number(q.gain ?? box.gain)));
      else if (action === "add" && q.id && getLibraryTrack(deps.db, member.id, q.id)) box.queue.push(q.id);
      else if (action === "set" && q.id && getLibraryTrack(deps.db, member.id, q.id)) {
        box.queue = [q.id];
        box.index = 0;
        box.position = 0;
      } else if (action === "remove" && Number.isInteger(idx) && idx >= 0 && idx < box.queue.length) {
        box.queue.splice(idx, 1);
        if (box.index >= box.queue.length) box.index = Math.max(0, box.queue.length - 1);
      } else if (action === "skip") {
        const offset = Number(q.offset ?? 1) || 1;
        box.index = Math.max(0, Math.min(box.queue.length - 1, idx + offset));
        box.position = 0;
      }
      const entries = box.queue.map((id) => getLibraryTrack(deps.db, member.id, id)).filter((t): t is LibraryTrack => Boolean(t)).map((t) => songJson(t, state));
      return subsonicOk({
        jukeboxStatus: { currentIndex: box.index, playing: box.playing, gain: box.gain, positionSeconds: Math.floor(box.position / 1000) },
        jukeboxPlaylist: { currentIndex: box.index, playing: box.playing, gain: box.gain, positionSeconds: Math.floor(box.position / 1000), entry: entries },
      });
    }
    if (endpoint === "getPodcasts") {
      const includeEpisodes = q.includeEpisodes !== "false";
      const channels = deps.db.prepare("SELECT id, member_id, url, title, description, image_url, status, error_message, created_at, updated_at FROM podcast_channels WHERE member_id = ? ORDER BY created_at DESC").all(member.id) as PodcastChannelRow[];
      const out = channels.map((ch) => {
        const eps = includeEpisodes
          ? deps.db.prepare("SELECT id, channel_id, guid, title, description, enclosure_url, published_at, duration_sec, status, stream_id, created_at, updated_at FROM podcast_episodes WHERE channel_id = ? ORDER BY published_at DESC").all(ch.id) as PodcastEpisodeRow[]
          : [];
        return podcastChannelJson(ch, eps, includeEpisodes);
      });
      return subsonicOk({ podcasts: { channel: out } });
    }
    if (endpoint === "getNewestPodcasts") {
      const count = queryNumber(q.count, 20, 200);
      const rows = deps.db.prepare(
        `SELECT e.id, e.channel_id, e.guid, e.title, e.description, e.enclosure_url, e.published_at, e.duration_sec, e.status, e.stream_id, e.created_at, e.updated_at
           FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id
          WHERE c.member_id = ? ORDER BY COALESCE(e.published_at, e.created_at) DESC LIMIT ?`,
      ).all(member.id, count) as PodcastEpisodeRow[];
      return subsonicOk({ newestPodcasts: { episode: rows.map(podcastEpisodeJson) } });
    }
    if (endpoint === "getPodcastEpisode") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const row = deps.db.prepare(
        `SELECT e.id, e.channel_id, e.guid, e.title, e.description, e.enclosure_url, e.published_at, e.duration_sec, e.status, e.stream_id, e.created_at, e.updated_at
           FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id
          WHERE e.id = ? AND c.member_id = ?`,
      ).get(id, member.id) as PodcastEpisodeRow | undefined;
      if (!row) return subsonicError(70, "Requested data was not found");
      return subsonicOk({ podcastEpisode: podcastEpisodeJson(row) });
    }
    if (endpoint === "createPodcastChannel") {
      const url = (q.url ?? "").trim();
      if (!url) return subsonicError(10, "Required parameter is missing");
      try {
        const { feed } = await fetchPodcastFeed(url);
        insertOrUpdatePodcastFeed(deps.db, member.id, url, feed);
        return subsonicOk();
      } catch (err) {
        return subsonicError(0, err instanceof Error ? err.message : "Podcast feed failed");
      }
    }
    if (endpoint === "refreshPodcasts") {
      const rows = deps.db.prepare("SELECT id, url FROM podcast_channels WHERE member_id = ?").all(member.id) as { id: string; url: string }[];
      for (const row of rows) {
        try {
          const { feed } = await fetchPodcastFeed(row.url);
          insertOrUpdatePodcastFeed(deps.db, member.id, row.url, feed);
        } catch (err) {
          deps.db.prepare("UPDATE podcast_channels SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?")
            .run(err instanceof Error ? err.message.slice(0, 200) : "Podcast refresh failed", new Date().toISOString(), row.id);
        }
      }
      return subsonicOk();
    }
    if (endpoint === "deletePodcastChannel") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const channel = deps.db.prepare("SELECT id FROM podcast_channels WHERE id = ? AND member_id = ?").get(id, member.id) as { id: string } | undefined;
      if (!channel) return subsonicError(70, "Requested data was not found");
      const eps = deps.db.prepare("SELECT stream_id FROM podcast_episodes WHERE channel_id = ?").all(id) as { stream_id: string | null }[];
      for (const ep of eps) {
        if (ep.stream_id && deps.deleteTrack) await deps.deleteTrack(member.id, ep.stream_id).catch(() => {});
      }
      deps.db.prepare("DELETE FROM podcast_episodes WHERE channel_id = ?").run(id);
      deps.db.prepare("DELETE FROM podcast_channels WHERE id = ? AND member_id = ?").run(id, member.id);
      return subsonicOk();
    }
    if (endpoint === "deletePodcastEpisode") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const row = deps.db.prepare(
        "SELECT e.id, e.stream_id FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id WHERE e.id = ? AND c.member_id = ?",
      ).get(id, member.id) as { id: string; stream_id: string | null } | undefined;
      if (!row) return subsonicError(70, "Requested data was not found");
      if (row.stream_id && deps.deleteTrack) await deps.deleteTrack(member.id, row.stream_id).catch(() => {});
      deps.db.prepare("UPDATE podcast_episodes SET stream_id = NULL, status = 'new', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
      return subsonicOk();
    }
    if (endpoint === "downloadPodcastEpisode") {
      const id = q.id;
      if (!id) return subsonicError(10, "Required parameter is missing");
      const row = deps.db.prepare(
        "SELECT e.id, e.title, e.enclosure_url, e.stream_id, e.status FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id WHERE e.id = ? AND c.member_id = ?",
      ).get(id, member.id) as { id: string; title: string; enclosure_url: string; stream_id: string | null; status: string } | undefined;
      if (!row) return subsonicError(70, "Requested data was not found");
      if (!deps.ingestPodcast) return subsonicError(0, "Podcast download is unavailable");
      try {
        const fetched = await safeFetchBytes(row.enclosure_url, { maxBytes: 100 * 1024 * 1024, accept: "audio/*,application/octet-stream,*/*" });
        const pathExt = (() => { try { return new URL(row.enclosure_url).pathname.match(/\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i)?.[1]?.toLowerCase() ?? ""; } catch { return ""; } })();
        const ct = fetched.contentType.toLowerCase();
        const ext = pathExt || (ct.includes("mpeg") ? "mp3" : ct.includes("mp4") || ct.includes("m4a") ? "m4a" : ct.includes("ogg") ? "ogg" : ct.includes("wav") ? "wav" : ct.includes("flac") ? "flac" : "mp3");
        const stem = row.title.replace(/[ -\/:*?"<>|]/g, "_").slice(0, 100) || "Episode";
        const stored = await deps.ingestPodcast(member.id, `${stem}.${ext}`, fetched.bytes);
        if (!stored.trackId) throw new Error("Failed to store podcast audio");
        deps.db.prepare("UPDATE podcast_episodes SET stream_id = ?, status = 'completed', updated_at = ? WHERE id = ?")
          .run(stored.trackId, new Date().toISOString(), id);
        return subsonicOk();
      } catch (err) {
        deps.db.prepare("UPDATE podcast_episodes SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
        return subsonicError(0, err instanceof Error ? err.message : "Podcast download failed");
      }
    }

    if (endpoint === "getShares") {
      const rows = deps.db.prepare(
        "SELECT id, member_id, description, item_ids, expires_at, created_at, updated_at, last_visited_at, visit_count FROM subsonic_shares WHERE member_id = ? ORDER BY created_at DESC",
      ).all(member.id) as ShareRow[];
      return subsonicOk({ shares: { share: rows.map((row) => shareJson(deps, row, state, member.username)) } });
    }
    if (endpoint === "createShare") {
      const ids = raw.getAll("id");
      if (!ids.length) return subsonicError(10, "Required parameter is missing");
      const validIds = expandLibraryResourceIds(deps.db, member.id, ids);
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
    if (endpoint === "getNowPlaying" || endpoint === "nowPlaying") {
      const cutoff = new Date(Date.now() - 30 * 60 * 1000).toISOString();
      const rows = deps.db.prepare(
        `SELECT m.id AS member_id, m.username, p.track_id, p.updated_at, p.state
           FROM subsonic_playback_positions p JOIN members m ON m.id = p.member_id
          WHERE p.state IN ('playing', 'starting') AND p.updated_at >= ?
          ORDER BY p.updated_at DESC LIMIT 20`,
      ).all(cutoff) as { member_id: string; username: string; track_id: string; updated_at: string; state: string }[];
      return subsonicOk({
        nowPlaying: {
          entry: rows.map((row, index) => {
            const track = getLibraryTrack(deps.db, row.member_id, row.track_id);
            return {
              username: row.username,
              minutesAgo: Math.max(0, Math.floor((Date.now() - Date.parse(row.updated_at)) / 60000)),
              playerId: index,
              playerName: "Nosvel",
              id: track?.id ?? row.track_id,
              title: track?.title ?? "",
              ...(track ? {
                artist: track.artist,
                album: track.album,
                coverArt: albumId(track),
                contentType: track.mimeType,
                ...(track.durationSec !== null ? { duration: Math.round(track.durationSec) } : {}),
              } : {}),
            };
          }),
        },
      });
    }
    if (endpoint === "getMusicDirectory") {
      const id = q.id ?? "1";
      return subsonicOk({
        directory: { id, name: "Nosvel", parent: null, starred: null, userRating: null, averageRating: null, playCount: 0, child: [] },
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
      const indexRaw = q.currentIndex !== undefined ? Number(q.currentIndex) : NaN;
      const indexedCurrent = Number.isInteger(indexRaw) && indexRaw >= 0 && indexRaw < ids.length ? ids[indexRaw] ?? "" : "";
      const current = q.current ?? q.currentId ?? indexedCurrent;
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
      if (id.startsWith("pl-")) {
        const cover = getPlaylistCover(deps.db, member.id, id.slice(3));
        if (!cover) return fallbackCoverResponse();
        return new Response(new Uint8Array(cover.data), {
          status: 200,
          headers: { "content-type": cover.mime, "cache-control": "private, max-age=86400" },
        });
      }
      let track: LibraryTrack | undefined;
      if (id.startsWith("al-")) {
        const candidate = id.slice(3);
        const group = groupAlbums(tracks).find((g) => candidate === g.id || candidate.startsWith(g.id + "_"));
        track = group?.tracks.find((t) => t.hasArt) ?? group?.tracks[0];
      } else if (id.startsWith("ar-")) {
        const candidate = id.slice(3);
        const matches = tracks.filter((t) => {
          const a = artistId(t.artist);
          const b = artistId(t.albumArtist);
          return candidate === a || candidate.startsWith(a + "_") || candidate === b || candidate.startsWith(b + "_");
        });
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

    if (endpoint === "getAvatar") {
      const username = q.username;
      if (!username) return subsonicError(10, "Required parameter is missing");
      const target = findByUsername(deps.db, username);
      if (!target || target.status !== "active") return subsonicError(70, "Requested data was not found");
      const img = deps.avatar ? await deps.avatar.get(target.id).catch(() => null) : null;
      if (!img) return fallbackCoverResponse();
      return new Response(new Uint8Array(img.data), {
        status: 200,
        headers: { "content-type": img.mime, "cache-control": "private, max-age=60" },
      });
    }

    if (endpoint === "star" || endpoint === "unstar") {
      const ids = [...raw.getAll("id"), ...raw.getAll("albumId"), ...raw.getAll("artistId")];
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
      const playlistId = (q.playlistId ?? "").trim();
      let targetId: string;
      if (playlistId) {
        const existing = getPlaylist(deps.db, playlistId);
        if (!existing || existing.memberId !== member.id) return subsonicError(70, "Requested data was not found");
        deps.db.prepare("DELETE FROM playlist_items WHERE playlist_id = ?").run(existing.id);
        targetId = existing.id;
      } else {
        const name = (q.name ?? "").trim();
        if (!name) return subsonicError(10, "Required parameter is missing");
        const created = createPlaylist(deps.db, member.id, name);
        if (!created.ok) return subsonicError(0, created.reason);
        targetId = created.id;
      }
      for (const songId of raw.getAll("songId")) {
        const track = getLibraryTrack(deps.db, member.id, songId);
        if (!track) continue;
        addPlaylistItem(deps.db, member.id, targetId, track.id);
      }
      deps.db.prepare("UPDATE playlists SET updated_at = ? WHERE id = ?").run(new Date().toISOString(), targetId);
      const pl = getPlaylist(deps.db, targetId)!;
      return subsonicOk({ playlist: playlistJson(deps.db, pl, true, state, member.username, member.id) });
    }

    if (endpoint === "updatePlaylist") {
      const id = q.playlistId ?? q.id ?? "";
      const pl = id ? getPlaylist(deps.db, id) : null;
      if (!pl || pl.memberId !== member.id) return subsonicError(70, "Requested data was not found");
      const patch: { name?: string; comment?: string; public?: boolean } = {};
      if (q.name !== undefined) patch.name = q.name;
      if (q.comment !== undefined) patch.comment = q.comment;
      if (q.public !== undefined) patch.public = q.public === "true" || q.public === "1";
      if (Object.keys(patch).length) {
        const updated = updatePlaylistDetails(deps.db, member.id, id, patch);
        if (!updated.ok) return subsonicError(0, updated.reason);
      }
      for (const songId of raw.getAll("songIdToAdd")) {
        const track = getLibraryTrack(deps.db, member.id, songId);
        if (!track) continue;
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
        genres: {
          genre: [...genres.entries()].map(([value, v]) => ({
            value,
            songCount: v.songCount,
            albumCount: v.albums.size,
          })),
        },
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
      const id = q.id ?? "";
      const names = new Set<string>();
      for (const track of tracks) {
        names.add(track.artist);
        names.add(track.albumArtist || track.artist);
      }
      const name = [...names].find((candidate) => artistId(candidate) === id);
      if (!name) return subsonicError(70, "Requested data was not found");
      const own = tracks.filter((t) => t.artist === name || t.albumArtist === name);
      const genres = new Set(own.map((t) => t.genre).filter(Boolean));
      const albumCount = new Set(own.map(albumId)).size;
      const score = new Map<string, number>();
      for (const other of names) {
        if (other === name) continue;
        const otherTracks = tracks.filter((t) => t.artist === other || t.albumArtist === other);
        let overlap = 0;
        for (const track of otherTracks) if (track.genre && genres.has(track.genre)) overlap++;
        if (overlap > 0) score.set(other, overlap);
      }
      const limit = queryNumber(q.count, 20, 50);
      const similarArtist = [...score.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, limit)
        .map(([other]) => artistJson(other, tracks, state));
      const genreText = genres.size ? ` / ジャンル: ${[...genres].join(", ")}` : "";
      const biography = `${name} — ${own.length}曲 / ${albumCount}アルバム${genreText}`;
      return subsonicOk({
        [endpoint === "getArtistInfo2" ? "artistInfo2" : "artistInfo"]: {
          biography,
          smallImageUrl: "",
          mediumImageUrl: "",
          largeImageUrl: "",
          similarArtist,
        },
      });
    }
    if (endpoint === "getAlbumInfo" || endpoint === "getAlbumInfo2") {
      const id = q.id ?? "";
      const group = groupAlbums(tracks).find((g) => g.id === id);
      if (!group) return subsonicError(70, "Requested data was not found");
      const first = group.tracks[0];
      const year = group.tracks.map((t) => yearOf(t.date)).find((y) => y !== undefined);
      const genres = [...new Set(group.tracks.map((t) => t.genre).filter(Boolean))];
      const notes = `${first.album} — ${first.albumArtist || first.artist}${year ? ` (${year})` : ""} / ${group.tracks.length}曲${genres.length ? ` / ${genres.join(", ")}` : ""}`;
      return subsonicOk({ albumInfo: { notes } });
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

    if (endpoint === "getCaptions") {
      const id = q.id ?? "";
      if (!id) return subsonicError(10, "Required parameter is missing");
      return subsonicOk({ captions: { caption: [] } });
    }

    if (endpoint === "getTranscodeDecision") {
      const mediaId = q.mediaId ?? q.id ?? "";
      if (!mediaId) return subsonicError(10, "Required parameter is missing");
      if (q.mediaType && q.mediaType.toLowerCase() !== "song") return subsonicError(10, "Unsupported media type");
      const track = getLibraryTrack(deps.db, member.id, mediaId);
      if (!track) return subsonicError(70, "Requested data was not found");
      return subsonicOk({
        transcodeDecision: {
          canDirectPlay: true,
          canTranscode: false,
          errorReason: null,
          transcodeParams: null,
          sourceStream: streamDetails(track),
          transcodeStream: null,
        },
      });
    }

    if (endpoint === "getSonicSimilarTracks") {
      const seed = getLibraryTrack(deps.db, member.id, q.songId ?? q.id ?? "");
      if (!seed) return subsonicError(70, "Requested data was not found");
      const limit = queryNumber(q.count, 10, 500);
      const matches = scoreSimilarTracks(seed, tracks).slice(0, limit).map(({ track, score }) =>
        sonicMatchJson(track, state, Math.min(1, Number((score / 7).toFixed(3)))));
      return subsonicOk({ sonicMatch: matches });
    }

    if (endpoint === "findSonicPath") {
      const startId = q.startSongId ?? q.startId ?? "";
      const stopId = q.stopSongId ?? q.stopId ?? "";
      if (!startId || !stopId) return subsonicError(10, "Required parameter is missing");
      const start = getLibraryTrack(deps.db, member.id, startId);
      const stop = getLibraryTrack(deps.db, member.id, stopId);
      if (!start || !stop) return subsonicError(70, "Requested data was not found");
      if (start.id === stop.id) return subsonicOk({ sonicMatch: [sonicMatchJson(start, state, 1)] });
      const limit = queryNumber(q.count, 25, 500);
      const middle = scoreSimilarTracks(start, tracks.filter((t) => t.id !== stop.id))
        .slice(0, Math.max(0, limit - 2))
        .map(({ track, score }) => sonicMatchJson(track, state, Math.min(1, Number((score / 7).toFixed(3)))));
      return subsonicOk({ sonicMatch: [sonicMatchJson(start, state, 1), ...middle, sonicMatchJson(stop, state, 1)] });
    }

    if (endpoint === "getRandomSongs") {
      const size = queryNumber(q.size, 10, 500);
      const genre = (q.genre ?? "").trim().toLowerCase();
      const fromYear = q.fromYear !== undefined ? Number(q.fromYear) : undefined;
      const toYear = q.toYear !== undefined ? Number(q.toYear) : undefined;
      const pool = tracks.filter((t) => {
        if (genre && (t.genre ?? "").toLowerCase() !== genre) return false;
        const year = yearOf(t.date);
        if (fromYear !== undefined && Number.isFinite(fromYear) && (year === undefined || year < fromYear)) return false;
        if (toYear !== undefined && Number.isFinite(toYear) && (year === undefined || year > toYear)) return false;
        return true;
      });
      for (let i = pool.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [pool[i], pool[j]] = [pool[j], pool[i]];
      }
      return subsonicOk({ randomSongs: { song: pool.slice(0, size).map((t) => songJson(t, state)) } });
    }

    if (endpoint === "getSimilarSongs" || endpoint === "getSimilarSongs2") {
      const seedId = q.id ?? "";
      let seeds: LibraryTrack[] = [];
      const excluded = new Set<string>();
      let found = false;
      const seedTrack = getLibraryTrack(deps.db, member.id, seedId);
      if (seedTrack) {
        found = true;
        seeds = [seedTrack];
        excluded.add(seedTrack.id);
      } else if (seedId.startsWith("al-") || seedId.startsWith("alb_")) {
        const candidate = seedId.startsWith("alb_") ? seedId.slice(4) : seedId.slice(3);
        const group = groupAlbums(tracks).find((g) => candidate === g.id || candidate.startsWith(g.id + "_"));
        if (group) {
          found = true;
          seeds = group.tracks;
          for (const track of group.tracks) excluded.add(track.id);
        }
      } else if (seedId.startsWith("ar-") || seedId.startsWith("art_")) {
        const candidate = seedId.startsWith("art_") ? seedId.slice(4) : seedId.slice(3);
        const names = new Set<string>();
        for (const track of tracks) {
          names.add(track.artist);
          names.add(track.albumArtist || track.artist);
        }
        const name = [...names].find((name) => artistId(name) === seedId || artistId(name) === candidate);
        if (name) {
          found = true;
          seeds = tracks.filter((t) => t.artist === name || t.albumArtist === name);
        }
      }
      if (!found) return subsonicError(70, "Requested data was not found");
      const limit = queryNumber(q.count, 50, 500);
      const scored = similarSongsFromSeeds(seeds, tracks, excluded)
        .slice(0, limit)
        .map((entry) => songJson(entry.track, state));
      const key = endpoint === "getSimilarSongs2" ? "similarSongs2" : "similarSongs";
      return subsonicOk({ [key]: { song: scored } });
    }

    return subsonicError(70, "Requested data was not found");
  });
}

function scoreSimilarTracks(seed: LibraryTrack, tracks: LibraryTrack[]): { track: LibraryTrack; score: number }[] {
  const seedYear = yearOf(seed.date);
  const seedGenre = (seed.genre ?? "").toLowerCase();
  return tracks
    .filter((t) => t.id !== seed.id)
    .map((t) => {
      let score = 0;
      if (t.artist === seed.artist || t.albumArtist === seed.albumArtist) score += 3;
      if (seedGenre && (t.genre ?? "").toLowerCase() === seedGenre) score += 2;
      if (albumId(t) === albumId(seed)) score += 1;
      const y = yearOf(t.date);
      if (seedYear !== undefined && y !== undefined && Math.abs(seedYear - y) <= 1) score += 1;
      return { track: t, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title));
}

function similarSongsFromSeeds(
  seeds: LibraryTrack[],
  tracks: LibraryTrack[],
  excluded: Set<string>,
): { track: LibraryTrack; score: number }[] {
  const seedArtists = new Set<string>();
  const seedGenres = new Set<string>();
  const seedYears = new Set<number>();
  for (const seed of seeds) {
    seedArtists.add(seed.artist);
    seedArtists.add(seed.albumArtist || seed.artist);
    if (seed.genre) seedGenres.add(seed.genre.toLowerCase());
    const year = yearOf(seed.date);
    if (year !== undefined) seedYears.add(year);
  }
  return tracks
    .filter((t) => !excluded.has(t.id))
    .map((t) => {
      let score = 0;
      if (seedArtists.has(t.artist) || seedArtists.has(t.albumArtist || t.artist)) score += 3;
      if (t.genre && seedGenres.has(t.genre.toLowerCase())) score += 2;
      const y = yearOf(t.date);
      if (y !== undefined && [...seedYears].some((seedYear) => Math.abs(seedYear - y) <= 1)) score += 1;
      return { track: t, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.track.title.localeCompare(b.track.title));
}

function sonicMatchJson(track: LibraryTrack, state: UserState, similarity: number): Record<string, unknown> {
  return { entry: songJson(track, state), similarity };
}

function streamDetails(track: LibraryTrack): Record<string, unknown> {
  const ext = track.ext.startsWith(".") ? track.ext.slice(1).toLowerCase() : track.ext.toLowerCase();
  const codec = ext === "m4a" || ext === "aac" ? "aac" : ext === "opus" ? "opus" : ext;
  return {
    audioBitdepth: null,
    audioBitrate: track.bitRate,
    audioChannels: track.channels,
    audioProfile: "",
    audioSamplerate: track.sampleRate,
    codec,
    container: ext,
    protocol: "http",
  };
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
  pl: { id: string; memberId: string; name: string; comment?: string; public?: boolean; createdAt: string; updatedAt: string },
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
    comment: pl.comment ?? "",
    public: pl.public !== false,
    readonly: false,
    duration,
    songCount: items.length,
    created: pl.createdAt,
    changed: pl.updatedAt,
  };
  if (playlistHasCover(db, pl.id)) json.coverArt = "pl-" + pl.id;
  if (includeSongs) json.entry = items.map((it) => songJson(it.track, state));
  return json;
}
