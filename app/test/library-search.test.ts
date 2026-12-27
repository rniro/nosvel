import { describe, it, expect } from "vitest";
import { matchesSearch, normalizeLibrarySort, normalizeSearchText, searchTokens, sortLibraryAlbums, sortLibrarySongs } from "../src/librarySearch.js";

describe("library search", () => {
  it("normalizes width, case, katakana and whitespace", () => {
    expect(normalizeSearchText("  ＡＢＣ　カタカナ  ")).toBe("abc かたかな");
    expect(searchTokens("  ユズ   Artist  ")).toEqual(["ゆず", "artist"]);
    expect(matchesSearch(["ゆずの歌", "Artist"], ["ユズ", "artist"])).toBe(true);
    expect(matchesSearch(["ゆずの歌", "Artist"], ["ユズ", "other"])).toBe(false);
    expect(matchesSearch(["Anything"], [])).toBe(true);
  });

  it("sorts songs and albums stably", () => {
    const songs = [
      { title: "B", artist: "Z", album: "A", addedAt: "2026-01-01" },
      { title: "A", artist: "A", album: "B", addedAt: "2026-03-01" },
      { title: "C", artist: "M", album: "C", addedAt: "2026-02-01" },
    ];
    expect(sortLibrarySongs(songs, "title").map((s) => s.title)).toEqual(["A", "B", "C"]);
    expect(sortLibrarySongs(songs, "artist").map((s) => s.artist)).toEqual(["A", "M", "Z"]);
    expect(sortLibrarySongs(songs, "album").map((s) => s.album)).toEqual(["A", "B", "C"]);
    expect(sortLibrarySongs(songs, "newest").map((s) => s.title)).toEqual(["A", "C", "B"]);
    expect(sortLibrarySongs(songs, "default")).toEqual(songs);
    expect(normalizeLibrarySort("bogus")).toBe("default");
    const albums = [{ name: "B", artist: "Z" }, { name: "A", artist: "A" }];
    expect(sortLibraryAlbums(albums, "title").map((a) => a.name)).toEqual(["A", "B"]);
    expect(sortLibraryAlbums(albums, "artist").map((a) => a.artist)).toEqual(["A", "Z"]);
  });
});
