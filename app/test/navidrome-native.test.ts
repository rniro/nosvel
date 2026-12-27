import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack } from "../src/libraryCatalog.js";
import { registerNavidromeNative, createNavidromeNativeAuth } from "../src/portal/navidromeNative.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const alice = createMember(db, { navidromeUserId: "nd-a", username: "alice" });
  const bob = createMember(db, { navidromeUserId: "nd-b", username: "bob" });
  const base = {
    memberId: alice.id, artist: "Artist", albumArtist: "Artist", album: "Album",
    date: "2020-01-02", genre: "Pop", mimeType: "audio/mp4", ext: ".m4a",
    sizeBytes: 100, sha256: "a".repeat(64),
  };
  const t1 = createLibraryTrack(db, { ...base, id: "t1", title: "Song One", trackNo: 1, durationSec: 120.5, objectKey: "member/a/t1.m4a" });
  const t2 = createLibraryTrack(db, { ...base, id: "t2", title: "Song Two", trackNo: 2, durationSec: 60, objectKey: "member/a/t2.m4a" });
  createLibraryTrack(db, { ...base, memberId: bob.id, id: "b1", title: "Bob Song", album: "Bob Album", objectKey: "member/b/b1.m4a" });
  const app = new Hono();
  registerNavidromeNative(app, {
    db,
    authenticate: async (token) => token === "tok-a" ? "alice" : token === "tok-b" ? "bob" : null,
  });
  const get = (path: string, token = "tok-a") => app.request(path, { headers: { "x-nd-authorization": `Bearer ${token}` } });
  return { db, alice, bob, t1, t2, app, get };
}

describe("Navidrome-compatible native API", () => {
  it("rejects missing or invalid auth", async () => {
    const { app } = setup();
    expect((await app.request("/music/api/album")).status).toBe(401);
    const bad = await app.request("/music/api/song", { headers: { "x-nd-authorization": "Bearer bad" } });
    expect(bad.status).toBe(401);
  });

  it("serves albums and songs scoped to the member with pagination and filtering", async () => {
    const { get, alice, t1 } = setup();
    const albumsRes = await get("/music/api/album?_start=0&_end=500&_sort=name&_order=ASC");
    expect(albumsRes.status).toBe(200);
    const albums = (await albumsRes.json()) as any[];
    expect(albums).toHaveLength(1);
    expect(albums[0]).toMatchObject({ name: "Album", albumArtist: "Artist", songCount: 2, duration: 181, size: 200, minYear: 2020, maxYear: 2020 });
    expect(albums[0].updatedAt).toBeUndefined();
    const albumId = albums[0].id;
    expect(albumId).toMatch(/^alb_/);

    const albumSongs = (await (await get(`/music/api/song?album_id=${albumId}&_start=0&_end=0&_sort=album&_order=ASC`)).json()) as any[];
    expect(albumSongs.map((s) => s.id)).toEqual(["t1", "t2"]);
    expect(albumSongs[0]).toMatchObject({ title: "Song One", album: "Album", albumId, path: "member/a/t1.m4a", hasCoverArt: false, trackNumber: 1, duration: 120.5, suffix: "m4a" });

    const single = (await (await get(`/music/api/song/${t1.id}`)).json()) as any;
    expect(single.albumArtistId).toBe(albums[0].albumArtistId);

    const paged = (await (await get("/music/api/song?_start=0&_end=1")).json()) as any[];
    expect(paged).toHaveLength(1);

    const bobAlbums = (await (await get("/music/api/album", "tok-b")).json()) as any[];
    expect(bobAlbums.map((a) => a.name)).toEqual(["Bob Album"]);
    const bobBobSongs = (await (await get(`/music/api/song?album_id=${albumId}`, "tok-b")).json()) as any[];
    expect(bobBobSongs).toEqual([]);
    const bobSingle = await get(`/music/api/song/${t1.id}`, "tok-b");
    expect(bobSingle.status).toBe(404);
    expect(alice.id).toBeTruthy();
  });
});

describe("Navidrome native token auth", () => {
  it("validates a JWT via Navidrome self user endpoint and caches success", async () => {
    const token = `${Buffer.from(JSON.stringify({ alg: "HS256" })).toString("base64url")}.${Buffer.from(JSON.stringify({ uid: "u1" })).toString("base64url")}.sig`;
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "http://navidrome:4533/music/api/user/u1" && init?.headers && (init.headers as Record<string, string>)["x-nd-authorization"] === `Bearer ${token}`) {
        return new Response(JSON.stringify({ id: "u1", userName: "alice" }), { status: 200 });
      }
      return new Response("{\"error\":\"denied\"}", { status: 401 });
    });
    const auth = createNavidromeNativeAuth("http://navidrome:4533/music/", fetchMock as unknown as typeof fetch);
    expect(await auth(token)).toBe("alice");
    expect(await auth(token)).toBe("alice");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const mismatch = createNavidromeNativeAuth("http://navidrome:4533/music", vi.fn(async () => new Response(JSON.stringify({ id: "other", userName: "bob" }))) as unknown as typeof fetch);
    expect(await mismatch(token)).toBeNull();
    expect(await auth("invalid")).toBeNull();
  });
});