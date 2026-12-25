import type { DatabaseSync } from "node:sqlite";

export const INVITE_COOLDOWN_MS = 60 * 60 * 1000;

export function createInviteGuard(opts: { db: DatabaseSync; maxMembers: number; cooldownMs?: number; now?: () => number }) {
  const now = opts.now ?? (() => Date.now());
  const cooldownMs = opts.cooldownMs ?? INVITE_COOLDOWN_MS;
  return {
    check(ip: string): { ok: true } | { ok: false; reason: string; retryAfterSec?: number } {
      const row = opts.db.prepare("SELECT COUNT(*) AS n FROM members WHERE status = 'active'").get() as { n: number };
      if (opts.maxMembers > 0 && Number(row.n) >= opts.maxMembers) return { ok: false, reason: "定員に達したため参加リンクを発行できません" };
      if (cooldownMs <= 0) return { ok: true };
      const t = now();
      const saved = opts.db.prepare("SELECT last_issued_at FROM invite_rate_limits WHERE ip = ?").get(ip) as { last_issued_at: string } | undefined;
      const last = saved ? Date.parse(saved.last_issued_at) : NaN;
      if (Number.isFinite(last) && t - last < cooldownMs) {
        return { ok: false, reason: "参加リンクの発行は同一IPから1時間に1回までです", retryAfterSec: Math.ceil((cooldownMs - (t - last)) / 1000) };
      }
      opts.db
        .prepare("INSERT INTO invite_rate_limits (ip, last_issued_at) VALUES (?, ?) ON CONFLICT(ip) DO UPDATE SET last_issued_at = excluded.last_issued_at")
        .run(ip, new Date(t).toISOString());
      opts.db
        .prepare("DELETE FROM invite_rate_limits WHERE last_issued_at < ?")
        .run(new Date(t - 24 * 60 * 60 * 1000).toISOString());
      return { ok: true };
    },
  };
}
