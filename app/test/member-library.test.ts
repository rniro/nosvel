import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createMemberLibrary } from "../src/memberLibrary.js";

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-member-library-")));
  const memberMusicRoot = join(root, "member");
  const memberDir = join(memberMusicRoot, "m1", "music");
  mkdirSync(memberDir, { recursive: true });
  const songPath = join(memberDir, "song.mp3");
  const lrcPath = join(memberDir, "song.lrc");
  writeFileSync(songPath, "audio");
  writeFileSync(lrcPath, "[00:00]lyrics");

  const navidrome = {
    listLibraries: vi.fn(async () => [
      { id: 1, path: "/music/member/m1/music" },
      { id: 2, path: "/music/member/m2/music" },
    ]),
    listAlbums: vi.fn(async () => [
      { id: "a1", libraryId: 1, name: "Album 1", artist: "Artist 1", songCount: 1 },
      { id: "a2", libraryId: 2, name: "Album 2", artist: "Artist 2" },
    ]),
    listSongs: vi.fn(async () => [
      { id: "s1", libraryId: 1, title: "Song 1", artist: "Artist 1", album: "Album 1", path: songPath, duration: 123 },
      { id: "s2", libraryId: 2, title: "Song 2", artist: "Artist 2", album: "Album 2", path: "/music/member/m2/music/other.mp3" },
    ]),
    subsonicStreamUrl: vi.fn((songId: string) => `https://nd.test/rest/stream?${songId}`),
    startScan: vi.fn(async () => {}),
  };
  return { root, songPath, lrcPath, navidrome, library: createMemberLibrary(navidrome, memberMusicRoot) };
}

describe("member library", () => {
  it("filters albums and songs to the member library and reads lyrics", async () => {
    const { root, navidrome, library } = setup();
    try {
      expect((await library.albums("m1")).map((a) => a.id)).toEqual(["a1"]);
      expect((await library.songs("m1")).map((s) => s.id)).toEqual(["s1"]);
      const song = await library.song("m1", "s1");
      expect(song).toMatchObject({ id: "s1", title: "Song 1", lyrics: "[00:00]lyrics", hasLyrics: true });
      expect(await library.song("m1", "s2")).toBeNull();
      expect(await library.albums("missing")).toEqual([]);
      expect(await library.songs("missing")).toEqual([]);
      expect(navidrome.listAlbums).toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("streams member songs as audio", async () => {
    const { root, navidrome, library } = setup();
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response("audio", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await library.stream("m1", "s1", "bytes=0-9");
      expect(res?.status).toBe(200);
      expect(navidrome.subsonicStreamUrl).toHaveBeenCalledWith("s1");
      expect(fetchMock.mock.calls[0][0]).toBe("https://nd.test/rest/stream?s1");
      expect(fetchMock.mock.calls[0][1]?.headers).toEqual({ range: "bytes=0-9" });
      expect(await library.stream("m1", "s2", undefined)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("deletes a member song and its lyrics then triggers a scan", async () => {
    const { root, songPath, lrcPath, navidrome, library } = setup();
    try {
      expect(await library.deleteSong("m1", "s1")).toBe(true);
      expect(existsSync(songPath)).toBe(false);
      expect(existsSync(lrcPath)).toBe(false);
      expect(navidrome.startScan).toHaveBeenCalledTimes(1);
      expect(await library.deleteSong("m1", "s1")).toBe(false);
      expect(await library.song("m2", "s1")).toBeNull();
      expect(await library.stream("m2", "s1", undefined)).toBeNull();
      expect(await library.deleteSong("m2", "s1")).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});