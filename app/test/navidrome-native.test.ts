import { describe, it, expect, vi } from "vitest";
import { Hono } from "hono";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack } from "../src/libraryCatalog.js";
import { addPlaylistItem, createPlaylist, getPlaylistCover } from "../src/playlists.js";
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

describe("Navidrome native Navic extensions", () => {
  it("supports filters, playlist fields/covers and native share creation", async () => {
    const { app, get, db, alice, t1 } = setup();
    const created = createPlaylist(db, alice.id, "Navic Mix");
    if (!created.ok) throw new Error(created.reason);
    expect(addPlaylistItem(db, alice.id, created.id, t1.id)).toBe(true);

    const single = (await (await get(`/music/api/song/${t1.id}`)).json()) as any;
    expect(single).toMatchObject({ path: "member/a/t1.m4a", libraryPath: "/music", mediaType: "song" });
    const filtered = (await (await get(
      "/music/api/song?_filters=" + encodeURIComponent(JSON.stringify({ album_id: single.albumId })),
    )).json()) as any[];
    expect(filtered.map((s) => s.id)).toEqual(["t1", "t2"]);

    const playlists = (await (await get("/music/api/playlist")).json()) as any[];
    expect(playlists).toEqual([expect.objectContaining({
      id: created.id, name: "Navic Mix", comment: "", songCount: 1, ownerId: alice.id,
      public: true, path: "", sync: false, uploadedImage: "", imageAbsent: true,
    })]);

    const form = new FormData();
    form.append("image", new File([new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3])], "cover.jpg", { type: "image/jpeg" }));
    const upload = await app.request(`/music/api/playlist/${created.id}/image`, {
      method: "POST",
      headers: { "x-nd-authorization": "Bearer tok-a" },
      body: form,
    });
    expect(upload.status).toBe(204);
    const withCover = (await (await get(`/music/api/playlist/${created.id}`)).json()) as any;
    expect(withCover.imageAbsent).toBe(false);
    expect(withCover.uploadedImage).toBeTruthy();
    expect(getPlaylistCover(db, alice.id, created.id)).toMatchObject({ mime: "image/jpeg" });

    const remove = await app.request(`/music/api/playlist/${created.id}/image`, {
      method: "DELETE",
      headers: { "x-nd-authorization": "Bearer tok-a" },
    });
    expect(remove.status).toBe(204);
    expect(((await (await get(`/music/api/playlist/${created.id}`)).json()) as any).imageAbsent).toBe(true);
    expect(getPlaylistCover(db, alice.id, created.id)).toBeNull();

    const shareRes = await app.request("/music/api/share", {
      method: "POST",
      headers: { "x-nd-authorization": "Bearer tok-a", "content-type": "application/json" },
      body: JSON.stringify({
        resourceIds: t1.id,
        description: "native share",
        downloadable: false,
        expiresAt: "2030-01-02T03:04:05Z",
      }),
    });
    expect(shareRes.status).toBe(200);
    const share = (await shareRes.json()) as { id: string };
    expect(share.id).toBeTruthy();
    const row = db.prepare("SELECT member_id, description, item_ids, expires_at FROM subsonic_shares WHERE id = ?")
      .get(share.id) as { member_id: string; description: string; item_ids: string; expires_at: string };
    expect(row).toMatchObject({
      member_id: alice.id, description: "native share", expires_at: "2030-01-02T03:04:05.000Z",
    });
    expect(JSON.parse(row.item_ids)).toEqual([t1.id]);
  });
});


describe("Navidrome native share expansion", () => {
  it("native shares expand playlists and albums into tracks", async () => {
    const { app, get, db, alice, t1, t2 } = setup();
    const created = createPlaylist(db, alice.id, "Share Mix");
    if (!created.ok) throw new Error(created.reason);
    for (const id of [t1.id, t2.id]) expect(addPlaylistItem(db, alice.id, created.id, id)).toBe(true);
    const res = await app.request("/music/api/share", {
      method: "POST",
      headers: { "x-nd-authorization": "Bearer tok-a", "content-type": "application/json" },
      body: JSON.stringify({ resourceIds: created.id, description: "playlist share" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { id: string };
    const row = db.prepare("SELECT item_ids FROM subsonic_shares WHERE id = ?").get(body.id) as { item_ids: string };
    expect(JSON.parse(row.item_ids).sort()).toEqual([t1.id, t2.id]);
    const list = (await (await get("/music/api/playlist")).json()) as any[];
    expect(list.find((p) => p.id === created.id)).toBeTruthy();
  });
});
