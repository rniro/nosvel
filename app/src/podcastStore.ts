import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { fetchPodcastFeed, safeFetchBytes } from "./podcasts.js";

export type PodcastChannelRow = {
  id: string; member_id: string; url: string; title: string; description: string;
  image_url: string; status: string; error_message: string; created_at: string; updated_at: string;
};
export type PodcastEpisodeRow = {
  id: string; channel_id: string; guid: string; title: string; description: string;
  enclosure_url: string; published_at: string | null; duration_sec: number | null;
  status: string; stream_id: string | null; created_at: string; updated_at: string;
};

export function insertOrUpdatePodcastFeed(
  db: DatabaseSync,
  memberId: string,
  url: string,
  feed: { title: string; description: string; imageUrl: string; episodes: { guid: string; title: string; description: string; enclosureUrl: string; publishedAt: string | null; durationSec: number | null }[] },
): string {
  const now = new Date().toISOString();
  const existing = db.prepare("SELECT id FROM podcast_channels WHERE member_id = ? AND url = ?").get(memberId, url) as { id: string } | undefined;
  const channelId = existing?.id ?? randomUUID();
  if (existing) {
    db.prepare("UPDATE podcast_channels SET title = ?, description = ?, image_url = ?, status = 'completed', error_message = '', updated_at = ? WHERE id = ?")
      .run(feed.title, feed.description, feed.imageUrl, now, channelId);
  } else {
    db.prepare("INSERT INTO podcast_channels (id, member_id, url, title, description, image_url, status, error_message, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'completed', '', ?, ?)")
      .run(channelId, memberId, url, feed.title, feed.description, feed.imageUrl, now, now);
  }
  for (const ep of feed.episodes) {
    const row = db.prepare("SELECT id FROM podcast_episodes WHERE channel_id = ? AND enclosure_url = ?").get(channelId, ep.enclosureUrl) as { id: string } | undefined;
    if (row) {
      db.prepare("UPDATE podcast_episodes SET guid = ?, title = ?, description = ?, published_at = ?, duration_sec = ?, updated_at = ? WHERE id = ?")
        .run(ep.guid, ep.title, ep.description, ep.publishedAt, ep.durationSec, now, row.id);
    } else {
      db.prepare("INSERT INTO podcast_episodes (id, channel_id, guid, title, description, enclosure_url, published_at, duration_sec, status, stream_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'new', NULL, ?, ?)")
        .run(randomUUID(), channelId, ep.guid, ep.title, ep.description, ep.enclosureUrl, ep.publishedAt, ep.durationSec, now, now);
    }
  }
  const keep = new Set(feed.episodes.map((e) => e.enclosureUrl));
  const old = db.prepare("SELECT id, enclosure_url, stream_id FROM podcast_episodes WHERE channel_id = ?").all(channelId) as { id: string; enclosure_url: string; stream_id: string | null }[];
  for (const ep of old) {
    if (!keep.has(ep.enclosure_url) && !ep.stream_id) db.prepare("DELETE FROM podcast_episodes WHERE id = ?").run(ep.id);
  }
  return channelId;
}

export async function syncPodcastFeed(db: DatabaseSync, memberId: string, url: string): Promise<{ channelId: string; title: string }> {
  const { feed } = await fetchPodcastFeed(url);
  const channelId = insertOrUpdatePodcastFeed(db, memberId, url, feed);
  return { channelId, title: feed.title };
}

export async function refreshPodcastChannels(db: DatabaseSync, memberId: string): Promise<{ refreshed: number; failed: number }> {
  const channels = db.prepare("SELECT id, url FROM podcast_channels WHERE member_id = ?").all(memberId) as { id: string; url: string }[];
  let refreshed = 0, failed = 0;
  const now = new Date().toISOString();
  for (const channel of channels) {
    try {
      const { feed } = await fetchPodcastFeed(channel.url);
      insertOrUpdatePodcastFeed(db, memberId, channel.url, feed);
      refreshed++;
    } catch (err) {
      failed++;
      db.prepare("UPDATE podcast_channels SET status = 'error', error_message = ?, updated_at = ? WHERE id = ?")
        .run((err instanceof Error ? err.message : "Podcast refresh failed").slice(0, 200), now, channel.id);
    }
  }
  return { refreshed, failed };
}

export async function downloadPodcastEpisode(
  db: DatabaseSync,
  memberId: string,
  episodeId: string,
  ingestPodcast?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ trackId?: string }>,
): Promise<{ ok: true; trackId: string } | { ok: false; error: string }> {
  if (!ingestPodcast) return { ok: false, error: "Podcast download is unavailable" };
  const row = db.prepare(
    "SELECT e.id, e.title, e.enclosure_url, e.stream_id, e.status FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id WHERE e.id = ? AND c.member_id = ?",
  ).get(episodeId, memberId) as { id: string; title: string; enclosure_url: string; stream_id: string | null; status: string } | undefined;
  if (!row) return { ok: false, error: "Episode not found" };
  if (row.stream_id) return { ok: true, trackId: row.stream_id };
  try {
    const fetched = await safeFetchBytes(row.enclosure_url, { maxBytes: 100 * 1024 * 1024, accept: "audio/*,application/octet-stream,*/*" });
    const pathExt = (() => { try { return new URL(row.enclosure_url).pathname.match(/\.(mp3|m4a|aac|ogg|opus|wav|flac)$/i)?.[1]?.toLowerCase() ?? ""; } catch { return ""; } })();
    const ct = fetched.contentType.toLowerCase();
    const ext = pathExt || (ct.includes("mpeg") ? "mp3" : ct.includes("mp4") || ct.includes("m4a") ? "m4a" : ct.includes("ogg") ? "ogg" : ct.includes("wav") ? "wav" : ct.includes("flac") ? "flac" : "mp3");
    const stem = row.title.replace(/[\/\\:*?"<>|]/g, "_").slice(0, 100) || "Episode";
    const stored = await ingestPodcast(memberId, `${stem}.${ext}`, fetched.bytes);
    if (!stored.trackId) throw new Error("Failed to store podcast audio");
    db.prepare("UPDATE podcast_episodes SET stream_id = ?, status = 'completed', updated_at = ? WHERE id = ?")
      .run(stored.trackId, new Date().toISOString(), episodeId);
    return { ok: true, trackId: stored.trackId };
  } catch (err) {
    db.prepare("UPDATE podcast_episodes SET status = 'error', updated_at = ? WHERE id = ?").run(new Date().toISOString(), episodeId);
    return { ok: false, error: err instanceof Error ? err.message : "Podcast download failed" };
  }
}
