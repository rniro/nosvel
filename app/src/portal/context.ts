import type { Context } from "hono";
import type { Member } from "../members.js";
import { findActiveById, sessionsRevokedBefore } from "../members.js";
import { issuedAt, readCookie } from "../session.js";
import type { PortalDeps as SplitPortalDeps } from "./deps.js";

export type PortalDeps = SplitPortalDeps;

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
