import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack, getLibraryTrack } from "../src/libraryCatalog.js";
import { registerSubsonic, createNavidromeSubsonicAuth } from "../src/portal/subsonic.js";

function setup(
  coverArt?: (memberId: string, trackId: string) => Promise<{ mime: string; data: Uint8Array } | null>,
  avatar?: (memberId: string) => Promise<{ mime: string; data: Uint8Array } | null>,
) {
  const db = openDb(":memory:");
  migrate(db);
  const alice = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
  const bob = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
  const base = {
    memberId: alice.id,
    artist: "Artist",
    albumArtist: "Artist",
    album: "Album",
    date: "2020-01-02",
    genre: "Pop",
    bitRate: 128,
    sampleRate: 44100,
    channels: 2,
    mimeType: "audio/mp4",
    ext: ".m4a",
    sizeBytes: 100,
    sha256: "a".repeat(64),
  };
  const t1 = createLibraryTrack(db, { ...base, id: "t1", title: "Song One", trackNo: 1, durationSec: 120, objectKey: "member/a/t1.m4a", lyrics: "[00:01.00]line one\n[00:02.50]line two" });
  const t2 = createLibraryTrack(db, { ...base, id: "t2", title: "Song Two", trackNo: 2, durationSec: 60, objectKey: "member/a/t2.m4a" });
  const other = createLibraryTrack(db, { ...base, id: "b1", memberId: bob.id, title: "Bob Song", objectKey: "member/b/b1.m4a" });
  const library = {
    stream: vi.fn(async (memberId: string, songId: string, range?: string) => {
      const track = getLibraryTrack(db, memberId, songId);
      if (!track) return null;
      const headers = new Headers({ "content-type": track.mimeType, "accept-ranges": "bytes" });
      if (range) {
        headers.set("content-range", "bytes 0-1/100");
        headers.set("content-length", "2");
        return new Response("au", { status: 206, headers });
      }
      headers.set("content-length", "100");
      return new Response("audio", { status: 200, headers });
    }),
  };
  const app = new Hono();
  const verify = vi.fn(async (input: { username: string; token?: string; salt?: string; password?: string }) =>
    (input.username === "alice" || input.username === "bob") && (input.token === "tok" || input.password === "pw"));
  registerSubsonic(app, {
    db, library, verifyCredentials: verify, setNavidromePassword: async () => {}, publicUrl: "https://example.test",
    ...(coverArt ? { coverArt } : {}),
    ...(avatar ? { avatar: { get: avatar } } : {}),
  });
  const q = (user: string, extra: Record<string, string> = {}) =>
    new URLSearchParams({ u: user, t: "tok", s: "salt", v: "1.16.1", c: "test", f: "json", ...extra }).toString();
  const getJson = async (endpoint: string, user = "alice", extra: Record<string, string> = {}) => {
    const res = await app.request(`/music/rest/${endpoint}.view?${q(user, extra)}`);
    expect(res.headers.get("content-type")).toContain("application/json");
    return (await res.json()) as { "subsonic-response": Record<string, any> };
  };
  return { db, alice, bob, t1, t2, other, library, app, verify, q, getJson };
}

describe("subsonic compatibility API", () => {
  it("authenticates with Navidrome credentials and serves system endpoints", async () => {
    const { app, getJson, verify } = setup();
    const ping = await getJson("ping");
    expect(ping["subsonic-response"]).toMatchObject({ status: "ok", version: "1.16.1", type: "navidrome" });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ username: "alice", token: "tok", salt: "salt" }));

    const license = await getJson("getLicense");
    expect(license["subsonic-response"].license).toEqual({ valid: true, email: null, licenseExpires: null, trialExpires: null });

    const user = await getJson("getUser", "alice", { username: "alice" });
    expect(user["subsonic-response"].user).toMatchObject({ username: "alice", scrobblingEnabled: true, folder: [1] });
    expect(user["subsonic-response"].user.streamRole).toBe(true);

    const folders = await getJson("getMusicFolders");
    expect(JSON.stringify(folders["subsonic-response"].musicFolders)).toContain("Nosvel");

    const genres = await getJson("getGenres");
    expect(genres["subsonic-response"].genres).toEqual({ genre: [{ value: "Pop", songCount: 2, albumCount: 1 }] });

    const radio = await getJson("getInternetRadioStations");
    expect(JSON.stringify(radio["subsonic-response"].internetRadioStations)).toContain("[]");

    const bad = await app.request(`/music/rest/ping.view?u=alice&t=bad&s=salt&v=1.16.1&c=t&f=json`);
    const badJson = (await bad.json()) as any;
    expect(badJson["subsonic-response"].status).toBe("failed");
    expect(badJson["subsonic-response"].error.code).toBe(40);

    const missing = (await (await app.request(`/music/rest/ping.view?t=tok&s=salt`)).json()) as any;
    expect(missing["subsonic-response"].error.code).toBe(10);
  });

  it("serves album lists, albums, songs, artists and search", async () => {
    const { getJson, t1 } = setup();
    const list = await getJson("getAlbumList2", "alice", { type: "alphabeticalByName", size: "10", offset: "0" });
    const keys = Object.keys(list["subsonic-response"]);
    expect(keys[keys.length - 1]).toBe("albumList2");
    const album = list["subsonic-response"].albumList2.album[0];
    expect(album).toMatchObject({ name: "Album", artist: "Artist", songCount: 2, duration: 180, year: 2020 });

    const detail = await getJson("getAlbum", "alice", { id: album.id });
    expect(detail["subsonic-response"].album.song.map((s: any) => s.id)).toEqual(["t1", "t2"]);
    expect(detail["subsonic-response"].album.song[0]).toMatchObject({
      title: "Song One", artist: "Artist", album: "Album", track: 1, duration: 120, suffix: "m4a", contentType: "audio/mp4", size: 100,
      bitRate: 128, samplingRate: 44100, channelCount: 2,
      genres: [{ name: "Pop" }],
    });

    const song = await getJson("getSong", "alice", { id: t1.id });
    expect(song["subsonic-response"].song.title).toBe("Song One");

    const artists = await getJson("getArtists");
    const index = artists["subsonic-response"].artists.index;
    expect(index[0].artist[0]).toMatchObject({ name: "Artist", albumCount: 1 });

    const artist = await getJson("getArtist", "alice", { id: index[0].artist[0].id });
    expect(artist["subsonic-response"].artist.album).toHaveLength(1);

    const search = await getJson("search3", "alice", { query: "two", songCount: "10", albumCount: "10", artistCount: "10" });
    expect(search["subsonic-response"].searchResult3.song.map((s: any) => s.id)).toEqual(["t2"]);

    const lyrics = await getJson("getLyricsBySongId", "alice", { id: t1.id });
    expect(lyrics["subsonic-response"].lyricsList.structuredLyrics[0].synced).toBe(true);
    expect(lyrics["subsonic-response"].lyricsList.structuredLyrics[0].line).toEqual([
      { start: 1000, value: "line one" }, { start: 2500, value: "line two" },
    ]);
  });

  it("streams only the authenticated member's tracks and preserves Range responses", async () => {
    const { app, q, getJson, library, alice, t1, other } = setup();
    const res = await app.request(`/music/rest/stream?${q("alice", { id: t1.id })}`, { headers: { range: "bytes=0-1" } });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 0-1/100");
    expect(await res.text()).toBe("au");
    expect(library.stream).toHaveBeenCalledWith(alice.id, t1.id, "bytes=0-1");

    const cross = await getJson("getSong", "alice", { id: other.id });
    expect(cross["subsonic-response"].status).toBe("failed");
    expect(cross["subsonic-response"].error.code).toBe(70);

    const crossStream = await app.request(`/music/rest/stream?${q("alice", { id: other.id })}`);
    const crossJson = (await crossStream.json()) as any;
    expect(crossJson["subsonic-response"].error.code).toBe(70);

    const full = await app.request(`/music/rest/stream.view?${q("alice", { id: t1.id })}`);
    expect(full.status).toBe(200);
    expect(await full.text()).toBe("audio");

    const bobSong = await getJson("getSong", "bob", { id: other.id });
    expect(bobSong["subsonic-response"].song.title).toBe("Bob Song");
  });

  it("persists stars and ratings per member", async () => {
    const { app, getJson } = setup();
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "test"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;
    expect((await req("star", [["id", "t1"]]))["subsonic-response"].status).toBe("ok");
    const starredSong = await getJson("getSong", "alice", { id: "t1" });
    expect(starredSong["subsonic-response"].song.starred).toBeTruthy();
    const album = (await getJson("getAlbumList2", "alice", { type: "alphabeticalByName" }))["subsonic-response"].albumList2.album[0];
    const artist = (await getJson("getArtists", "alice"))["subsonic-response"].artists.index[0].artist[0];
    expect((await req("star", [["albumId", album.id], ["artistId", artist.id]]))["subsonic-response"].status).toBe("ok");
    const starred = await req("getStarred2");
    expect(starred["subsonic-response"].starred2.song.map((s: any) => s.id)).toEqual(["t1"]);
    expect(starred["subsonic-response"].starred2.album.map((a: any) => a.id)).toEqual([album.id]);
    expect(starred["subsonic-response"].starred2.artist.map((a: any) => a.id)).toEqual([artist.id]);
    await req("unstar", [["id", "t1"], ["albumId", album.id], ["artistId", artist.id]]);
    expect((await getJson("getSong", "alice", { id: "t1" }))["subsonic-response"].song.starred).toBeUndefined();
    const unstarred = await req("getStarred2");
    expect(unstarred["subsonic-response"].starred2.song).toEqual([]);
    expect(unstarred["subsonic-response"].starred2.album).toEqual([]);
    expect(unstarred["subsonic-response"].starred2.artist).toEqual([]);
    await req("setRating", [["id", "t1"], ["rating", "4"]]);
    expect((await getJson("getSong", "alice", { id: "t1" }))["subsonic-response"].song.userRating).toBe(4);
    await req("setRating", [["id", "t1"], ["rating", "0"]]);
    expect((await getJson("getSong", "alice", { id: "t1" }))["subsonic-response"].song.userRating).toBeUndefined();
  });

  it("records play history and serves recent/frequent album lists", async () => {
    const { app, getJson } = setup();
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "test"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;
    await req("scrobble", [["id", "t1"], ["time", "1700000000000"], ["submission", "true"]]);
    await req("scrobble", [["id", "t1"], ["time", "1700001000000"], ["submission", "true"]]);
    await req("scrobble", [["id", "t1"], ["time", "1700002000000"], ["submission", "false"]]);
    expect((await getJson("getSong", "alice", { id: "t1" }))["subsonic-response"].song.playCount).toBe(2);
    const recent = await getJson("getAlbumList2", "alice", { type: "recent", size: "10", offset: "0" });
    expect(recent["subsonic-response"].albumList2.album[0].played).toContain("2023-11-14");
    const frequent = await getJson("getAlbumList2", "alice", { type: "frequent", size: "10", offset: "0" });
    expect(frequent["subsonic-response"].albumList2.album[0].playCount).toBe(2);
  });

  it("creates, lists, updates and deletes member playlists", async () => {
    const { app, getJson } = setup();
    const req = async (endpoint: string, pairs: [string, string][]) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "test"], ["f", "json"], ...pairs]).toString()}`)).json()) as any;
    const created = await req("createPlaylist", [["name", "Mix"], ["songId", "t1"], ["songId", "t2"]]);
    const pl = created["subsonic-response"].playlist;
    expect(pl).toMatchObject({ name: "Mix", songCount: 2, owner: "alice" });
    expect(pl.entry.map((s: any) => s.id).sort()).toEqual(["t1", "t2"]);
    const lists = await req("getPlaylists", []);
    expect(lists["subsonic-response"].playlists.playlist.map((x: any) => x.id)).toEqual([pl.id]);
    const detail = await getJson("getPlaylist", "alice", { id: pl.id });
    expect(detail["subsonic-response"].playlist.entry).toHaveLength(2);
    await req("updatePlaylist", [["playlistId", pl.id], ["name", "Mix2"], ["songIndexToRemove", "0"]]);
    const after = await getJson("getPlaylist", "alice", { id: pl.id });
    expect(after["subsonic-response"].playlist.name).toBe("Mix2");
    expect(after["subsonic-response"].playlist.songCount).toBe(1);
    const cross = await getJson("getPlaylist", "bob", { id: pl.id });
    expect(cross["subsonic-response"].error.code).toBe(70);
    await req("deletePlaylist", [["id", pl.id]]);
    const empty = await req("getPlaylists", []);
    expect(empty["subsonic-response"].playlists.playlist).toEqual([]);
  });

  it("serves cover art only to the owning member", async () => {
    const calls: string[] = [];
    const { app, q, getJson, alice, t1 } = setup(async (memberId, trackId) => {
      calls.push(`${memberId}:${trackId}`);
      return { mime: "image/jpeg", data: new Uint8Array([1, 2, 3]) };
    });
    const song = await getJson("getSong", "alice", { id: t1.id });
    const coverId = song["subsonic-response"].song.coverArt;
    expect(coverId).toMatch(/^alb_/);
    const res = await app.request(`/music/rest/getCoverArt.view?${q("alice", { id: coverId })}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("image/jpeg");
    expect(Array.from(new Uint8Array(await res.arrayBuffer()))).toEqual([1, 2, 3]);
    expect(calls[0]).toBe(`${alice.id}:${t1.id}`);
    const nativeRes = await app.request(`/music/rest/getCoverArt.view?${q("alice", { id: `al-${coverId}` })}`);
    expect(nativeRes.status).toBe(200);
    expect(nativeRes.headers.get("content-type")).toBe("image/jpeg");
    const cross = await app.request(`/music/rest/getCoverArt.view?${q("bob", { id: t1.id })}`);
    expect(cross.status).toBe(200);
    expect(cross.headers.get("content-type")).toBe("image/png");
    expect(calls.every((c) => c.startsWith(alice.id + ":"))).toBe(true);
  });

  it("supports bookmarks, play queue, radio stations, playback position and password change", async () => {
    const { app, getJson } = setup();
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "test"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;
    await req("createBookmark", [["id", "t1"], ["position", "1500"], ["comment", "resume"]]);
    const marks = await req("getBookmarks");
    expect(marks["subsonic-response"].bookmarks.bookmark[0]).toMatchObject({ position: 1500, comment: "resume", entry: { id: "t1" } });
    await req("deleteBookmark", [["id", "t1"]]);
    expect((await req("getBookmarks"))["subsonic-response"].bookmarks.bookmark).toEqual([]);

    await req("savePlayQueue", [["id", "t1"], ["id", "t2"], ["current", "t1"], ["position", "500"]]);
    const queue = (await req("getPlayQueue"))["subsonic-response"].playQueue;
    expect(queue).toMatchObject({ currentId: "t1", position: 500 });
    expect(queue.entry.map((s: any) => s.id)).toEqual(["t1", "t2"]);

    await req("createInternetRadioStation", [["name", "Test Radio"], ["streamUrl", "https://radio.example/stream"]]);
    const radios = await req("getInternetRadioStations");
    expect(radios["subsonic-response"].internetRadioStations.internetRadioStation[0].name).toBe("Test Radio");

    await req("reportPlayback", [["mediaId", "t1"], ["positionMs", "4000"], ["state", "paused"]]);
    expect((await getJson("getSong", "alice", { id: "t1" }))["subsonic-response"].song.bookmarkPosition).toBe(4);

    const pw = await req("changePassword", [["username", "alice"], ["password", "newpassword123"]]);
    expect(pw["subsonic-response"].status).toBe("ok");
    const badPw = await req("changePassword", [["username", "bob"], ["password", "newpassword123"]]);
    expect(badPw["subsonic-response"].error.code).toBe(70);
  });

  it("creates, updates and deletes metadata-only shares", async () => {
    const { app, getJson } = setup();
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "test"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;
    const created = await req("createShare", [["id", "t1"], ["description", "my share"]]);
    const share = created["subsonic-response"].shares.share[0];
    expect(share).toMatchObject({ description: "my share", username: "alice", visitCount: 0 });
    expect(share.url).toBe(`https://example.test/share/s/${share.id}`);
    expect(share.entry.map((s: any) => s.id)).toEqual(["t1"]);
    expect((await req("getShares"))["subsonic-response"].shares.share.map((x: any) => x.id)).toEqual([share.id]);
    expect((await req("updateShare", [["id", share.id], ["description", "renamed"]]))["subsonic-response"].status).toBe("ok");
    expect((await req("getShares"))["subsonic-response"].shares.share[0].description).toBe("renamed");
    await req("deleteShare", [["id", share.id]]);
    expect((await req("getShares"))["subsonic-response"].shares.share).toEqual([]);
    const podcasts = await req("getPodcasts");
    expect(podcasts["subsonic-response"].podcasts.channel).toEqual([]);
  });
});

describe("Navic client contract", () => {
  it("returns Subsonic polymorphic resources, chat, avatar and playlist covers", async () => {
    const { app, q, getJson, db, t1, alice } = setup(
      undefined,
      async (memberId) => memberId === alice.id ? { mime: "image/png", data: new Uint8Array([137, 80, 78, 71]) } : null,
    );
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "Navic"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;

    const song = await getJson("getSong", "alice", { id: t1.id });
    expect(song["subsonic-response"].song.mediaType).toBe("song");

    const share = (await req("createShare", [["id", t1.id], ["description", "navic share"]]))["subsonic-response"].shares.share[0];
    expect(share.entry[0].mediaType).toBe("song");

    await req("createBookmark", [["id", t1.id], ["position", "1234"]]);
    const marks = await req("getBookmarks");
    expect(marks["subsonic-response"].bookmarks.bookmark[0].entry.mediaType).toBe("song");

    await req("savePlayQueue", [["id", t1.id], ["current", t1.id], ["position", "500"]]);
    const queue = await req("getPlayQueue");
    expect(queue["subsonic-response"].playQueue.entry[0].mediaType).toBe("song");

    const emptyChat = await req("getChatMessages");
    expect(emptyChat["subsonic-response"].chatMessages).toEqual({ chatMessage: [] });
    const sent = await req("addChatMessage", [["message", "hello from Navic"]]);
    expect(sent["subsonic-response"].status).toBe("ok");
    const chat = await req("getChatMessages");
    expect(chat["subsonic-response"].chatMessages.chatMessage[0]).toMatchObject({
      username: "alice", message: "hello from Navic",
    });
    expect(typeof chat["subsonic-response"].chatMessages.chatMessage[0].time).toBe("number");

    const radio = await req("createInternetRadioStation", [["name", "Radio"], ["streamUrl", "https://radio.example/stream"]]);
    expect(radio["subsonic-response"].status).toBe("ok");
    const radios = await req("getInternetRadioStations");
    expect(radios["subsonic-response"].internetRadioStations.internetRadioStation[0]).toMatchObject({
      name: "Radio", coverArt: null,
    });

    const avatar = await app.request(`/music/rest/getAvatar.view?${q("alice", { username: "alice" })}`);
    expect(avatar.status).toBe(200);
    expect(avatar.headers.get("content-type")).toBe("image/png");
    expect(Array.from(new Uint8Array(await avatar.arrayBuffer()))).toEqual([137, 80, 78, 71]);

    const created = await req("createPlaylist", [["name", "Cover list"], ["songId", t1.id]]);
    const playlistId = created["subsonic-response"].playlist.id;
    const { setPlaylistCover } = await import("../src/playlists.js");
    expect(setPlaylistCover(db, alice.id, playlistId, "image/jpeg", new Uint8Array([1, 2, 3]))).toBe(true);
    const pl = await getJson("getPlaylist", "alice", { id: playlistId });
    expect(pl["subsonic-response"].playlist.coverArt).toBe("pl-" + playlistId);
    const cover = await app.request(`/music/rest/getCoverArt.view?${q("alice", { id: "pl-" + playlistId })}`);
    expect(cover.status).toBe(200);
    expect(cover.headers.get("content-type")).toBe("image/jpeg");
    expect(Array.from(new Uint8Array(await cover.arrayBuffer()))).toEqual([1, 2, 3]);

    await req("savePlayQueueByIndex", [["id", t1.id], ["currentIndex", "0"], ["position", "777"]]);
    const byIndex = await req("getPlayQueue");
    expect(byIndex["subsonic-response"].playQueue.currentId).toBe(t1.id);
    expect(byIndex["subsonic-response"].playQueue.position).toBe(777);
  });
});

describe("Navidrome Subsonic auth verifier", () => {
  it("validates token and password credentials via Navidrome ping and caches successes", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (input: string) => {
      calls.push(input);
      const ok = input.includes("u=alice") && (input.includes("t=good") || input.includes("p=secret"));
      return new Response(JSON.stringify({ "subsonic-response": { status: ok ? "ok" : "failed" } }), { status: 200 });
    });
    const verify = createNavidromeSubsonicAuth("http://navidrome:4533/music/", fetchMock as unknown as typeof fetch);
    expect(await verify({ username: "alice", token: "good", salt: "salt" })).toBe(true);
    expect(await verify({ username: "alice", token: "good", salt: "salt" })).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(calls[0]).toContain("http://navidrome:4533/music/rest/ping.view?");
    expect(calls[0]).toContain("f=json");
    expect(await verify({ username: "alice", token: "bad", salt: "salt" })).toBe(false);
    expect(await verify({ username: "alice", password: "secret" })).toBe(true);
    expect(await verify({ username: "alice" })).toBe(false);
    expect(await verify({ username: "alice", apiKey: "key" })).toBe(false);
  });
});

describe("Navic additional contract", () => {
  it("serves OpenSubsonic extensions, discovery, metadata, playlist details, now playing and expanded shares", async () => {
    const { app, getJson, t1, t2 } = setup();
    const base = [["u", "alice"], ["t", "tok"], ["s", "salt"], ["v", "1.16.1"], ["c", "Navic"], ["f", "json"]];
    const req = async (endpoint: string, pairs: [string, string][] = []) =>
      (await (await app.request(`/music/rest/${endpoint}.view?${new URLSearchParams([...base, ...pairs]).toString()}`)).json()) as any;

    const ping = await getJson("ping");
    expect(ping["subsonic-response"].openSubsonic).toBe(true);
    const extensions = await req("getOpenSubsonicExtensions");
    expect(extensions["subsonic-response"].openSubsonicExtensions).toEqual(expect.arrayContaining([
      { name: "playbackReport", versions: [1] },
      { name: "songLyrics", versions: [1] },
    ]));

    const random = await req("getRandomSongs", [["genre", "Pop"], ["fromYear", "2020"], ["toYear", "2020"], ["size", "10"]]);
    expect(random["subsonic-response"].randomSongs.song.map((s: any) => s.id).sort()).toEqual(["t1", "t2"]);
    const randomEmpty = await req("getRandomSongs", [["fromYear", "2021"]]);
    expect(randomEmpty["subsonic-response"].randomSongs.song).toEqual([]);

    const similar = await req("getSimilarSongs", [["id", "t1"], ["count", "5"]]);
    expect(similar["subsonic-response"].similarSongs.song.map((s: any) => s.id)).toContain("t2");

    const artists = await req("getArtists");
    const artistId = artists["subsonic-response"].artists.index[0].artist[0].id;
    const artistInfo = await req("getArtistInfo", [["id", artistId]]);
    expect(artistInfo["subsonic-response"].artistInfo.biography).toContain("Artist");
    expect(Array.isArray(artistInfo["subsonic-response"].artistInfo.similarArtist)).toBe(true);
    const artistInfo2 = await req("getArtistInfo2", [["id", artistId]]);
    expect(artistInfo2["subsonic-response"].artistInfo2.biography).toContain("Artist");
    expect(artistInfo2["subsonic-response"].artistInfo).toBeUndefined();
    const similar2 = await req("getSimilarSongs2", [["id", artistId], ["count", "5"]]);
    expect(similar2["subsonic-response"].similarSongs2.song.map((s: any) => s.id)).toEqual(expect.arrayContaining(["t1", "t2"]));
    expect(similar2["subsonic-response"].similarSongs).toBeUndefined();

    const albumList = await req("getAlbumList2", [["type", "alphabeticalByName"]]);
    const albumId = albumList["subsonic-response"].albumList2.album[0].id;
    const albumInfo = await req("getAlbumInfo", [["id", albumId]]);
    expect(albumInfo["subsonic-response"].albumInfo.notes).toContain("Album");

    const created = await req("createPlaylist", [["name", "Before"], ["songId", t1.id]]);
    const playlistId = created["subsonic-response"].playlist.id;
    await req("updatePlaylist", [["playlistId", playlistId], ["comment", "memo"], ["public", "false"]]);
    const detail = await getJson("getPlaylist", "alice", { id: playlistId });
    expect(detail["subsonic-response"].playlist).toMatchObject({ comment: "memo", public: false });
    const replaced = await req("createPlaylist", [["playlistId", playlistId], ["songId", t2.id]]);
    expect(replaced["subsonic-response"].playlist.entry.map((s: any) => s.id)).toEqual(["t2"]);
    const afterReplace = await getJson("getPlaylist", "alice", { id: playlistId });
    expect(afterReplace["subsonic-response"].playlist.entry.map((s: any) => s.id)).toEqual(["t2"]);

    await req("reportPlayback", [["mediaId", t1.id], ["mediaType", "song"], ["positionMs", "1000"], ["state", "playing"], ["playbackRate", "1"]]);
    const now = await req("getNowPlaying");
    const nowAlias = await req("nowPlaying");
    expect(nowAlias["subsonic-response"].nowPlaying.entry).toHaveLength(now["subsonic-response"].nowPlaying.entry.length);
    expect(now["subsonic-response"].nowPlaying.entry[0]).toMatchObject({ username: "alice", playerName: "Nosvel" });

    const captions = await req("getCaptions", [["id", t1.id], ["format", "vtt"]]);
    expect(captions["subsonic-response"].captions.caption).toEqual([]);

    const decision = await req("getTranscodeDecision", [["mediaId", t1.id], ["mediaType", "song"]]);
    expect(decision["subsonic-response"].transcodeDecision).toMatchObject({
      canDirectPlay: true, canTranscode: false, transcodeParams: null, transcodeStream: null,
    });
    expect(decision["subsonic-response"].transcodeDecision.sourceStream).toMatchObject({ codec: "aac", container: "m4a", protocol: "http" });
    const transcodeStream = await app.request(`/music/rest/getTranscodeStream.view?${new URLSearchParams([...base, ["mediaId", t1.id], ["mediaType", "song"], ["offset", "0"], ["transcodeParams", ""]]).toString()}`);
    expect(transcodeStream.status).toBe(200);
    expect(await transcodeStream.text()).toBe("audio");

    const sonic = await req("getSonicSimilarTracks", [["songId", t1.id], ["count", "5"]]);
    const sonicMatches = sonic["subsonic-response"].sonicMatch;
    expect(Array.isArray(sonicMatches)).toBe(true);
    expect(sonicMatches[0]).toMatchObject({ entry: { mediaType: "song" } });
    expect(typeof sonicMatches[0].similarity).toBe("number");
    const sonicPath = await req("findSonicPath", [["startSongId", t1.id], ["stopSongId", t2.id], ["count", "5"]]);
    expect(sonicPath["subsonic-response"].sonicMatch[0].entry.id).toBe(t1.id);
    expect(sonicPath["subsonic-response"].sonicMatch.at(-1).entry.id).toBe(t2.id);

    const albumShare = await req("createShare", [["id", albumId], ["description", "album"]]);
    expect(albumShare["subsonic-response"].shares.share[0].entry.map((s: any) => s.id).sort()).toEqual(["t1", "t2"]);
    const playlistShare = await req("createShare", [["id", playlistId], ["description", "playlist"]]);
    expect(playlistShare["subsonic-response"].shares.share[0].entry.map((s: any) => s.id)).toEqual(["t2"]);
    const artistShare = await req("createShare", [["id", artistId], ["description", "artist"]]);
    expect(artistShare["subsonic-response"].shares.share[0].entry.map((s: any) => s.id).sort()).toEqual(["t1", "t2"]);
  });
});
