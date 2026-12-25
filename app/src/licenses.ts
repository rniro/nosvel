import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const GB = 1024 * 1024 * 1024;
export type Plan = "free" | "super" | "custom";
export type License = {
  id: string;
  memberId: string;
  plan: Plan;
  quotaBytes: number;
  issuedAt: string;
  updatedAt: string;
};

const PLAN_QUOTA: Record<"free" | "super", number> = { free: 5 * GB, super: 5 * GB };

type Row = { id: string; member_id: string; plan: Plan; quota_bytes: number; issued_at: string; updated_at: string };

function toLicense(r: Row): License {
  return { id: r.id, memberId: r.member_id, plan: r.plan, quotaBytes: Number(r.quota_bytes), issuedAt: r.issued_at, updatedAt: r.updated_at };
}

export function getLicense(db: DatabaseSync, memberId: string): License | undefined {
  const row = db.prepare("SELECT id, member_id, plan, quota_bytes, issued_at, updated_at FROM licenses WHERE member_id = ?").get(memberId) as Row | undefined;
  return row ? toLicense(row) : undefined;
}

export function issueLicense(db: DatabaseSync, memberId: string, plan: "free" | "super" = "free", quotaBytes?: number): License {
  const id = randomUUID();
  const now = new Date().toISOString();
  const quota = quotaBytes ?? PLAN_QUOTA[plan];
  db.prepare("INSERT INTO licenses (id, member_id, plan, quota_bytes, issued_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, memberId, plan, quota, now, now);
  return { id, memberId, plan, quotaBytes: quota, issuedAt: now, updatedAt: now };
}

export function setLicensePlan(db: DatabaseSync, memberId: string, plan: "super" | "custom", quotaBytes?: number): void {
  const quota = plan === "custom" ? quotaBytes : PLAN_QUOTA[plan];
  if (!quota) throw new Error("custom license needs quotaBytes");
  db.prepare("UPDATE licenses SET plan = ?, quota_bytes = ?, updated_at = ? WHERE member_id = ?").run(plan, quota, new Date().toISOString(), memberId);
}
