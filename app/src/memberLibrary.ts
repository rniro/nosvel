import { resolve } from "node:path";
import type { NavidromeAdmin } from "./navidrome.js";
import { findMemberLibrary, findMemberSong, memberMediaRoot } from "./memberMedia.js";
import { safeExistingFile, safeReadText, safeUnlinkInside } from "./fsSafe.js";

type MemberLibraryNavidrome = Pick<
  NavidromeAdmin,
  "listLibraries" | "listAlbums" | "listSongs" | "subsonicStreamUrl" | "startScan"
>;

export function createMemberLibrary(navidrome: MemberLibraryNavidrome, memberMusicRoot: string) {
  const memberMusicDir = (memberId: string) => `${memberMediaRoot(memberMusicRoot, memberId)}/music`;

  return {
    albums: async (memberId: string) => {
      const lib = await findMemberLibrary(navidrome, memberId);
      if (!lib) return [];
      return (await navidrome.listAlbums()).filter((a) => a.libraryId === lib.id);
    },
    songs: async (memberId: string) => {
      const lib = await findMemberLibrary(navidrome, memberId);
      if (!lib) return [];
      return (await navidrome.listSongs()).filter((s) => s.libraryId === lib.id);
    },
    song: async (memberId: string, songId: string) => {
      const song = await findMemberSong(navidrome, memberId, songId);
      if (!song) return null;
      const root = memberMusicDir(memberId);
      const full = resolve(song.path.startsWith("/") ? song.path : "/music/" + song.path);
      if (!safeExistingFile(root, full)) return null;
      const lrc = full.replace(/\.[^/.]+$/, ".lrc");
      const lyrics = safeReadText(root, lrc, 200 * 1024);
      return { id: song.id, title: song.title, artist: song.artist, album: song.album, duration: song.duration, lyrics, hasLyrics: Boolean(lyrics) };
    },
    stream: async (memberId: string, songId: string, range?: string) => {
      const song = await findMemberSong(navidrome, memberId, songId);
      if (!song) return null;
      const url = navidrome.subsonicStreamUrl(song.id);
      return fetch(url, {
        headers: range ? { range } : {},
        signal: AbortSignal.timeout(30_000),
      });
    },
    deleteSong: async (memberId: string, songId: string) => {
      const song = await findMemberSong(navidrome, memberId, songId);
      if (!song || !song.path) return false;
      const root = memberMusicDir(memberId);
      const candidate = song.path.startsWith("/") ? song.path : "/music/" + song.path;
      if (!safeExistingFile(root, candidate)) return false;
      const ok = safeUnlinkInside(root, candidate);
      if (!ok) return false;
      try { safeUnlinkInside(root, candidate.replace(/\.[^/.]+$/, ".lrc")); } catch {}
      await navidrome.startScan().catch(() => {});
      return true;
    },
  };
}