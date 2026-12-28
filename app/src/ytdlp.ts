import { execFile } from "node:child_process";

export type Candidate = {
  url: string;
  title: string;
  uploader: string;
  durationSec: number;
  videoId?: string;
  thumbnail?: string;
  channelVerified?: boolean;
  viewCount?: number;
  description?: string;
  releaseDate?: string;
  channelId?: string;
  channelUrl?: string;
  liveStatus?: string;
};
export type RunFn = (bin: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

export function isYoutubeVideoUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (!isYoutubeUrl(raw)) return false;
  const host = url.hostname.toLowerCase();
  if (host === "youtu.be" || host === "www.youtu.be") {
    return /^\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname);
  }
  if (url.pathname === "/watch") {
    const v = url.searchParams.get("v");
    return Boolean(v && /^[A-Za-z0-9_-]{11}$/.test(v));
  }
  if (url.pathname.startsWith("/shorts/")) {
    return /^\/shorts\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname);
  }
  return false;
}

export function isYoutubeUrl(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;
  return YOUTUBE_HOSTS.has(url.hostname.toLowerCase());
}

export const defaultRun: RunFn = (bin, args) =>
  new Promise((resolve, reject) => {
    execFile(bin, args, { maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${bin} failed: ${err.message}\n${stderr}`));
      else resolve({ stdout, stderr });
    });
  });

function releaseDateOf(e: Record<string, unknown>): string | undefined {
  const ts = typeof e.release_timestamp === "number" ? e.release_timestamp : typeof e.timestamp === "number" ? e.timestamp : null;
  if (ts !== null && ts > 0) return new Date(ts * 1000).toISOString().slice(0, 10);
  if (typeof e.upload_date === "string" && /^\d{8}$/.test(e.upload_date)) {
    return `${e.upload_date.slice(0, 4)}-${e.upload_date.slice(4, 6)}-${e.upload_date.slice(6, 8)}`;
  }
  return undefined;
}

function thumbnailOf(e: Record<string, unknown>, videoId: string | undefined): string | undefined {
  const thumbs = Array.isArray(e.thumbnails) ? (e.thumbnails as Record<string, unknown>[]) : [];
  let best: { url: string; width: number } | null = null;
  for (const t of thumbs) {
    if (typeof t.url !== "string" || !t.url) continue;
    const width = typeof t.width === "number" ? t.width : 0;
    if (!best || width > best.width) best = { url: t.url, width };
  }
  if (best) return best.url;
  return videoId ? `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg` : undefined;
}

function toCandidate(e: Record<string, unknown>): Candidate {
  const id = typeof e.id === "string" ? e.id : "";
  const videoId = /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined;
  const candidate: Candidate = {
    url: String(e.url ?? e.webpage_url ?? `https://www.youtube.com/watch?v=${e.id}`),
    title: String(e.title ?? "(no title)"),
    uploader: String(e.uploader ?? e.channel ?? ""),
    durationSec: Number(e.duration ?? 0) || 0,
  };
  const thumbnail = thumbnailOf(e, videoId);
  if (thumbnail) candidate.thumbnail = thumbnail;
  if (videoId) candidate.videoId = videoId;
  if (e.channel_is_verified === true) candidate.channelVerified = true;
  if (typeof e.view_count === "number") candidate.viewCount = e.view_count;
  if (typeof e.description === "string" && e.description.trim()) candidate.description = e.description;
  if (typeof e.channel_id === "string" && e.channel_id) candidate.channelId = e.channel_id;
  if (typeof e.channel_url === "string" && /^https?:\/\//i.test(e.channel_url)) candidate.channelUrl = e.channel_url;
  const releaseDate = releaseDateOf(e);
  if (releaseDate) candidate.releaseDate = releaseDate;
  if (typeof e.live_status === "string" && e.live_status) candidate.liveStatus = e.live_status;
  return candidate;
}

const PODCAST_TITLE = /(?:podcast|ポッドキャスト)/i;
const SHORT_TITLE = /#shorts?(?![A-Za-z])|【 *shorts? *】/i;
const LIVE_STATUSES = new Set(["live", "was_live", "is_live", "is_upcoming", "post_live"]);
const NON_MEDIA_TITLE_PATTERNS: RegExp[] = [
  /朗読/,
  /小説\s*(?:PV|最新作|『|「)/i,
  /小説PV/i,
  /(?:新作|最新作)小説/,
  /文庫版?\s*PV/i,
  /コミック連載|連載中/,
  /クロスフェード|crossfade/i,
  /ティーザー|ティザー|teaser/i,
  /予告編|予告映像|trailer/i,
  /開催決定|再上映/,
  /アフタートーク|after\s*talk/i,
  /アフターミュージック/i,
  /雑談|座談会|対談|インタビュー/i,
  /トーク/,
  /メイキング|making\s*of|舞台裏|撮影風景|オフショット/i,
  /告知|お知らせ|announcement/i,
  /チャンネル登録/,
  /歌枠|生配信|ライブ配信|初配信|同時視聴|待機所/,
  /切り抜き/,
  /ラジオ/,
  /ダイジェスト/i,
];

function isShortsUrl(raw: string): boolean {
  try {
    return new URL(raw).pathname.startsWith("/shorts/");
  } catch {
    return false;
  }
}

export function isMusicOrPodcastCandidate(c: Candidate): boolean {
  const title = c.title.trim();
  if (isShortsUrl(c.url) || SHORT_TITLE.test(title)) return false;
  if (PODCAST_TITLE.test(title)) return true;
  if (NON_MEDIA_TITLE_PATTERNS.some((re) => re.test(title))) return false;
  if (c.liveStatus && LIVE_STATUSES.has(c.liveStatus)) return false;
  if (c.durationSec > 0 && c.durationSec < 60) return false;
  if (c.durationSec > 15 * 60) return false;
  return true;
}

export function parseCandidates(stdout: string): Candidate[] {
  const data = JSON.parse(stdout) as { entries?: Record<string, unknown>[] };
  return (data.entries ?? []).map(toCandidate);
}

export function normalizeYoutubeChannelInput(raw: string): string | null {
  let input = raw.trim();
  if (!input) return null;
  if (/^@[A-Za-z0-9._-]+$/.test(input)) input = `https://www.youtube.com/${input}`;
  else if (/^UC[A-Za-z0-9_-]{22}$/.test(input)) input = `https://www.youtube.com/channel/${input}`;
  else if (!/^https?:\/\//i.test(input) && /^(www\.|m\.)?youtube\.com\//i.test(input)) input = `https://${input}`;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (!isYoutubeUrl(input)) return null;
  if (!["youtube.com", "www.youtube.com", "m.youtube.com"].includes(url.hostname.toLowerCase())) return null;
  const pathname = url.pathname.replace(/\/+$/, "");
  const base = pathname.endsWith("/videos") ? pathname.slice(0, -"/videos".length) : pathname;
  if (!/^(\/channel\/UC[A-Za-z0-9_-]{22}|\/@[A-Za-z0-9._-]+|\/c\/[^/]+|\/user\/[^/]+)$/.test(base)) return null;
  return `https://www.youtube.com${base}/videos`;
}

const LOCALE_ARGS = ["--extractor-args", "youtube:lang=ja", "--add-header", "Accept-Language:ja-JP,ja;q=0.9"];
export const CHANNEL_FETCH_LIMIT = 2000;
export const MAX_PLAYLIST_ITEMS = 20;
export type ArtistCandidate = { id: string; name: string; channelUrl: string };
export type AlbumCandidate = { id: string; name: string; browseUrl: string; trackCount?: number };

export type ChannelFetchResult = {
  title: string;
  channelUrl: string;
  items: Candidate[];
  truncated: boolean;
};

export function createYtDlp(opts: { run?: RunFn; bin?: string } = {}) {
  const run = opts.run ?? defaultRun;
  const bin = opts.bin ?? "yt-dlp";
  return {
    async search(query: string, limit = 20): Promise<Candidate[]> {
      const { stdout } = await run(bin, [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--playlist-end",
        String(limit),
        ...LOCALE_ARGS,
        `ytsearch${limit}:${query}`,
      ]);
      const data = JSON.parse(stdout) as { entries?: Record<string, unknown>[] };
      const out: Candidate[] = [];
      const seen = new Set<string>();
      for (const e of data.entries ?? []) {
        if (!e || typeof e !== "object") continue;
        const id = typeof e.id === "string" ? e.id : "";
        if (!/^[A-Za-z0-9_-]{11}$/.test(id) || seen.has(id)) continue;
        const candidate = toCandidate({
          ...e,
          url: `https://www.youtube.com/watch?v=${id}`,
          title: e.title ?? "(no title)",
          uploader: e.channel ?? e.uploader ?? "",
          duration: typeof e.duration === "number" ? e.duration : 0,
        });
        candidate.url = `https://www.youtube.com/watch?v=${id}`;
        if (!candidate.videoId) candidate.videoId = id;
        if (candidate.durationSec <= 0) candidate.durationSec = 0;
        seen.add(id);
        if (!isMusicOrPodcastCandidate(candidate)) continue;
        out.push(candidate);
        if (out.length >= limit) break;
      }
      return out;
    },
    async fetchChannel(channelUrl: string, limit = CHANNEL_FETCH_LIMIT): Promise<ChannelFetchResult> {
      const normalized = normalizeYoutubeChannelInput(channelUrl);
      if (!normalized) throw new Error("チャンネル URL が不正です");
      const { stdout } = await run(bin, [
        "--flat-playlist",
        "--dump-single-json",
        "--no-warnings",
        "--playlist-end",
        String(limit),
        normalized,
      ]);
      const data = JSON.parse(stdout) as {
        title?: unknown;
        channel?: unknown;
        uploader?: unknown;
        entries?: Record<string, unknown>[];
      };
      const entries = (data.entries ?? []).filter((e) => e && typeof e === "object" && e.id);
      const items = entries
        .map(toCandidate)
        .filter((c) => isYoutubeVideoUrl(c.url) && c.title !== "[Private video]" && c.title !== "[Deleted video]" && isMusicOrPodcastCandidate(c));
      return {
        title: String(data.channel ?? data.uploader ?? data.title ?? normalized),
        channelUrl: normalized,
        items,
        truncated: entries.length >= limit,
      };
    },
    async searchArtists(query: string, limit = 8): Promise<ArtistCandidate[]> {
      const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&sp=EgIQAg%253D%253D&hl=ja&gl=JP`;
      const { stdout } = await run(bin, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", String(limit), ...LOCALE_ARGS, url]);
      const data = JSON.parse(stdout) as { entries?: Record<string, unknown>[] };
      const out: ArtistCandidate[] = [];
      const seen = new Set<string>();
      for (const e of data.entries ?? []) {
        if (e.ie_key !== "YoutubeTab") continue;
        const rawUrl = typeof e.url === "string" ? e.url : "";
        if (!/^https:\/\/www\.youtube\.com\/channel\/[A-Za-z0-9_-]+/.test(rawUrl)) continue;
        const id = typeof e.id === "string" ? e.id : rawUrl.split("/channel/")[1]?.split(/[/?]/)[0] ?? "";
        if (!id || seen.has(id)) continue;
        const name = String(e.title ?? e.channel ?? e.uploader ?? id);
        if (/\s*-\s*Topic$/i.test(name)) continue;
        seen.add(id);
        out.push({ id, name, channelUrl: `https://www.youtube.com/channel/${id}` });
        if (out.length >= limit) break;
      }
      return out;
    },
    async searchAlbums(query: string, limit = 5): Promise<AlbumCandidate[]> {
      const url = `https://music.youtube.com/search?q=${encodeURIComponent(query)}&hl=ja&gl=JP`;
      const { stdout } = await run(bin, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", "30", ...LOCALE_ARGS, url]);
      const data = JSON.parse(stdout) as { entries?: Record<string, unknown>[] };
      const ids: string[] = [];
      for (const e of data.entries ?? []) {
        const id = typeof e.id === "string" ? e.id : "";
        const rawUrl = typeof e.url === "string" ? e.url : "";
        if (id.startsWith("MPREb_") && rawUrl.includes("/browse/MPREb_") && !ids.includes(id)) ids.push(id);
        if (ids.length >= limit) break;
      }
      const settled = await Promise.allSettled(ids.map(async (id) => {
        const browseUrl = `https://music.youtube.com/browse/${id}`;
        const res = await run(bin, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", "1", browseUrl]);
        const info = JSON.parse(res.stdout) as { title?: unknown; playlist_count?: unknown; entries?: unknown[] };
        const trackCount = typeof info.playlist_count === "number" ? info.playlist_count : Array.isArray(info.entries) ? info.entries.length : undefined;
        return { id, name: String(info.title ?? id), browseUrl, ...(trackCount !== undefined ? { trackCount } : {}) };
      }));
      const out: AlbumCandidate[] = [];
      for (const s of settled) if (s.status === "fulfilled") out.push(s.value);
      return out;
    },
    async fetchAlbum(browseUrl: string, limit = 500): Promise<ChannelFetchResult> {
      if (!/^https:\/\/music\.youtube\.com\/browse\/MPREb_[A-Za-z0-9_-]+$/.test(browseUrl)) throw new Error("アルバム URL が不正です");
      const { stdout } = await run(bin, ["--flat-playlist", "--dump-single-json", "--no-warnings", "--playlist-end", String(limit), browseUrl]);
      const data = JSON.parse(stdout) as { title?: unknown; entries?: Record<string, unknown>[] };
      const entries = (data.entries ?? []).filter((e) => e && typeof e === "object" && e.id);
      const items = entries.map(toCandidate).filter((c) => isYoutubeVideoUrl(c.url) && isMusicOrPodcastCandidate(c));
      return { title: String(data.title ?? browseUrl), channelUrl: browseUrl, items, truncated: entries.length >= limit };
    },
    async download(url: string, workDir: string, o: { playlist?: boolean } = {}): Promise<void> {
      await run(bin, [
        ...(o.playlist ? ["--playlist-end", String(MAX_PLAYLIST_ITEMS)] : ["--no-playlist"]),
        "--js-runtimes", "node",
        "-f", "bestaudio[ext=m4a]/bestaudio",
        "-x",
        "--audio-format", "m4a",
        "--audio-quality", "0",
        "--embed-metadata",
        "--write-thumbnail",
        "--write-info-json",
        "--convert-thumbnails", "jpg",
        "--parse-metadata", "title:%(artist)s - %(title)s",
        "-o", `${workDir}/raw.%(ext)s`,
        url,
      ]);
    },
  };
}
