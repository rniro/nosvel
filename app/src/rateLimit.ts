import type { DatabaseSync } from "node:sqlite";

export function allowRateLimit(
  db: DatabaseSync,
  key: string,
  windowMs: number,
  nowMs: number = Date.now(),
): boolean {
  db.prepare("DELETE FROM forgot_rate_limits WHERE last_at < ?").run(new Date(nowMs - 7 * 86400 * 1000).toISOString());
  const row = db.prepare("SELECT last_at FROM forgot_rate_limits WHERE key = ?").get(key) as { last_at: string } | undefined;
  if (row && nowMs - Date.parse(row.last_at) < windowMs) return false;
  db.prepare(
    "INSERT INTO forgot_rate_limits (key, last_at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at",
  ).run(key, new Date(nowMs).toISOString());
  return true;
}

export function clientIp(headers: { get(name: string): string | null }): string {
  return (headers.get("x-real-ip") ?? headers.get("x-forwarded-for")?.split(",")[0] ?? "").trim() || "unknown";
}
