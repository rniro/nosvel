#!/usr/bin/env node
import { createHash, randomBytes } from "node:crypto";

const args = new Set(process.argv.slice(2));
const jsonMode = args.has("--json");
const writeMode = args.has("--write");
const baseUrl = (process.env.NAVIC_BASE_URL ?? "https://nosvel.example.com/music").replace(/\/+$/, "");
const username = process.env.NAVIC_USERNAME ?? process.env.NAVIC_USER ?? "";
const password = process.env.NAVIC_PASSWORD ?? process.env.NAVIC_PASS ?? "";

if (!username || !password) {
  console.error("usage: NAVIC_BASE_URL=https://host/music NAVIC_USERNAME=user NAVIC_PASSWORD=pass node scripts/navic-probe.mjs [--write] [--json]");
  process.exit(2);
}

const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail: typeof detail === "string" ? detail : JSON.stringify(detail) });
}
function getPath(obj, path) {
  return path.split(".").reduce((value, key) => (value == null ? undefined : value[key]), obj);
}
function assertPath(name, obj, path) {
  const value = getPath(obj, path);
  check(name, value !== undefined && value !== null, path);
  return value;
}
function assertArray(name, obj, path) {
  const value = assertPath(name, obj, path);
  if (value !== undefined) check(name + " is array", Array.isArray(value), typeof value);
  return Array.isArray(value) ? value : [];
}

const salt = randomBytes(6).toString("hex");
const token = createHash("md5").update(password + salt).digest("hex");
const baseParams = { u: username, t: token, s: salt, v: "1.16.1", c: "NavicProbe", f: "json" };

async function subsonic(endpoint, params = {}, binary = false) {
  const query = new URLSearchParams(baseParams);
  for (const [key, raw] of Object.entries(params)) {
    const values = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
    for (const value of values) query.append(key, String(value));
  }
  const res = await fetch(`${baseUrl}/rest/${endpoint}.view?${query.toString()}`, {
    headers: { "user-agent": "Nosvel-Navic-Probe/1.0" },
    signal: AbortSignal.timeout(15000),
  });
  if (binary) return { res, buffer: new Uint8Array(await res.arrayBuffer()) };
  const contentType = res.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    const text = await res.text();
    throw new Error(`${endpoint}: non-JSON HTTP ${res.status}: ${text.slice(0, 160)}`);
  }
  const raw = await res.json();
  const data = raw?.["subsonic-response"];
  if (!data) throw new Error(`${endpoint}: missing subsonic-response`);
  return { res, data };
}
function requireOk(name, data) {
  check(name + " status ok", data?.status === "ok", data?.status ?? "missing");
  if (data?.status !== "ok") check(name + " error", false, data?.error ?? "unknown");
  return data?.status === "ok";
}

let nativeToken = "";
async function nativeLogin() {
  const res = await fetch(`${baseUrl}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Nosvel-Navic-Probe/1.0" },
    body: JSON.stringify({ username, password }),
    signal: AbortSignal.timeout(15000),
  });
  check("native auth/login status", res.ok, `HTTP ${res.status}`);
  if (!res.ok) return "";
  const body = await res.json();
  check("native auth/login token", typeof body?.token === "string" && body.token.length > 0);
  return typeof body?.token === "string" ? body.token : "";
}
async function nativeJson(method, path, body) {
  const headers = { "x-nd-authorization": `Bearer ${nativeToken}`, "user-agent": "Nosvel-Navic-Probe/1.0" };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { res, json, text };
}

async function run() {
  const ping = await subsonic("ping");
  requireOk("ping", ping.data);
  check("ping type navidrome", String(ping.data.type ?? "").toLowerCase() === "navidrome", ping.data.type ?? "missing");
  check("ping openSubsonic flag", ping.data.openSubsonic === true, ping.data.openSubsonic);
  if (ping.data.openSubsonic) {
    const ext = await subsonic("getOpenSubsonicExtensions");
    const exts = ext.data.openSubsonicExtensions ?? [];
    check("OpenSubsonic playbackReport extension", Array.isArray(exts) && exts.some((e) => e.name === "playbackReport" && Array.isArray(e.versions) && e.versions.includes(1)), exts);
  }

  const lic = await subsonic("getLicense");
  requireOk("getLicense", lic.data);
  check("license fields", ["valid", "email", "licenseExpires", "trialExpires"].every((k) => k in (lic.data.license ?? {})), lic.data.license);

  const user = await subsonic("getUser", { username });
  requireOk("getUser", user.data);
  assertPath("getUser username", user.data.user, "username");

  const folders = await subsonic("getMusicFolders");
  requireOk("getMusicFolders", folders.data);
  const folderList = assertArray("musicFolders", folders.data, "musicFolders.musicFolder");
  check("music folder exists", folderList.length > 0, folderList.length);

  const indexes = await subsonic("getIndexes");
  requireOk("getIndexes", indexes.data);
  assertArray("indexes", indexes.data, "indexes.index");

  const artists = await subsonic("getArtists");
  requireOk("getArtists", artists.data);
  const artistIndexes = assertArray("artists", artists.data, "artists.index");
  check("artist indexes present", artistIndexes.length > 0, artistIndexes.length);

  const genres = await subsonic("getGenres");
  requireOk("getGenres", genres.data);
  const genreList = Array.isArray(genres.data.genres) ? genres.data.genres : genres.data.genres?.genre ?? [];
  check("genres array", Array.isArray(genreList), typeof genreList);

  const albums = await subsonic("getAlbumList2", { type: "alphabeticalByName", size: 1, offset: 0 });
  requireOk("getAlbumList2", albums.data);
  const albumList = assertArray("albumList2", albums.data, "albumList2.album");
  check("album exists", albumList.length > 0, albumList.length);
  const albumId = albumList[0]?.id ?? "";

  let songId = "";
  if (albumId) {
    const album = await subsonic("getAlbum", { id: albumId });
    requireOk("getAlbum", album.data);
    const songs = assertArray("getAlbum songs", album.data, "album.song");
    check("album songs exist", songs.length > 0, songs.length);
    songId = songs[0]?.id ?? "";
    if (songId) {
      check("album song mediaType", songs.every((s) => s.mediaType === "song"), songs[0]?.mediaType);
      const song = await subsonic("getSong", { id: songId });
      requireOk("getSong", song.data);
      assertPath("getSong id", song.data.song, "id");
      assertPath("getSong coverArt", song.data.song, "coverArt");

      const lyric = await subsonic("getLyricsBySongId", { id: songId });
      requireOk("getLyricsBySongId", lyric.data);
      assertArray("lyricsList", lyric.data, "lyricsList.structuredLyrics");

      const cover = await subsonic("getCoverArt", { id: song.data.song.coverArt }, true);
      check("getCoverArt binary", cover.res.ok && /^image\//.test(cover.res.headers.get("content-type") ?? ""), cover.res.status);

      const avatar = await subsonic("getAvatar", { username }, true);
      check("getAvatar binary", avatar.res.ok && /^image\//.test(avatar.res.headers.get("content-type") ?? ""), avatar.res.status);
    }
    const artistId = albumList[0]?.artistId;
    if (artistId) {
      const artist = await subsonic("getArtist", { id: artistId });
      requireOk("getArtist", artist.data);
      assertPath("getArtist name", artist.data.artist, "name");
      const info = await subsonic("getArtistInfo", { id: artistId });
      requireOk("getArtistInfo", info.data);
      const albumInfo = await subsonic("getAlbumInfo", { id: albumId });
      requireOk("getAlbumInfo", albumInfo.data);
    }
    const similar = await subsonic("getSimilarSongs", { id: songId, count: 5 });
    requireOk("getSimilarSongs", similar.data);

    if (songId) {
      const captions = await subsonic("getCaptions", { id: songId, format: "vtt" });
      requireOk("getCaptions", captions.data);
      assertArray("captions", captions.data, "captions.caption");

      const decision = await subsonic("getTranscodeDecision", { mediaId: songId, mediaType: "song" });
      requireOk("getTranscodeDecision", decision.data);
      check("transcodeDecision canDirectPlay", decision.data?.transcodeDecision?.canDirectPlay === true, decision.data?.transcodeDecision);

      const direct = await subsonic("getTranscodeStream", { mediaId: songId, mediaType: "song", offset: 0, transcodeParams: "" }, true);
      check("getTranscodeStream binary", direct.res.ok && /^(audio|application\/octet-stream)/.test(direct.res.headers.get("content-type") ?? ""), direct.res.status);

      const sonic = await subsonic("getSonicSimilarTracks", { songId, count: 3 });
      requireOk("getSonicSimilarTracks", sonic.data);
      const matches = assertArray("sonicMatch", sonic.data, "sonicMatch");
      if (matches.length) check("sonicMatch entry mediaType", matches.every((m) => m.entry?.mediaType === "song"), matches[0]);

      const secondSongId = songs[1]?.id ?? songId;
      const path = await subsonic("findSonicPath", { startSongId: songId, stopSongId: secondSongId, count: 5 });
      requireOk("findSonicPath", path.data);
      const pathMatches = assertArray("findSonicPath sonicMatch", path.data, "sonicMatch");
      check("findSonicPath endpoints", pathMatches[0]?.entry?.id === songId && pathMatches.at(-1)?.entry?.id === secondSongId, pathMatches.map((m) => m.entry?.id));
    }
  }

  const search = await subsonic("search3", { query: "", artistCount: 1, albumCount: 1, songCount: 1 });
  requireOk("search3", search.data);
  assertArray("search3 songs", search.data, "searchResult3.song");

  const starred = await subsonic("getStarred2");
  requireOk("getStarred2", starred.data);
  assertArray("starred2 songs", starred.data, "starred2.song");

  const random = await subsonic("getRandomSongs", { size: 1 });
  requireOk("getRandomSongs", random.data);
  assertArray("randomSongs", random.data, "randomSongs.song");

  const playlists = await subsonic("getPlaylists");
  requireOk("getPlaylists", playlists.data);
  const playlistList = assertArray("playlists", playlists.data, "playlists.playlist");
  if (playlistList[0]?.id) {
    const detail = await subsonic("getPlaylist", { id: playlistList[0].id });
    requireOk("getPlaylist", detail.data);
    ["id", "name", "songCount", "duration", "created", "changed"].forEach((key) => assertPath("getPlaylist " + key, detail.data.playlist, key));
  }

  const bookmarks = await subsonic("getBookmarks");
  requireOk("getBookmarks", bookmarks.data);
  const bookmarkList = assertArray("bookmarks", bookmarks.data, "bookmarks.bookmark");
  if (bookmarkList.length) check("bookmark entry mediaType", bookmarkList.every((b) => b.entry?.mediaType === "song"), bookmarkList[0]?.entry?.mediaType);

  const queue = await subsonic("getPlayQueue");
  requireOk("getPlayQueue", queue.data);
  const queueEntries = assertArray("playQueue entries", queue.data, "playQueue.entry");
  if (queueEntries.length) check("playQueue entry mediaType", queueEntries.every((e) => e.mediaType === "song"), queueEntries[0]?.mediaType);

  const shares = await subsonic("getShares");
  requireOk("getShares", shares.data);
  const shareList = assertArray("shares", shares.data, "shares.share");
  if (shareList.length) {
    check("share entries mediaType", shareList.every((sh) => (sh.entry ?? []).every((e) => typeof e.mediaType === "string")), shareList[0]);
  }

  const chat = await subsonic("getChatMessages");
  requireOk("getChatMessages", chat.data);
  assertArray("chatMessages", chat.data, "chatMessages.chatMessage");

  const radios = await subsonic("getInternetRadioStations");
  requireOk("getInternetRadioStations", radios.data);
  const radioList = assertArray("radio stations", radios.data, "internetRadioStations.internetRadioStation");
  if (radioList.length) check("radio coverArt key", radioList.every((r) => "coverArt" in r), radioList[0]);

  const scan = await subsonic("getScanStatus");
  requireOk("getScanStatus", scan.data);
  assertPath("scanStatus", scan.data.scanStatus, "scanning");

  // Navidrome native client path used by Navic when ping.type == navidrome.
  nativeToken = await nativeLogin();
  if (nativeToken) {
    const nativeSong = songId ? await nativeJson("GET", `/api/song/${encodeURIComponent(songId)}`) : null;
    if (nativeSong) {
      check("native /api/song/:id status", nativeSong.res.ok, `HTTP ${nativeSong.res.status}`);
      ["id", "path", "libraryPath"].forEach((key) => check("native song." + key, typeof nativeSong.json?.[key] === "string" && nativeSong.json[key].length > 0, nativeSong.json?.[key]));
    }
    if (albumId) {
      const filtered = await nativeJson("GET", `/api/song?_filters=${encodeURIComponent(JSON.stringify({ album_id: albumId }))}`);
      check("native /api/song _filters status", filtered.res.ok, `HTTP ${filtered.res.status}`);
      check("native /api/song _filters array", Array.isArray(filtered.json), typeof filtered.json);
      if (Array.isArray(filtered.json) && songId) {
        check("native filtered album song", filtered.json.some((s) => s.id === songId), filtered.json.length);
      }
    }
    const nativeLists = await nativeJson("GET", "/api/playlist");
    check("native /api/playlist status", nativeLists.res.ok, `HTTP ${nativeLists.res.status}`);
    check("native /api/playlist array", Array.isArray(nativeLists.json), typeof nativeLists.json);

    if (writeMode && songId) {
      const tempName = `Navic probe ${Date.now()}`;
      const created = await subsonic("createPlaylist", { name: tempName, songId });
      if (requireOk("createPlaylist (temp)", created.data) && created.data.playlist?.id) {
        const plId = created.data.playlist.id;
        const info = await nativeJson("GET", `/api/playlist/${encodeURIComponent(plId)}`);
        check("native temp playlist status", info.res.ok, `HTTP ${info.res.status}`);
        ["imageAbsent", "id", "name", "comment", "duration", "size", "songCount", "ownerName", "ownerId", "public", "path", "sync", "uploadedImage", "createdAt", "updatedAt"]
          .forEach((key) => check("native playlist." + key, info.json && key in info.json, info.json?.[key]));
        check("native temp imageAbsent true", info.json?.imageAbsent === true, info.json?.imageAbsent);

        const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
        const form = new FormData();
        form.append("image", new File([jpeg], "cover.jpg", { type: "image/jpeg" }));
        const upload = await fetch(`${baseUrl}/api/playlist/${encodeURIComponent(plId)}/image`, {
          method: "POST",
          headers: { "x-nd-authorization": `Bearer ${nativeToken}`, "user-agent": "Nosvel-Navic-Probe/1.0" },
          body: form,
          signal: AbortSignal.timeout(15000),
        });
        check("native upload playlist cover", upload.ok, `HTTP ${upload.status}`);
        const afterUpload = await nativeJson("GET", `/api/playlist/${encodeURIComponent(plId)}`);
        check("native playlist imageAbsent false after upload", afterUpload.json?.imageAbsent === false, afterUpload.json?.imageAbsent);
        const subPl = await subsonic("getPlaylist", { id: plId });
        const coverArt = subPl.data?.playlist?.coverArt;
        check("subsonic playlist coverArt", typeof coverArt === "string" && coverArt.startsWith("pl-"), coverArt);
        if (typeof coverArt === "string") {
          const cover = await subsonic("getCoverArt", { id: coverArt }, true);
          check("getCoverArt playlist cover", cover.res.ok && /^image\//.test(cover.res.headers.get("content-type") ?? ""), cover.res.status);
        }
        const delCover = await fetch(`${baseUrl}/api/playlist/${encodeURIComponent(plId)}/image`, {
          method: "DELETE",
          headers: { "x-nd-authorization": `Bearer ${nativeToken}`, "user-agent": "Nosvel-Navic-Probe/1.0" },
          signal: AbortSignal.timeout(15000),
        });
        check("native delete playlist cover", delCover.ok, `HTTP ${delCover.status}`);
        await subsonic("deletePlaylist", { id: plId });
      }

      const shareRes = await nativeJson("POST", "/api/share", { resourceIds: songId, description: "Navic probe temporary", downloadable: false });
      check("native createShare status", shareRes.res.ok, `HTTP ${shareRes.res.status}`);
      const shareId = shareRes.json?.id;
      check("native createShare id", typeof shareId === "string" && shareId.length > 0, shareId);
      if (typeof shareId === "string" && shareId) {
        const page = await fetch(`${baseUrl}/share/${encodeURIComponent(shareId)}`, { redirect: "manual", signal: AbortSignal.timeout(15000) });
        check("native share URL resolves", [200, 302, 303].includes(page.status), `HTTP ${page.status}`);
        await subsonic("deleteShare", { id: shareId });
      }
    }
  }

  const failures = checks.filter((c) => !c.ok);
  if (jsonMode) {
    console.log(JSON.stringify({ baseUrl, username, checks, failures }, null, 2));
  } else {
    for (const c of checks) console.log(`${c.ok ? "PASS" : "FAIL"} ${c.name}${c.ok ? "" : " :: " + c.detail}`);
    console.log(`\n${checks.length - failures.length}/${checks.length} passed; ${failures.length} failed`);
  }
  process.exitCode = failures.length ? 1 : 0;
}

run().catch((err) => {
  if (jsonMode) console.log(JSON.stringify({ baseUrl, username, checks, fatal: String(err?.stack ?? err) }, null, 2));
  else console.error("probe failed:", String(err?.stack ?? err));
  process.exitCode = 1;
});