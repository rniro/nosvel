import type { Context } from "hono";
import type { DatabaseSync } from "node:sqlite";
import type { Member } from "../members.js";
import { findActiveById, sessionsRevokedBefore } from "../members.js";
import { issuedAt, readCookie } from "../session.js";
import type { DownloadContext } from "../downloads.js";
import type { ChannelFetchResult } from "../ytdlp.js";
import type { JobItemInput } from "../downloadJobs.js";

export type PortalDeps = {
  db: DatabaseSync;
  altcha: { challenge(): Promise<unknown>; verify(payload: unknown): Promise<boolean> };
  guard: { check(ip: string): { ok: true } | { ok: false; reason: string } };
  sessions: { issue(memberId: string): string; verify(token: string): string | null };
  countryOf: (ip: string) => string | null;
  verifyPassword(username: string, password: string): Promise<boolean>;
  updateUsername(userId: string, username: string): Promise<void>;
  setPassword(userId: string, password: string): Promise<void>;
  issueInvite?: (ip: string) => Promise<string | null>;
  publicUrl?: string;
  download?: Pick<DownloadContext, "search" | "remainingBytes">;
  enqueueDownload?: (memberId: string, items: JobItemInput[]) => string | Promise<string>;
  channel?: {
    fetch(url: string): Promise<ChannelFetchResult>;
    searchArtists?(query: string): Promise<{ id: string; name: string; channelUrl: string }[]>;
    searchAlbums?(query: string): Promise<{ id: string; name: string; browseUrl: string; trackCount?: number }[]>;
    fetchAlbum?(url: string): Promise<ChannelFetchResult>;
  };
  issueSimplexLink?: (memberId: string) => Promise<string>;
  uploadFile?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ storedAs: string }>;
  uploadStream?: (memberId: string, filename: string, stream: ReadableStream<Uint8Array>, declaredSize: number) => Promise<{ storedAs: string }>;
  avatar?: {
    set(memberId: string, mime: string, data: Uint8Array): Promise<void>;
    get(memberId: string): Promise<{ mime: string; data: Uint8Array } | null>;
  };
  deleteAccount?: (member: Member) => Promise<void>;
  library?: {
    albums(memberId: string): Promise<{ id: string; name: string; artist: string; songCount?: number }[]>;
    songs(memberId: string): Promise<{ id: string; title: string; artist: string; album: string }[]>;
    deleteSong?: (memberId: string, songId: string) => Promise<boolean>;
    song?: (memberId: string, songId: string) => Promise<{ id: string; title: string; artist: string; album: string; duration?: number; lyrics: string; hasLyrics: boolean } | null>;
    stream?: (memberId: string, songId: string, range?: string) => Promise<Response | null>;
  };
  reportError?: (scope: string, err: unknown, context?: Record<string, unknown>) => void;
  notifyMember?: (memberId: string, text: string) => Promise<void>;
  youtubeStatus?: () => Promise<{ enabled: boolean; ok: boolean; cookieAgeSec: number | null }>;
  issueStreamToken?: (memberId: string, songId: string) => string;
  verifyStreamToken?: (token: string) => { memberId: string; songId: string } | null;
  audit?: (actorMemberId: string | null, action: string, detail?: string | null) => void;
  operatorName?: string;
  operatorContact?: string;
  youtubeDownloadEnabled?: boolean;
};

export type PortalContext = {
  deps: PortalDeps;
  reportedRequests: WeakSet<Request>;
  reportPortalError: (c: Context, scope: string, err: unknown, extra?: Record<string, unknown>) => void;
  current: (c: Context) => Member | null;
  notifyMember: (member: Member, text: string) => void;
  verifyAltchaOnce: (payload: unknown) => Promise<boolean>;
};

export const MAX_ACTIVE_JOBS = 50;
export const MAX_URL_LENGTH = 2048;

export function authed(
  current: (c: Context) => Member | null,
  handler: (c: Context, member: Member) => Response | Promise<Response>,
): (c: Context) => Response | Promise<Response> {
  return (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    return handler(c, member);
  };
}

export function createPortalContext(deps: PortalDeps): PortalContext {
  const reportedRequests = new WeakSet<Request>();
  const reportPortalError = (c: Context, scope: string, err: unknown, extra: Record<string, unknown> = {}) => {
    reportedRequests.add(c.req.raw);
    let path = "";
    try { path = new URL(c.req.url).pathname; } catch {}
    deps.reportError?.(scope, err, { source: "portal", method: c.req.method, path, ...extra });
  };
  const verifyAltchaOnce = async (payload: unknown): Promise<boolean> => {
    const value = Array.isArray(payload) ? payload[0] : payload;
    if (typeof value !== "string" || !value) return false;
    if (!(await deps.altcha.verify(value))) return false;
    let signature: string | null = null;
    try {
      const decoded = JSON.parse(Buffer.from(value, "base64").toString("utf8")) as { challenge?: { signature?: unknown }; signature?: unknown };
      const sig = decoded?.challenge?.signature ?? decoded?.signature;
      if (typeof sig === "string" && sig) signature = sig;
    } catch {
      // non-production test payloads without a challenge signature
    }
    if (!signature) return true;
    const now = Date.now();
    deps.db.prepare("DELETE FROM used_altcha WHERE expires_at <= ?").run(new Date(now).toISOString());
    const res = deps.db
      .prepare("INSERT OR IGNORE INTO used_altcha (signature, expires_at) VALUES (?, ?)")
      .run(signature, new Date(now + 15 * 60 * 1000).toISOString());
    return Number(res.changes) === 1;
  };

  const current = (c: Context) => {
    const token = readCookie(c.req.header("cookie"), "mc_session");
    if (!token) return null;
    const id = deps.sessions.verify(token);
    if (!id) return null;
    const iat = issuedAt(token) ?? 0;
    if (iat < sessionsRevokedBefore(deps.db, id)) return null;
    return findActiveById(deps.db, id);
  };

  const notifyMember = (member: Member, text: string) => {
    if (!deps.notifyMember) return;
    void deps.notifyMember(member.id, text).catch(() => {});
  };
  return { deps, reportedRequests, reportPortalError, current, notifyMember, verifyAltchaOnce };
}
