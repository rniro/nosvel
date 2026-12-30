import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WebPushService } from "./webPush.js";
import { findActiveById } from "./members.js";

export type MemberNotifierDeps = {
  db: DatabaseSync;
  publicUrl: string;
  reportError: (scope: string, err: unknown) => void;
  webPush?: Pick<WebPushService, "notifyMember">;
  now?: () => Date;
};

export function createMemberNotifier(deps: MemberNotifierDeps) {
  const now = deps.now ?? (() => new Date());
  return async (memberId: string, text: string): Promise<void> => {
    const member = findActiveById(deps.db, memberId);
    if (!member) return;
    const base = deps.publicUrl.replace(/\/+$/, "");
    deps.db.prepare(
      "INSERT INTO notifications (id, member_id, title, body, created_at) VALUES (?, ?, ?, ?, ?)",
    ).run(randomUUID(), memberId, "Nosvel", text, now().toISOString());
    if (deps.webPush) {
      try {
        await deps.webPush.notifyMember(memberId, {
          title: "Nosvel",
          body: text.slice(0, 500),
          url: `${base}/share/notifications`,
        });
      } catch (err) {
        deps.reportError("Web Push 通知", err);
      }
    }
  };
}

export type MemberNotification = {
  id: string;
  title: string;
  body: string;
  createdAt: string;
  readAt: string | null;
};

export function listMemberNotifications(db: DatabaseSync, memberId: string, limit = 50): MemberNotification[] {
  const rows = db.prepare(
    "SELECT id, title, body, created_at, read_at FROM notifications WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(memberId, limit) as { id: string; title: string; body: string; created_at: string; read_at: string | null }[];
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    body: row.body,
    createdAt: row.created_at,
    readAt: row.read_at,
  }));
}

export function countUnreadNotifications(db: DatabaseSync, memberId: string): number {
  const row = db.prepare("SELECT COUNT(*) AS n FROM notifications WHERE member_id = ? AND read_at IS NULL").get(memberId) as { n: number };
  return Number(row.n);
}

export function markMemberNotificationsRead(db: DatabaseSync, memberId: string, now: Date = new Date()): void {
  db.prepare("UPDATE notifications SET read_at = ? WHERE member_id = ? AND read_at IS NULL").run(now.toISOString(), memberId);
}
