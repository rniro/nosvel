import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createInviteGuard } from "../src/guards.js";
import { createSessionSigner } from "../src/session.js";
import { createPortalApp } from "../src/portal.js";
import { createMemberLibrary } from "../src/memberLibrary.js";
import { issueStreamToken, verifyStreamToken } from "../src/streamToken.js";

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-isolation-")));
  const memberMusicRoot = join(root, "member");
  const m1Dir = join(memberMusicRoot, "m1", "music");
  const m2Dir = join(memberMusicRoot, "m2", "music");
  mkdirSync(m1Dir, { recursive: true });
  mkdirSync(m2Dir, { recursive: true });
  const s1 = join(m1Dir, "one.mp3");
  const s2 = join(m2Dir, "two.mp3");
  writeFileSync(s1, "audio-one");
  writeFileSync(s2, "audio-two");
  const db = openDb(":memory:");
  migrate(db);
  const m1 = createMember(db, { id: "m1", navidromeUserId: "nd-m1", username: "m1" });
  const m2 = createMember(db, { id: "m2", navidromeUserId: "nd-m2", username: "m2" });
  const sessions = createSessionSigner("isolation-secret");
  const navidrome = {
    listLibraries: vi.fn(async () => [
      { id: 1, path: "/music/member/m1/music" },
      { id: 2, path: "/music/member/m2/music" },
    ]),
    listAlbums: vi.fn(async () => [
      { id: "a1", libraryId: 1, name: "Album One", artist: "Artist One", songCount: 1 },
      { id: "a2", libraryId: 2, name: "Album Two", artist: "Artist Two", songCount: 1 },
    ]),
    listSongs: vi.fn(async () => [
      { id: "s1", libraryId: 1, title: "Song One", artist: "Artist One", album: "Album One", path: s1 },
      { id: "s2", libraryId: 2, title: "Song Two", artist: "Artist Two", album: "Album Two", path: s2 },
    ]),
    subsonicStreamUrl: vi.fn((songId: string) => `https://nd.test/rest/stream?${songId}`),
    startScan: vi.fn(async () => {}),
  };
  const library = createMemberLibrary(navidrome, memberMusicRoot);
  const app = createPortalApp({
    db,
    altcha: { challenge: vi.fn(async () => ({})), verify: vi.fn(async () => true) },
    guard: createInviteGuard({ db, maxMembers: 10, now: () => 1_000_000 }),
    sessions,
    countryOf: () => "JP",
    verifyPassword: vi.fn(async () => true),
    updateUsername: vi.fn(async () => {}),
    setPassword: vi.fn(async () => {}),
    library,
    issueStreamToken: (memberId: string, songId: string) => issueStreamToken("isolation-secret", memberId, songId),
    verifyStreamToken: (token: string) => verifyStreamToken("isolation-secret", token),
    publicUrl: "https://nosvel.test",
  } as any);
  return { root, db, m1, m2, sessions, app, s1, s2, library };
}

describe("tenant isolation routes", () => {
  it("shows only the logged-in member's library and song detail", async () => {
    const { root, m1, sessions, app } = setup();
    try {
      const cookie = `mc_session=${sessions.issue(m1.id)}`;
      const lib = await app.request("/share/library", { headers: { cookie } });
      expect(lib.status).toBe(200);
      const html = await lib.text();
      expect(html).toContain("Song One");
      expect(html).not.toContain("Song Two");
      expect((await app.request("/share/library/song/s2", { headers: { cookie } })).status).toBe(404);
      expect((await app.request("/share/library/song/s1", { headers: { cookie } })).status).toBe(200);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("blocks cross-tenant streams, forged stream tokens and deletion", async () => {
    const { root, m1, sessions, app, s2 } = setup();
    try {
      const cookie = `mc_session=${sessions.issue(m1.id)}`;
      expect((await app.request("/share/library/stream/s2", { headers: { cookie } })).status).toBe(404);
      const forged = issueStreamToken("isolation-secret", m1.id, "s2");
      expect((await app.request(`/share/library/stream/s2?token=${forged}`)).status).toBe(404);
      expect((await app.request(`/share/library/stream/s2?token=bad`)).status).toBe(403);
      const wrongSong = issueStreamToken("isolation-secret", m1.id, "s1");
      expect((await app.request(`/share/library/stream/s2?token=${wrongSong}`)).status).toBe(403);
      const del = await app.request("/share/library/delete", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie },
        body: "songId=s2",
      });
      expect(del.status).toBe(404);
      expect(existsSync(s2)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});