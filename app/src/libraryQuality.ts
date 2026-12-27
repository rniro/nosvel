import type { LibraryTrack } from "./libraryCatalog.js";

export type QualityIssueCode =
  | "swapped_title_artist"
  | "credit_chain"
  | "album_artist_mismatch"
  | "missing_track_no"
  | "missing_genre"
  | "missing_date"
  | "missing_art"
  | "missing_lyrics"
  | "duplicate";

export type QualityIssue = {
  code: QualityIssueCode;
  label: string;
  autoFixable: boolean;
};

export type QualityTrack = Pick<
  LibraryTrack,
  "id" | "title" | "artist" | "album" | "albumArtist" | "date" | "genre" | "trackNo" | "hasArt" | "hasLyrics"
>;

export type QualityTrackReport = {
  track: QualityTrack;
  issues: QualityIssue[];
};

export type QualityReport = {
  tracks: QualityTrackReport[];
  counts: Record<QualityIssueCode, number>;
  totalIssues: number;
};

export type TrackMetadata = {
  title: string;
  artist: string;
  album: string;
  albumArtist: string;
  date: string;
  genre: string;
  trackNo: number | null;
};

const ISSUE_META: Record<QualityIssueCode, Omit<QualityIssue, "code">> = {
  swapped_title_artist: { label: "曲名とアーティストが逆転", autoFixable: true },
  credit_chain: { label: "共演者表記が長い", autoFixable: true },
  album_artist_mismatch: { label: "アルバムアーティスト不一致", autoFixable: true },
  missing_track_no: { label: "トラック番号なし", autoFixable: false },
  missing_genre: { label: "ジャンル未設定", autoFixable: false },
  missing_date: { label: "日付なし", autoFixable: false },
  missing_art: { label: "カバーアートなし", autoFixable: false },
  missing_lyrics: { label: "歌詞なし", autoFixable: false },
  duplicate: { label: "重複候補", autoFixable: false },
};

const COVER_MARKER_RE = /【[^】]*(?:歌ってみた|cover|カバー|弾いてみた)[^】]*】|[[^]]*(?:歌ってみた|cover|カバー|弾いてみた)[^]]*]/i;
const BRACKET_RE = /【[^】]*】|[[^]]*]/;

export function primaryArtistName(value: string): string {
  const normalized = (value ?? "").normalize("NFKC").trim();
  if (!normalized) return "";
  let first = normalized.split(/\s*(?:,|，|、)\s*/)[0] ?? normalized;
  first = first.split(/\s+(?:&|feat\.?|ft\.?)\s+/i)[0] ?? first;
  first = first.replace(/\s+covered\s+by\s+.*$/i, "").trim();
  return first || normalized;
}

export function isSwappedTitleArtist(title: string, artist: string): boolean {
  const t = (title ?? "").trim();
  const a = (artist ?? "").trim();
  if (!t || !a) return false;
  if (COVER_MARKER_RE.test(a) && !COVER_MARKER_RE.test(t)) return true;
  if (BRACKET_RE.test(a) && !BRACKET_RE.test(t)) return true;
  if (/\bcovered\s+by\b/i.test(t) && BRACKET_RE.test(a)) return true;
  return false;
}

export function swapTitleArtist(title: string, artist: string): { title: string; artist: string } {
  const oldTitle = (title ?? "").trim();
  const oldArtist = (artist ?? "").trim();
  const nextTitle = oldArtist
    .replace(/^\s*(?:【[^】]*】|\[[^\]]*\])\s*/u, "")
    .replace(/\s*[\/／]\s*(?:cover|歌ってみた).*$/i, "")
    .trim();
  const nextArtist = oldTitle
    .replace(/\s+covered\s+by\s+.*$/i, "")
    .trim();
  return {
    title: nextTitle || oldTitle,
    artist: nextArtist || oldArtist,
  };
}

export function fixTrackMetadata(track: Pick<QualityTrack, "title" | "artist" | "album" | "albumArtist" | "date" | "genre" | "trackNo">): TrackMetadata {
  let title = (track.title ?? "").trim();
  let artist = (track.artist ?? "").trim();
  if (isSwappedTitleArtist(title, artist)) {
    const swapped = swapTitleArtist(title, artist);
    title = swapped.title;
    artist = swapped.artist;
  }
  artist = primaryArtistName(artist) || artist;
  const albumArtist = primaryArtistName(artist) || artist;
  const album = (track.album ?? "").trim() || "YouTube Singles";
  const date = (track.date ?? "").trim();
  const genre = (track.genre ?? "").trim() || "Other";
  const trackNo = typeof track.trackNo === "number" && Number.isFinite(track.trackNo) && track.trackNo > 0
    ? Math.trunc(track.trackNo)
    : null;
  return { title, artist, album, albumArtist, date, genre, trackNo };
}

function duplicateKey(track: Pick<QualityTrack, "title" | "artist">): string {
  const norm = (value: string) => (value ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
  return norm(track.title) + "\u0000" + norm(track.artist);
}

export function analyzeLibraryQuality(tracks: QualityTrack[]): QualityReport {
  const counts = Object.fromEntries(Object.keys(ISSUE_META).map((k) => [k, 0])) as Record<QualityIssueCode, number>;
  const dupCounts = new Map<string, number>();
  for (const track of tracks) {
    const key = duplicateKey(track);
    if (key !== "\u0000") dupCounts.set(key, (dupCounts.get(key) ?? 0) + 1);
  }
  const reports: QualityTrackReport[] = tracks.map((track) => {
    const codes: QualityIssueCode[] = [];
    if (isSwappedTitleArtist(track.title, track.artist)) codes.push("swapped_title_artist");
    if (primaryArtistName(track.artist) !== (track.artist ?? "").trim()
      || primaryArtistName(track.albumArtist) !== (track.albumArtist ?? "").trim()) codes.push("credit_chain");
    if (primaryArtistName(track.albumArtist) !== primaryArtistName(track.artist)
      && !isSwappedTitleArtist(track.title, track.artist)) codes.push("album_artist_mismatch");
    if (track.trackNo === null || track.trackNo === undefined) codes.push("missing_track_no");
    if (!(track.genre ?? "").trim() || (track.genre ?? "").trim() === "Other") codes.push("missing_genre");
    if (!(track.date ?? "").trim()) codes.push("missing_date");
    if (!track.hasArt) codes.push("missing_art");
    if (!track.hasLyrics) codes.push("missing_lyrics");
    const key = duplicateKey(track);
    if (key !== "\u0000" && (dupCounts.get(key) ?? 0) > 1) codes.push("duplicate");
    for (const code of codes) counts[code]++;
    return {
      track,
      issues: codes.map((code) => ({ code, ...ISSUE_META[code] })),
    };
  });
  return {
    tracks: reports,
    counts,
    totalIssues: reports.reduce((sum, report) => sum + report.issues.length, 0),
  };
}

export const QUALITY_ISSUE_LABELS: Record<QualityIssueCode, string> = Object.fromEntries(
  Object.entries(ISSUE_META).map(([code, meta]) => [code, meta.label]),
) as Record<QualityIssueCode, string>;
