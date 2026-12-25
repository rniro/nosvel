import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

export type AdminAlertContext = Record<string, unknown>;
export type AdminAlertOptions = { context?: AdminAlertContext; secrets?: string[] };

export type AdminAlert = {
  id: string;
  message: string;
  details: string | null;
  createdAt: string;
  notifiedAt: string | null;
};

const REDACTED = "[REDACTED]";
const MAX_DETAILS = 6000;

export function redactText(value: string, secrets: string[] = []): string {
  let out = value;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join(REDACTED);
  }
  out = out
    .replace(/Bearer\s+[A-Za-z0-9._~+\/-]+=*/gi, `Bearer ${REDACTED}`)
    .replace(/([?&;\s]token=)[^&\s"']+/gi, `$1${REDACTED}`)
    .replace(/(mc_session=)[^;\s"']+/gi, `$1${REDACTED}`)
    .replace(/("(?:password|pass|current|next|token|secret|authorization|cookie)"\s*:\s*")[^"]*(")/gi, `$1${REDACTED}$2`)
    .replace(/((?:password|pass|current|next|token|secret|authorization|cookie)=)[^&\s"']+/gi, `$1${REDACTED}`);
  return out;
}

function formatContext(context: AdminAlertContext | undefined, secrets: string[]): string {
  if (!context || !Object.keys(context).length) return "コンテキスト: なし";
  const lines = Object.entries(context).map(([key, raw]) => {
    if (/authorization|cookie|password|pass$|token|secret/i.test(key)) return `  ${key}: ${REDACTED}`;
    let value: string;
    if (typeof raw === "string") value = redactText(raw, secrets);
    else {
      try { value = redactText(JSON.stringify(raw), secrets); } catch { value = String(raw); }
    }
    value = value.replace(/\s+/g, " ").slice(0, 500);
    return `  ${key}: ${value}`;
  });
  return `コンテキスト:\n${lines.join("\n")}`;
}

function formatError(err: unknown, secrets: string[]): { message: string; stack: string } {
  if (err instanceof Error) {
    const name = err.name || "Error";
    const message = redactText(err.message || "", secrets);
    const cause = (err as Error & { cause?: unknown }).cause;
    const causeText = cause ? `\n原因: ${cause instanceof Error ? `${cause.name}: ${redactText(cause.message, secrets)}\n${redactText(cause.stack ?? "", secrets)}` : redactText(String(cause), secrets)}` : "";
    const stack = redactText((err.stack || `${name}: ${err.message}`) + causeText, secrets);
    return { message: `${name}: ${message}`, stack };
  }
  let text: string;
  if (typeof err === "string") text = redactText(err, secrets);
  else { try { text = redactText(JSON.stringify(err), secrets); } catch { text = redactText(String(err), secrets); } }
  return { message: text, stack: "(スタックなし)" };
}

function formatRuntime(): string {
  const mem = process.memoryUsage();
  const mb = (n: number) => Math.round((n / 1024 / 1024) * 10) / 10;
  return [
    "実行環境:",
    `  node: ${process.version}`,
    `  platform: ${process.platform}/${process.arch}`,
    `  pid: ${process.pid}`,
    `  uptimeSec: ${Math.round(process.uptime())}`,
    `  memoryMB: rss=${mb(mem.rss)} heapUsed=${mb(mem.heapUsed)}`,
    `  hostname: ${process.env.HOSTNAME ?? "unknown"}`,
  ].join("\n");
}

export function buildDebugReport(input: {
  id: string;
  scope: string;
  err: unknown;
  at: Date;
  context?: AdminAlertContext;
  secrets?: string[];
}): { summary: string; details: string } {
  const secrets = input.secrets ?? [];
  const detail = input.err instanceof Error ? input.err.message : String(input.err);
  const summary = `${input.scope}: ${redactText(detail, secrets)}`.replace(/\s+/g, " ").trim().slice(0, 1500);
  const formatted = formatError(input.err, secrets);
  const details = [
    `【運用エラー】${summary}`,
    `ID: ${input.id}`,
    `時刻: ${input.at.toISOString()}`,
    formatContext(input.context, secrets),
    formatRuntime(),
    "エラー:",
    formatted.message,
    "スタック:",
    formatted.stack,
  ].join("\n").slice(0, MAX_DETAILS);
  return { summary, details };
}

export function queueAdminAlert(
  db: DatabaseSync,
  scope: string,
  err: unknown,
  now: Date = new Date(),
  opts: AdminAlertOptions = {},
): string {
  const rawDetail = err instanceof Error ? err.message : String(err);
  const summary = `${scope}: ${redactText(rawDetail, opts.secrets ?? [])}`.replace(/\s+/g, " ").trim().slice(0, 1500);
  const existing = db
    .prepare("SELECT id FROM admin_alerts WHERE message = ? AND notified_at IS NULL LIMIT 1")
    .get(summary) as { id: string } | undefined;
  if (existing) return existing.id;
  const id = randomUUID();
  const { details } = buildDebugReport({ id, scope, err, at: now, context: opts.context, secrets: opts.secrets });
  db.prepare("INSERT INTO admin_alerts (id, message, details, created_at) VALUES (?, ?, ?, ?)").run(
    id,
    summary,
    details,
    now.toISOString(),
  );
  db.prepare("DELETE FROM admin_alerts WHERE notified_at IS NOT NULL AND notified_at < ?").run(
    new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000).toISOString(),
  );
  return id;
}

export function listPendingAdminAlerts(db: DatabaseSync, limit = 20): AdminAlert[] {
  const rows = db
    .prepare(
      "SELECT id, message, details, created_at, notified_at FROM admin_alerts WHERE notified_at IS NULL ORDER BY created_at ASC, rowid ASC LIMIT ?",
    )
    .all(limit) as { id: string; message: string; details: string | null; created_at: string; notified_at: string | null }[];
  return rows.map((row) => ({
    id: row.id,
    message: row.message,
    details: row.details ?? null,
    createdAt: row.created_at,
    notifiedAt: row.notified_at,
  }));
}

export function listRecentAdminAlerts(db: DatabaseSync, limit = 5): AdminAlert[] {
  const rows = db
    .prepare(
      "SELECT id, message, details, created_at, notified_at FROM admin_alerts ORDER BY created_at DESC, rowid DESC LIMIT ?",
    )
    .all(limit) as { id: string; message: string; details: string | null; created_at: string; notified_at: string | null }[];
  return rows.map((row) => ({
    id: row.id,
    message: row.message,
    details: row.details ?? null,
    createdAt: row.created_at,
    notifiedAt: row.notified_at,
  }));
}

export function markAdminAlertSent(db: DatabaseSync, id: string, now: Date = new Date()): void {
  db.prepare("UPDATE admin_alerts SET notified_at = ? WHERE id = ?").run(now.toISOString(), id);
}

export function ingestAlertFiles(dir: string, db: DatabaseSync, now: Date = new Date()): number {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  let count = 0;
  for (const name of names.sort()) {
    const path = join(dir, name);
    try {
      const text = readFileSync(path, "utf8").trim();
      if (text) queueAdminAlert(db, "バックアップ", new Error(text.slice(0, 1400)), now, { context: { source: "backup", file: name } });
      unlinkSync(path);
      count++;
    } catch {
      // ignore unreadable files; next pass may succeed
    }
  }
  return count;
}

export type AdminAlertDispatcherDeps = {
  db: DatabaseSync;
  send(text: string): Promise<void>;
  ingestDir?: string;
  retryMs?: number;
  now?: () => Date;
  secrets?: string[];
};

export type AdminAlertDispatcher = {
  report(scope: string, err: unknown, context?: AdminAlertContext): string;
  flush(): Promise<void>;
  start(): void;
  stop(): void;
};

export function createAdminAlertDispatcher(deps: AdminAlertDispatcherDeps): AdminAlertDispatcher {
  const db = deps.db;
  const now = deps.now ?? (() => new Date());
  const retryMs = deps.retryMs ?? 30_000;
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let again = false;
  let active: Promise<void> | null = null;

  function flush(): Promise<void> {
    if (running) {
      again = true;
      return active!;
    }
    running = true;
    active = (async () => {
      let failed = false;
      do {
        again = false;
        if (deps.ingestDir) ingestAlertFiles(deps.ingestDir, db, now());
        for (const alert of listPendingAdminAlerts(db)) {
          try {
            await deps.send(alert.details ?? `【運用エラー】${alert.message}`);
            markAdminAlertSent(db, alert.id, now());
          } catch (err) {
            console.error("admin alert send failed", err);
            failed = true;
            break;
          }
        }
      } while (again && !failed);
    })().finally(() => {
      running = false;
      active = null;
    });
    return active;
  }

  return {
    report(scope, err, context) {
      const id = queueAdminAlert(db, scope, err, now(), { context, secrets: deps.secrets });
      if (timer) void flush();
      return id;
    },
    flush,
    start() {
      if (timer) return;
      void Promise.resolve().then(() => flush()).catch((err) => console.error("admin alert flush failed", err));
      timer = setInterval(() => {
        void flush().catch((err) => console.error("admin alert flush failed", err));
      }, retryMs);
      (timer as { unref?: () => void }).unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
