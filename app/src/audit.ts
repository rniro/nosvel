import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type AuditLog = {
  id: string;
  actorMemberId: string | null;
  action: string;
  detail: string | null;
  createdAt: string;
};

export function appendAudit(
  db: DatabaseSync,
  actorMemberId: string | null,
  action: string,
  detail?: string | null,
  now: Date = new Date(),
): void {
  try {
    if (Math.random() < 0.01) pruneAuditLogs(db, 180, now);
    db.prepare(
      "INSERT INTO audit_logs (id, actor_member_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(randomUUID(), actorMemberId, action.slice(0, 80), detail ? detail.slice(0, 1000) : null, now.toISOString());
  } catch {
    // 監査ログ失敗で本処理を止めない
  }
}

export function listAuditLogs(db: DatabaseSync, limit = 50): AuditLog[] {
  const rows = db
    .prepare("SELECT id, actor_member_id, action, detail, created_at FROM audit_logs ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(limit) as { id: string; actor_member_id: string | null; action: string; detail: string | null; created_at: string }[];
  return rows.map((r) => ({
    id: r.id,
    actorMemberId: r.actor_member_id,
    action: r.action,
    detail: r.detail,
    createdAt: r.created_at,
  }));
}

export function pruneAuditLogs(db: DatabaseSync, retentionDays = 180, now: Date = new Date()): void {
  const cutoff = new Date(now.getTime() - retentionDays * 86400 * 1000).toISOString();
  db.prepare("DELETE FROM audit_logs WHERE created_at < ?").run(cutoff);
}
