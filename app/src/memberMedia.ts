import { rmSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "./navidrome.js";
import { getLicense } from "./licenses.js";
import { dirSizeBytes } from "./storage.js";

export const memberMediaRoot = (memberMusicRoot: string, memberId: string): string =>
  `${memberMusicRoot}/${memberId}`;

export const findMemberLibrary = async (
  navidrome: Pick<NavidromeAdmin, "listLibraries">,
  memberId: string,
) => {
  const suffix = `/member/${memberId}/music`;
  const libraries = await navidrome.listLibraries();
  return libraries.find((library) => library.path.endsWith(suffix))
    ?? null;
};

export const findMemberSong = async (
  navidrome: Pick<NavidromeAdmin, "listLibraries" | "listSongs">,
  memberId: string,
  songId: string,
) => {
  const library = await findMemberLibrary(navidrome, memberId);
  if (!library) return null;
  const songs = await navidrome.listSongs();
  return songs.find((song) => song.id === songId && song.libraryId === library.id) ?? null;
};

export const removeStaged = (dir: string): void => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {}
};

export const remainingMemberQuota = (
  db: DatabaseSync,
  memberMusicRoot: string,
  memberId: string,
): number | null => {
  const license = getLicense(db, memberId);
  return license
    ? Math.max(0, license.quotaBytes - dirSizeBytes(memberMediaRoot(memberMusicRoot, memberId)))
    : null;
};
