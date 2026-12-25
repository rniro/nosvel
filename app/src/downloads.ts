import type { Candidate } from "./ytdlp.js";
export type { Candidate } from "./ytdlp.js";
import type { TrackResult } from "./pipeline.js";
import { isYoutubeUrl } from "./ytdlp.js";
export type { TrackResult } from "./pipeline.js";

export const PENDING_TTL_MS = 10 * 60 * 1000;

export type PendingEntry = { query: string; candidates: Candidate[]; expiresAt: number };
export type PendingStore = {
  set(contactId: string, query: string, candidates: Candidate[]): void;
  get(contactId: string): PendingEntry | null;
  clear(contactId: string): void;
};

export function createPendingStore(now: () => number = () => Date.now()): PendingStore {
  const map = new Map<string, PendingEntry>();
  return {
    set(contactId, query, candidates) {
      map.set(contactId, { query, candidates, expiresAt: now() + PENDING_TTL_MS });
    },
    get(contactId) {
      const p = map.get(contactId);
      if (!p) return null;
      if (p.expiresAt <= now()) {
        map.delete(contactId);
        return null;
      }
      return p;
    },
    clear(contactId) {
      map.delete(contactId);
    },
  };
}

export type DownloadContext = {
  search(query: string): Promise<Candidate[]>;
  download(url: string, memberId: string, opts?: { playlist?: boolean }, uploader?: string): Promise<TrackResult[]>;
  remainingBytes(memberId: string): Promise<number>;
  pending: PendingStore;
};

export function formatTime(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function formatCandidates(cands: Candidate[]): string {
  return cands.map((c, i) => `${i + 1}. ${c.title} — ${c.uploader} (${formatTime(c.durationSec)})`).join("\n");
}

export function parseSelection(text: string, count: number): number[] | null {
  const nums = text.split(",").map((s) => Number(s.trim()));
  if (!nums.length || nums.some((n) => !Number.isInteger(n) || n < 1 || n > count)) return null;
  return [...new Set(nums.map((n) => n - 1))];
}

function formatSize(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(2)}GB` : `${Math.max(0, Math.round(bytes / 1024 ** 2))}MB`;
}

export function formatTracks(tracks: TrackResult[]): string {
  const lines = tracks.map((t) =>
    `- ${t.artist} - ${t.title} / ${t.album}（ジャケット: ${t.hasArt ? "あり" : "なし"}、歌詞: ${t.hasLyrics ? "あり" : "なし"}）`,
  );
  return `取得しました: ${tracks.length} 曲\n${lines.join("\n")}`;
}

const QUOTA_FULL = "容量の上限に達しました。不要な曲を削除してから再度お試しください";
const USAGE = "使い方: /dl <検索ワード> → 候補表示 → /dl <番号> で取得。 /dl url <URL> で直接取得（プレイリストは /dl playlist <URL>）";

export async function handleDownloadCommand(
  dl: DownloadContext,
  memberId: string,
  contactId: string,
  text: string,
): Promise<string> {
  const arg = text.slice("/dl".length).trim();
  if (!arg) return USAGE;

  let url: string | null = null;
  let playlist = false;
  if (arg.startsWith("url ") || arg.startsWith("playlist ")) {
    playlist = arg.startsWith("playlist ");
    const rest = arg.slice(arg.indexOf(" ") + 1).trim();
    url = rest.startsWith("url ") ? rest.slice(4).trim() : rest;
    if (!/^https?:\/\//.test(url)) return "URL が不正です";
    if (!isYoutubeUrl(url)) return "YouTube の URL を指定してください";
    if (url.includes("list=")) playlist = true;
  } else if (/^\d+(,\d+)*$/.test(arg) && dl.pending.get(contactId)) {
    const pending = dl.pending.get(contactId)!;
    const idx = parseSelection(arg, pending.candidates.length);
    if (!idx) return "候補の番号が範囲外です";
    if ((await dl.remainingBytes(memberId)) <= 0) return QUOTA_FULL;
    const tracks: TrackResult[] = [];
    for (const i of idx) {
      const c = pending.candidates[i];
      tracks.push(...(await dl.download(c.url, memberId, {}, c.uploader)));
    }
    dl.pending.clear(contactId);
    return `${formatTracks(tracks)}\n残り容量: ${formatSize(await dl.remainingBytes(memberId))}`;
  } else {
    const cands = await dl.search(arg);
    if (!cands.length) return "候補が見つかりませんでした";
    dl.pending.set(contactId, arg, cands);
    return `${formatCandidates(cands)}\n取得する番号を返信してください（例: /dl 1 または /dl 1,2）`;
  }

  if ((await dl.remainingBytes(memberId)) <= 0) return QUOTA_FULL;
  const tracks = await dl.download(url!, memberId, { playlist });
  return tracks.length
    ? `${formatTracks(tracks)}\n残り容量: ${formatSize(await dl.remainingBytes(memberId))}`
    : "取得対象がありませんでした（取得済みの曲はスキップされます）";
}
