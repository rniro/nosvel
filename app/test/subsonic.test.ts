import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack, getLibraryTrack } from "../src/libraryCatalog.js";
import { registerSubsonic, createNavidromeSubsonicAuth } from "../src/portal/subsonic.js";

function setup() {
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
    mimeType: "audio/mp4",
    ext: ".m4a",
    sizeBytes: 100,
    sha256: "a".repeat(64),
  };
  const t1 = createLibraryTrack(db, { ...base, id: "t1", title: "Song One", trackNo: 1, durationSec: 120, objectKey: "member/a/t1.m4a", lyrics: "[00:01]line one\nline two" });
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
  registerSubsonic(app, { db, library, verifyCredentials: verify });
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
    expect(ping["subsonic-response"]).toMatchObject({ status: "ok", version: "1.16.1", type: "nosvel" });
    expect(verify).toHaveBeenCalledWith(expect.objectContaining({ username: "alice", token: "tok", salt: "salt" }));

    const user = await getJson("getUser", "alice", { username: "alice" });
    expect(user["subsonic-response"].user).toMatchObject({ username: "alice", scrobblingEnabled: true, folder: [1] });
    expect(user["subsonic-response"].user.streamRole).toBe(true);

    const folders = await getJson("getMusicFolders");
    expect(JSON.stringify(folders["subsonic-response"].musicFolders)).toContain("Nosvel");

    const genres = await getJson("getGenres");
    expect(genres["subsonic-response"].genres).toEqual([{ value: "Pop", songCount: 2, albumCount: 1 }]);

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
    expect(lyrics["subsonic-response"].lyricsList.structuredLyrics[0].line).toEqual([
      { value: "[00:01]line one" }, { value: "line two" },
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