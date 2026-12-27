import { describe, it, expect, vi, beforeEach } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack, getLibraryTrack } from "../src/libraryCatalog.js";
import { createInviteGuard } from "../src/guards.js";
import { createSessionSigner } from "../src/session.js";
import { createPortalApp } from "../src/portal.js";
import { addPlaylistItem, createPlaylist, getPlaylist, listPlaylistItems, movePlaylistItem, playlistHasCover } from "../src/playlists.js";

const { fetchPodcastFeedMock, safeFetchBytesMock } = vi.hoisted(() => ({
  fetchPodcastFeedMock: vi.fn(),
  safeFetchBytesMock: vi.fn(),
}));
vi.mock("../src/podcasts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/podcasts.js")>();
  return { ...actual, fetchPodcastFeed: fetchPodcastFeedMock, safeFetchBytes: safeFetchBytesMock };
});

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDb(":memory:");
  migrate(db);
  const admin = createMember(db, { navidromeUserId: "nd-admin", username: "admin" });
  const sessions = createSessionSigner("test-secret");
  const deps = {
    db,
    altcha: { challenge: vi.fn(async () => ({ test: true })), verify: vi.fn(async () => true) },
    guard: createInviteGuard({ db, maxMembers: 10, now: () => 1_000_000 }),
    sessions,
    countryOf: () => "JP",
    verifyPassword: vi.fn(async () => true),
    updateUsername: vi.fn(async () => {}),
    setPassword: vi.fn(async () => {}),
    reportError: vi.fn(),
    notifyMember: vi.fn(async () => {}),
    publicUrl: "https://example.test",
    ingestPodcast: vi.fn(async () => ({ trackId: "pod-track-1" })),
    ...overrides,
  };
  const app = createPortalApp(deps as any);
  const cookie = `mc_session=${sessions.issue(admin.id)}`;
  return { db, admin, deps, app, cookie };
}

function track(db: any, memberId: string, id: string, title: string, extra: Record<string, unknown> = {}) {
  return createLibraryTrack(db, {
    id, memberId, title, artist: "Artist", album: "Album", albumArtist: "Artist",
    genre: "J-Pop", trackNo: 1, hasArt: true, hasLyrics: true, lyrics: "[00:01.00]line",
    ext: ".m4a", mimeType: "audio/mp4", objectKey: `member/${memberId}/${id}.m4a`,
    sizeBytes: 100, sha256: "a".repeat(64), ...extra,
  });
}

beforeEach(() => {
  fetchPodcastFeedMock.mockReset();
  safeFetchBytesMock.mockReset();
});

describe("web favorites, ratings and history", () => {
  it("stars, rates, records plays and lists them on favorites page", async () => {
    let db: any;
    let admin: any;
    const library = {
      albums: vi.fn(async () => []),
      songs: vi.fn(async () => []),
      song: vi.fn(async (_memberId: string, id: string) => {
        const t = getLibraryTrack(db, admin.id, id);
        return t ? { id: t.id, title: t.title, artist: t.artist, album: t.album, genre: t.genre, lyrics: t.lyrics, hasLyrics: t.hasLyrics } : null;
      }),
      stream: vi.fn(async () => new Response("audio")),
    };
    const ctx = setup({ library });
    db = ctx.db; admin = ctx.admin;
    const { app, cookie } = ctx;
    const t = track(db, admin.id, "t1", "Star Song");
    const star = await app.request(`/share/library/song/${t.id}/star`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "action=star" });
    expect(star.status).toBe(303);
    const rate = await app.request(`/share/library/song/${t.id}/rating`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "rating=4" });
    expect(rate.status).toBe(303);
    const play = await app.request(`/share/library/song/${t.id}/play`, { method: "POST", headers: { cookie } });
    expect(play.status).toBe(200);
    const page = await (await app.request("/share/favorites", { headers: { cookie } })).text();
    expect(page).toContain("Star Song");
    expect(page).toContain("評価 4 / 5");
    expect(page).toContain("再生履歴");
    const detail = await (await app.request(`/share/library/song/${t.id}`, { headers: { cookie } })).text();
    expect(detail).toContain('data-track-id="' + t.id + '"');
    expect(detail).toContain("お気に入りから外す");
    const unstar = await app.request(`/share/library/song/${t.id}/star`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "action=unstar" });
    expect(unstar.status).toBe(303);
    expect((db.prepare("SELECT COUNT(*) n FROM subsonic_stars WHERE member_id=?").get(admin.id) as { n: number }).n).toBe(0);
  });
});

describe("web library search and sort", () => {
  it("matches normalized multi-term queries and sorts songs", async () => {
    const songs = [
      { id: "a", title: "ゆずの歌", artist: "Artist", album: "Album" },
      { id: "b", title: "Alpha", artist: "Another", album: "Beta" },
      { id: "c", title: "Zeta", artist: "Artist", album: "Album" },
    ];
    const { app, cookie } = setup({ library: { albums: vi.fn(async () => []), songs: vi.fn(async () => songs) } });
    const hit = await app.request("/share/library?q=" + encodeURIComponent("ユズ Artist"), { headers: { cookie } });
    expect(hit.status).toBe(200);
    const hitHtml = await hit.text();
    expect(hitHtml).toContain("ゆずの歌");
    expect(hitHtml).not.toContain("Zeta");
    const sorted = await (await app.request("/share/library?sort=title", { headers: { cookie } })).text();
    expect(sorted.indexOf("Alpha")).toBeLessThan(sorted.indexOf("Zeta"));
  });
});

describe("web share management", () => {
  it("creates, updates, views and deletes metadata-only shares", async () => {
    const { app, db, admin, cookie } = setup();
    const t1 = track(db, admin.id, "t1", "Song One");
    const t2 = track(db, admin.id, "t2", "Song Two");
    const form = new URLSearchParams();
    form.append("trackId", t1.id); form.append("trackId", t2.id);
    form.set("description", "My Share"); form.set("expiresIn", "7");
    const created = await app.request("/share/shares/create", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: form.toString() });
    expect(created.status).toBe(303);
    const row = db.prepare("SELECT id, description, item_ids, expires_at FROM subsonic_shares WHERE member_id = ?").get(admin.id) as any;
    expect(row.description).toBe("My Share");
    expect(JSON.parse(row.item_ids).sort()).toEqual([t1.id, t2.id].sort());
    expect(row.expires_at).toBeTruthy();
    const list = await (await app.request("/share/shares", { headers: { cookie } })).text();
    expect(list).toContain("My Share");
    const updated = await app.request(`/share/shares/${row.id}/update`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "description=Renamed&expiresIn=0" });
    expect(updated.status).toBe(303);
    expect((db.prepare("SELECT description, expires_at FROM subsonic_shares WHERE id = ?").get(row.id) as any)).toMatchObject({ description: "Renamed", expires_at: null });
    const pub = await app.request(`/share/s/${row.id}`);
    expect(pub.status).toBe(200);
    const pubHtml = await pub.text();
    expect(pubHtml).toContain("Song One");
    expect(pubHtml).not.toContain(t1.objectKey);
    const del = await app.request(`/share/shares/${row.id}/delete`, { method: "POST", headers: { cookie } });
    expect(del.status).toBe(303);
    expect((await app.request(`/share/s/${row.id}`)).status).toBe(404);
  });
});

describe("web playlist order and cover", () => {
  it("moves items and uploads a cover image", async () => {
    const { app, db, admin, cookie } = setup();
    const t1 = track(db, admin.id, "t1", "One");
    const t2 = track(db, admin.id, "t2", "Two");
    const pl = createPlaylist(db, admin.id, "Order");
    expect(pl.ok).toBe(true);
    if (!pl.ok) return;
    expect(addPlaylistItem(db, admin.id, pl.id, t1.id)).toBe(true);
    expect(addPlaylistItem(db, admin.id, pl.id, t2.id)).toBe(true);
    const item2 = listPlaylistItems(db, pl.id).find((i) => i.trackId === t2.id)!;
    expect(movePlaylistItem(db, admin.id, pl.id, item2.id, "up")).toBe(true);
    expect(listPlaylistItems(db, pl.id).map((i) => i.trackId)).toEqual([t2.id, t1.id]);
    const moved = await app.request(`/share/lists/${pl.id}/move`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: `itemId=${item2.id}&direction=down` });
    expect(moved.status).toBe(303);
    expect(listPlaylistItems(db, pl.id).map((i) => i.trackId)).toEqual([t1.id, t2.id]);
    const form = new FormData();
    form.append("cover", new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])], "cover.png", { type: "image/png" }));
    const uploaded = await app.request(`/share/lists/${pl.id}/cover`, { method: "POST", headers: { cookie }, body: form });
    expect(uploaded.status).toBe(303);
    expect(playlistHasCover(db, pl.id)).toBe(true);
    const cover = await app.request(`/share/lists/${pl.id}/cover`, { headers: { cookie } });
    expect(cover.status).toBe(200);
    expect(cover.headers.get("content-type")).toBe("image/png");
    expect(listPlaylistItems(db, pl.id)).toHaveLength(2);
    const removed = await app.request(`/share/lists/${pl.id}/cover/delete`, { method: "POST", headers: { cookie } });
    expect(removed.status).toBe(303);
    expect(playlistHasCover(db, pl.id)).toBe(false);
    expect(getPlaylist(db, pl.id)?.name).toBe("Order");
  });
});

describe("web podcast management", () => {
  it("adds a feed, lists episodes, downloads and deletes an episode/feed", async () => {
    const feed = {
      title: "Test Podcast",
      description: "Feed desc",
      imageUrl: "https://img.example/cover.jpg",
      episodes: [{ guid: "ep1", title: "Episode One", description: "First", enclosureUrl: "https://audio.example/ep1.mp3", publishedAt: "2026-01-02T00:00:00.000Z", durationSec: 125 }],
    };
    fetchPodcastFeedMock.mockResolvedValue({ feed });
    safeFetchBytesMock.mockResolvedValue({ bytes: new Uint8Array([1, 2, 3]), contentType: "audio/mpeg" });
    const { app, db, admin, deps, cookie } = setup();
    const added = await app.request("/share/podcasts/add", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "url=" + encodeURIComponent("https://example.com/feed.xml") });
    expect(added.status).toBe(303);
    const channel = db.prepare("SELECT id FROM podcast_channels WHERE member_id = ?").get(admin.id) as { id: string };
    expect(channel.id).toBeTruthy();
    const episode = db.prepare("SELECT id FROM podcast_episodes WHERE channel_id = ?").get(channel.id) as { id: string };
    const page = await (await app.request("/share/podcasts", { headers: { cookie } })).text();
    expect(page).toContain("Test Podcast");
    expect(page).toContain("Episode One");
    const downloaded = await app.request(`/share/podcasts/episode/${episode.id}/download`, { method: "POST", headers: { cookie } });
    expect(downloaded.status).toBe(303);
    expect(deps.ingestPodcast).toHaveBeenCalledWith(admin.id, "Episode One.mp3", expect.any(Uint8Array));
    expect((db.prepare("SELECT stream_id, status FROM podcast_episodes WHERE id = ?").get(episode.id) as any)).toMatchObject({ stream_id: "pod-track-1", status: "completed" });
    const afterDownload = await (await app.request("/share/podcasts", { headers: { cookie } })).text();
    expect(afterDownload).toContain("/share/library/stream/pod-track-1");
    const removedEp = await app.request(`/share/podcasts/episode/${episode.id}/delete`, { method: "POST", headers: { cookie } });
    expect(removedEp.status).toBe(303);
    expect((db.prepare("SELECT stream_id FROM podcast_episodes WHERE id = ?").get(episode.id) as any).stream_id).toBeNull();
    const del = await app.request(`/share/podcasts/${channel.id}/delete`, { method: "POST", headers: { cookie } });
    expect(del.status).toBe(303);
    expect((db.prepare("SELECT COUNT(*) n FROM podcast_channels WHERE id = ?").get(channel.id) as any).n).toBe(0);
  });
});
