import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Candidate } from "./ytdlp.js";

export const CHANNEL_PREVIEW_TTL_MS = 30 * 60 * 1000;

export type ChannelPreview = {
  id: string;
  channelTitle: string;
  channelUrl: string;
  items: Candidate[];
  truncated: boolean;
  createdAt: string;
  expiresAt: string;
};

export function createChannelPreview(
  db: DatabaseSync,
  memberId: string,
  input: { title: string; channelUrl: string; items: Candidate[]; truncated?: boolean },
  now: Date = new Date(),
  ttlMs: number = CHANNEL_PREVIEW_TTL_MS,
): string {
  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + ttlMs).toISOString();
  db.prepare("DELETE FROM channel_previews WHERE expires_at <= ?").run(now.toISOString());
  db.prepare(
    "INSERT INTO channel_previews (id, member_id, channel_title, channel_url, items_json, truncated, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    id,
    memberId,
    input.title,
    input.channelUrl,
    JSON.stringify(input.items),
    input.truncated ? 1 : 0,
    now.toISOString(),
    expiresAt,
  );
  return id;
}

export function getChannelPreview(
  db: DatabaseSync,
  id: string,
  memberId: string,
  now: Date = new Date(),
): ChannelPreview | null {
  const row = db
    .prepare(
      "SELECT id, channel_title, channel_url, items_json, truncated, created_at, expires_at FROM channel_previews WHERE id = ? AND member_id = ? AND expires_at > ?",
    )
    .get(id, memberId, now.toISOString()) as
    | {
        id: string;
        channel_title: string;
        channel_url: string;
        items_json: string;
        truncated: number;
        created_at: string;
        expires_at: string;
      }
    | undefined;
  if (!row) return null;
  let items: Candidate[];
  try {
    const parsed = JSON.parse(row.items_json) as unknown;
    if (!Array.isArray(parsed)) return null;
    items = parsed as Candidate[];
  } catch {
    return null;
  }
  return {
    id: row.id,
    channelTitle: row.channel_title,
    channelUrl: row.channel_url,
    items,
    truncated: Number(row.truncated) === 1,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

export function deleteChannelPreview(db: DatabaseSync, id: string, memberId: string): void {
  db.prepare("DELETE FROM channel_previews WHERE id = ? AND member_id = ?").run(id, memberId);
}
