import { describe, it, expect } from "vitest";
import { analyzeLibraryQuality, fixTrackMetadata, isSwappedTitleArtist, primaryArtistName } from "../src/libraryQuality.js";

const base = {
  id: "t1",
  title: "Song",
  artist: "Artist",
  album: "Album",
  albumArtist: "Artist",
  date: "2024-01-01",
  genre: "J-Pop",
  trackNo: 1,
  hasArt: true,
  hasLyrics: true,
};

describe("library quality", () => {
  it("normalizes credit chains to primary artist", () => {
    expect(primaryArtistName("HIMEHINA, Gohgo, Soma Genda")).toBe("HIMEHINA");
    expect(primaryArtistName("KAF & Ayane Sakura")).toBe("KAF");
    expect(primaryArtistName("KAF， Harusaruhi")).toBe("KAF");
    expect(primaryArtistName("DECO*27, 初音ミク")).toBe("DECO*27");
    expect(primaryArtistName("Mrs. GREEN APPLE Covered by 可不")).toBe("Mrs. GREEN APPLE");
    expect(primaryArtistName("Mikito-P")).toBe("Mikito-P");
  });

  it("detects and fixes swapped title and artist", () => {
    const cases = [
      ["Kanaria", "【歌ってみた】KING", "KING", "Kanaria"],
      ["Eight", "【歌ってみた】とても素敵な六月でした", "とても素敵な六月でした", "Eight"],
      ["Mrs. GREEN APPLE Covered by 可不 & 内緒のピアス", "【歌ってみた】点描の唄 (feat. 井上苑子)", "点描の唄 (feat. 井上苑子)", "Mrs. GREEN APPLE"],
    ] as const;
    for (const [title, artist, fixedTitle, fixedArtist] of cases) {
      expect(isSwappedTitleArtist(title, artist)).toBe(true);
      const fixed = fixTrackMetadata({ ...base, title, artist, albumArtist: artist });
      expect(fixed.title).toBe(fixedTitle);
      expect(fixed.artist).toBe(fixedArtist);
      expect(fixed.albumArtist).toBe(fixedArtist);
    }
    expect(isSwappedTitleArtist("KING", "Kanaria")).toBe(false);
  });

  it("reports issues and auto-fix normalization", () => {
    const tracks = [
      { ...base, id: "a", title: "Same", artist: "Artist", albumArtist: "HIMEHINA, Gohgo" },
      { ...base, id: "b", title: " same ", artist: "ARTIST", trackNo: null, genre: "Other", date: "", hasArt: false, hasLyrics: false },
      { ...base, id: "c", title: "Different", artist: "KAF, Tsumiki", albumArtist: "KAF, Tsumiki" },
    ];
    const report = analyzeLibraryQuality(tracks);
    expect(report.counts.swapped_title_artist).toBe(0);
    expect(report.counts.credit_chain).toBe(2);
    expect(report.counts.album_artist_mismatch).toBe(2);
    expect(report.counts.missing_track_no).toBe(1);
    expect(report.counts.missing_genre).toBe(1);
    expect(report.counts.missing_date).toBe(1);
    expect(report.counts.missing_art).toBe(1);
    expect(report.counts.missing_lyrics).toBe(1);
    expect(report.counts.duplicate).toBe(2);
    const fixed = fixTrackMetadata(tracks[2]);
    expect(fixed.artist).toBe("KAF");
    expect(fixed.albumArtist).toBe("KAF");
  });
});
