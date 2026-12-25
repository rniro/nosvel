import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TrackResult } from "./pipeline.js";

export const MAX_DOWNLOAD_JOB_ITEMS = 5000;
export const MAX_PENDING_ITEMS_PER_MEMBER = 500;
export const MAX_GLOBAL_ACTIVE_JOBS = 200;

export type JobItemInput = { url: string; uploader?: string; title?: string };
export type DownloadJobStatus = "queued" | "running" | "done" | "failed";
export type DownloadItemStatus = "queued" | "running" | "done" | "failed";

export type DownloadJob = {
  id: string;
  memberId: string;
  status: DownloadJobStatus;
  createdAt: string;
  finishedAt: string | null;
};

export type DownloadJobItem = {
  id: string;
  jobId: string;
  position: number;
  url: string;
  uploader: string | null;
  candidateTitle: string;
  status: DownloadItemStatus;
  error: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  hasArt: boolean;
  hasLyrics: boolean;
  addedAt: string | null;
};

export type FailedDownloadItem = {
  id: string;
  jobId: string;
  candidateTitle: string;
  error: string | null;
  createdAt: string;
};

export type AddedTrack = {
  id: string;
  jobId: string;
  url: string;
  title: string;
  artist: string;
  album: string;
  hasArt: boolean;
  hasLyrics: boolean;
  addedAt: string;
};

type JobRow = {
  id: string;
  member_id: string;
  status: DownloadJobStatus;
  created_at: string;
  finished_at: string | null;
};

type ItemRow = {
  id: string;
  job_id: string;
  position: number;
  url: string;
  uploader: string | null;
  candidate_title: string;
  status: DownloadItemStatus;
  error: string | null;
  title: string | null;
  artist: string | null;
  album: string | null;
  has_art: number;
  has_lyrics: number;
  added_at: string | null;
};

function toJob(row: JobRow): DownloadJob {
  return {
    id: row.id,
    memberId: row.member_id,
    status: row.status,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

function toItem(row: ItemRow): DownloadJobItem {
  return {
    id: row.id,
    jobId: row.job_id,
    position: Number(row.position),
    url: row.url,
    uploader: row.uploader,
    candidateTitle: row.candidate_title,
    status: row.status,
    error: row.error,
    title: row.title,
    artist: row.artist,
    album: row.album,
    hasArt: Number(row.has_art) === 1,
    hasLyrics: Number(row.has_lyrics) === 1,
    addedAt: row.added_at,
  };
}

export function createDownloadJob(
  db: DatabaseSync,
  memberId: string,
  items: JobItemInput[],
  now: Date = new Date(),
): string {
  if (items.length < 1 || items.length > MAX_DOWNLOAD_JOB_ITEMS) {
    throw new Error(`曲は1〜${MAX_DOWNLOAD_JOB_ITEMS}件で指定してください`);
  }
  const globalActive = db.prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE status IN ('queued','running')").get() as { n: number };
  if (Number(globalActive.n) >= MAX_GLOBAL_ACTIVE_JOBS) {
    throw new Error("現在ダウンロード処理が混み合っています。時間を置いて再度お試しください");
  }
  const id = randomUUID();
  db.exec("BEGIN");
  try {
    db.prepare(
      "INSERT INTO download_jobs (id, member_id, status, created_at) VALUES (?, ?, 'queued', ?)",
    ).run(id, memberId, now.toISOString());
    const insertItem = db.prepare(
      "INSERT INTO download_items (id, job_id, position, url, uploader, candidate_title, status) VALUES (?, ?, ?, ?, ?, ?, 'queued')",
    );
    items.forEach((item, index) => {
      const uploader = item.uploader?.trim() || null;
      const title = item.title?.trim() || item.url;
      insertItem.run(randomUUID(), id, index, item.url, uploader, title);
    });
    db.exec("COMMIT");
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
  return id;
}

export function getDownloadJob(db: DatabaseSync, jobId: string): DownloadJob | null {
  const row = db
    .prepare("SELECT id, member_id, status, created_at, finished_at FROM download_jobs WHERE id = ?")
    .get(jobId) as JobRow | undefined;
  return row ? toJob(row) : null;
}

export function listQueuedJobIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT id FROM download_jobs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC")
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

export function resetInterruptedJobs(db: DatabaseSync): void {
  db.exec("UPDATE download_items SET status = 'queued' WHERE status = 'running'");
  db.exec("UPDATE download_jobs SET status = 'queued', finished_at = NULL WHERE status = 'running'");
}

export function listActiveJobs(db: DatabaseSync, memberId: string): DownloadJob[] {
  const rows = db
    .prepare(
      "SELECT id, member_id, status, created_at, finished_at FROM download_jobs WHERE member_id = ? AND status IN ('queued','running') ORDER BY created_at ASC, rowid ASC LIMIT 20",
    )
    .all(memberId) as JobRow[];
  return rows.map(toJob);
}

export function countPendingItems(db: DatabaseSync, memberId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM download_items i JOIN download_jobs j ON j.id = i.job_id WHERE j.member_id = ? AND j.status IN ('queued','running') AND i.status IN ('queued','running')")
    .get(memberId) as { n: number };
  return Number(row.n);
}

export function countActiveJobs(db: DatabaseSync, memberId: string): number {
  const row = db
    .prepare("SELECT COUNT(*) AS n FROM download_jobs WHERE member_id = ? AND status IN ('queued','running')")
    .get(memberId) as { n: number };
  return Number(row.n);
}

export function listJobItems(db: DatabaseSync, jobId: string): DownloadJobItem[] {
  const rows = db
    .prepare(
      "SELECT id, job_id, position, url, uploader, candidate_title, status, error, title, artist, album, has_art, has_lyrics, added_at FROM download_items WHERE job_id = ? ORDER BY position ASC, rowid ASC",
    )
    .all(jobId) as ItemRow[];
  return rows.map(toItem);
}

export function markJobRunning(db: DatabaseSync, jobId: string): boolean {
  const res = db
    .prepare("UPDATE download_jobs SET status = 'running', finished_at = NULL WHERE id = ? AND status = 'queued'")
    .run(jobId);
  return Number(res.changes) === 1;
}

export function markJobFinished(db: DatabaseSync, jobId: string, status: "done" | "failed", now: Date = new Date()): void {
  db.prepare("UPDATE download_jobs SET status = ?, finished_at = ? WHERE id = ?").run(status, now.toISOString(), jobId);
}

export function finishDownloadJob(
  db: DatabaseSync,
  jobId: string,
  status: "done" | "failed",
  notificationText: string,
  now: Date = new Date(),
): void {
  db.prepare(
    "UPDATE download_jobs SET status = ?, finished_at = ?, notification_text = ?, notified_at = NULL WHERE id = ?",
  ).run(status, now.toISOString(), notificationText, jobId);
}

export function markNotificationSent(db: DatabaseSync, jobId: string, now: Date = new Date()): void {
  db.prepare("UPDATE download_jobs SET notified_at = ? WHERE id = ?").run(now.toISOString(), jobId);
}

export function listPendingNotificationJobs(db: DatabaseSync): { id: string; memberId: string }[] {
  const rows = db
    .prepare(
      "SELECT id, member_id FROM download_jobs WHERE status IN ('done','failed') AND notified_at IS NULL AND notification_text IS NOT NULL ORDER BY finished_at ASC, rowid ASC",
    )
    .all() as { id: string; member_id: string }[];
  return rows.map((row) => ({ id: row.id, memberId: row.member_id }));
}

function getPendingNotification(db: DatabaseSync, jobId: string): { memberId: string; text: string } | null {
  const row = db
    .prepare(
      "SELECT member_id, notification_text FROM download_jobs WHERE id = ? AND notified_at IS NULL AND notification_text IS NOT NULL",
    )
    .get(jobId) as { member_id: string; notification_text: string } | undefined;
  return row ? { memberId: row.member_id, text: row.notification_text } : null;
}

export function markItemRunning(db: DatabaseSync, itemId: string): void {
  db.prepare("UPDATE download_items SET status = 'running', error = NULL, failed_at = NULL WHERE id = ?").run(itemId);
}

export function markItemDone(db: DatabaseSync, itemId: string, result: TrackResult, now: Date = new Date()): void {
  const at = now.toISOString();
  db.prepare(
    "UPDATE download_items SET status = 'done', error = NULL, failed_at = NULL, dismissed_at = NULL, title = ?, artist = ?, album = ?, has_art = ?, has_lyrics = ?, added_at = ? WHERE id = ?",
  ).run(
    result.title,
    result.artist,
    result.album,
    result.hasArt ? 1 : 0,
    result.hasLyrics ? 1 : 0,
    at,
    itemId,
  );
  db.prepare(
    "INSERT OR IGNORE INTO added_tracks (id, member_id, job_id, url, title, artist, album, has_art, has_lyrics, added_at) SELECT i.id, j.member_id, i.job_id, i.url, ?, ?, ?, ?, ?, ? FROM download_items i JOIN download_jobs j ON j.id = i.job_id WHERE i.id = ?",
  ).run(
    result.title,
    result.artist,
    result.album,
    result.hasArt ? 1 : 0,
    result.hasLyrics ? 1 : 0,
    at,
    itemId,
  );
}

export function markItemFailed(db: DatabaseSync, itemId: string, error: string, now: Date = new Date()): void {
  db.prepare(
    "UPDATE download_items SET status = 'failed', error = ?, failed_at = ?, dismissed_at = NULL WHERE id = ?",
  ).run(error, now.toISOString(), itemId);
}

type AddedRow = {
  id: string;
  job_id: string;
  url: string;
  title: string | null;
  artist: string | null;
  album: string | null;
  has_art: number;
  has_lyrics: number;
  added_at: string | null;
};

export function listAddedTracks(db: DatabaseSync, memberId: string, limit = 50): AddedTrack[] {
  const rows = db
    .prepare(
      "SELECT id, job_id, url, title, artist, album, has_art, has_lyrics, added_at FROM added_tracks WHERE member_id = ? ORDER BY added_at DESC, rowid DESC LIMIT ?",
    )
    .all(memberId, limit) as AddedRow[];
  return rows.map((row) => ({
    id: row.id,
    jobId: row.job_id,
    url: row.url,
    title: row.title ?? "",
    artist: row.artist ?? "",
    album: row.album ?? "",
    hasArt: Number(row.has_art) === 1,
    hasLyrics: Number(row.has_lyrics) === 1,
    addedAt: row.added_at ?? "",
  }));
}

export function pruneDownloadHistory(db: DatabaseSync, now: Date = new Date(), retentionDays = 90): number {
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
  const condition = "status IN ('done','failed') AND finished_at IS NOT NULL AND finished_at < ? AND (notified_at IS NOT NULL OR notification_text IS NULL)";
  const items = db
    .prepare(`DELETE FROM download_items WHERE job_id IN (SELECT id FROM download_jobs WHERE ${condition})`)
    .run(cutoff);
  const jobs = db.prepare(`DELETE FROM download_jobs WHERE ${condition}`).run(cutoff);
  return Number(items.changes) + Number(jobs.changes);
}

export function listFailedItems(db: DatabaseSync, memberId: string, limit = 20): FailedDownloadItem[] {
  const rows = db
    .prepare(
      "SELECT i.id, i.job_id, i.candidate_title, i.error, COALESCE(i.failed_at, j.finished_at, j.created_at) AS created_at FROM download_items i JOIN download_jobs j ON j.id = i.job_id WHERE j.member_id = ? AND i.status = 'failed' AND i.dismissed_at IS NULL AND j.status IN ('done','failed') ORDER BY COALESCE(i.failed_at, j.finished_at, j.created_at) DESC, i.rowid DESC LIMIT ?",
    )
    .all(memberId, limit) as {
    id: string;
    job_id: string;
    candidate_title: string;
    error: string | null;
    created_at: string;
  }[];
  return rows.map((row) => ({
    id: row.id,
    jobId: row.job_id,
    candidateTitle: row.candidate_title,
    error: row.error,
    createdAt: row.created_at,
  }));
}

export function cancelJob(db: DatabaseSync, memberId: string, jobId: string, now: Date = new Date()): "queued" | "running" | null {
  const job = getDownloadJob(db, jobId);
  if (!job || job.memberId !== memberId) return null;
  if (job.status === "queued") return cancelQueuedJob(db, memberId, jobId, now) ? "queued" : null;
  if (job.status === "running") {
    db.prepare("UPDATE download_jobs SET cancel_requested = 1 WHERE id = ? AND member_id = ? AND status = 'running'").run(jobId, memberId);
    return "running";
  }
  return null;
}

export function cancelQueuedJob(db: DatabaseSync, memberId: string, jobId: string, now: Date = new Date()): boolean {
  const job = getDownloadJob(db, jobId);
  if (!job || job.memberId !== memberId || job.status !== "queued") return false;
  const at = now.toISOString();
  db.exec("BEGIN");
  try {
    const res = db.prepare("UPDATE download_jobs SET status = 'failed', finished_at = ? WHERE id = ? AND member_id = ? AND status = 'queued'").run(at, jobId, memberId);
    if (Number(res.changes) !== 1) { db.exec("ROLLBACK"); return false; }
    db.prepare("UPDATE download_items SET status = 'failed', error = 'キャンセル', failed_at = ?, dismissed_at = ? WHERE job_id = ? AND status = 'queued'").run(at, at, jobId);
    db.exec("COMMIT");
    return true;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

export function findRetryItem(db: DatabaseSync, memberId: string, itemId: string): JobItemInput | null {
  const row = db
    .prepare(
      "SELECT i.url, i.uploader, i.candidate_title FROM download_items i JOIN download_jobs j ON j.id = i.job_id WHERE i.id = ? AND j.member_id = ? AND i.status = 'failed' AND i.dismissed_at IS NULL",
    )
    .get(itemId, memberId) as { url: string; uploader: string | null; candidate_title: string } | undefined;
  if (!row) return null;
  const item: JobItemInput = { url: row.url, title: row.candidate_title };
  if (row.uploader) item.uploader = row.uploader;
  return item;
}

export function dismissFailedItem(db: DatabaseSync, memberId: string, itemId: string, now: Date = new Date()): boolean {
  const res = db
    .prepare(
      "UPDATE download_items SET dismissed_at = ? WHERE id = ? AND status = 'failed' AND dismissed_at IS NULL AND job_id IN (SELECT id FROM download_jobs WHERE member_id = ?)",
    )
    .run(now.toISOString(), itemId, memberId);
  return Number(res.changes) === 1;
}

export type DownloadWorkerDeps = {
  db: DatabaseSync;
  remainingBytes(memberId: string): Promise<number>;
  processItem(url: string, memberId: string, uploader?: string): Promise<TrackResult>;
  rescan(): Promise<void>;
  notify(memberId: string, text: string): Promise<void>;
  publicUrl?: string;
  now?: () => Date;
  notificationRetryMs?: number;
  reportError?: (scope: string, err: unknown, context?: Record<string, unknown>) => void;
};

export type DownloadWorker = {
  enqueue(memberId: string, items: JobItemInput[]): string;
  resume(): void;
  idle(): Promise<void>;
};

function formatBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(2)}GB` : `${Math.max(0, Math.round(bytes / 1024 ** 2))}MB`;
}

function buildCompletionMessage(
  items: DownloadJobItem[],
  remaining: number | null,
  publicUrl?: string,
): string {
  const succeeded = items.filter((i) => i.status === "done");
  const failed = items.filter((i) => i.status === "failed");
  const lines = [`【Nosvel】曲の追加が完了しました（成功 ${succeeded.length} 曲 / 失敗 ${failed.length} 曲）`];
  const MAX_LISTED = 10;
  if (succeeded.length) {
    lines.push("追加:");
    for (const i of succeeded.slice(0, MAX_LISTED)) lines.push(`- ${i.artist ?? "Unknown"} - ${i.title ?? ""}`);
    if (succeeded.length > MAX_LISTED) lines.push(`…ほか ${succeeded.length - MAX_LISTED} 曲`);
  }
  if (failed.length) {
    lines.push("失敗:");
    for (const i of failed.slice(0, MAX_LISTED)) lines.push(`- ${i.candidateTitle}: ${i.error ?? "不明なエラー"}`);
    if (failed.length > MAX_LISTED) lines.push(`…ほか ${failed.length - MAX_LISTED} 曲`);
  }
  if (remaining !== null) lines.push(`残り容量: ${formatBytes(remaining)}`);
  if (publicUrl) lines.push(`${publicUrl.replace(/\/+$/, "")}/share/add`);
  return lines.join("\n");
}

export function createDownloadWorker(deps: DownloadWorkerDeps): DownloadWorker {
  const db = deps.db;
  const now = deps.now ?? (() => new Date());
  let tail: Promise<void> = Promise.resolve();
  const scheduled = new Set<string>();
  let notificationTimer: ReturnType<typeof setTimeout> | null = null;

  function scheduleNotificationRetry(): void {
    if (notificationTimer) return;
    notificationTimer = setTimeout(() => {
      notificationTimer = null;
      const pending = listPendingNotificationJobs(db);
      if (!pending.length) return;
      tail = tail
        .then(async () => {
          for (const job of pending) await deliverNotification(job.id);
        })
        .catch((err) => {
          console.error("notification retry failed", err);
          deps.reportError?.("SimpleX 通知再送", err);
        });
    }, deps.notificationRetryMs ?? 60_000);
    (notificationTimer as { unref?: () => void }).unref?.();
  }

  async function readRemaining(memberId: string): Promise<number | null> {
    try {
      return await deps.remainingBytes(memberId);
    } catch (err) {
      deps.reportError?.("残り容量取得", err);
      return null;
    }
  }

  async function deliverNotification(jobId: string): Promise<void> {
    const pending = getPendingNotification(db, jobId);
    if (!pending) return;
    try {
      await deps.notify(pending.memberId, pending.text);
      markNotificationSent(db, jobId, now());
    } catch (err) {
      console.error("notify failed", err);
      deps.reportError?.("SimpleX 通知", err);
      scheduleNotificationRetry();
    }
  }

  async function finalizeJob(
    jobId: string,
    memberId: string,
    finalItems: DownloadJobItem[],
    at: Date,
  ): Promise<void> {
    const failed = finalItems.filter((i) => i.status === "failed");
    if (failed.length) {
      deps.reportError?.(
        "曲の追加失敗",
        new Error(failed.map((i) => `${i.candidateTitle}: ${i.error ?? "不明なエラー"}`).join(" / ")),
      );
    }
    const remaining = await readRemaining(memberId);
    const status = finalItems.some((i) => i.status === "done") ? "done" : "failed";
    const text = buildCompletionMessage(finalItems, remaining, deps.publicUrl);
    finishDownloadJob(db, jobId, status, text, at);
    await deliverNotification(jobId);
  }

  async function runJob(jobId: string): Promise<void> {
    const job = getDownloadJob(db, jobId);
    if (!job || job.status !== "queued") return;
    if (!markJobRunning(db, jobId)) return;
    try {
      const items = listJobItems(db, jobId);
      let quotaFull = false;
      for (const item of items) {
        if (item.status !== "queued") continue;
        const cancelRow = db.prepare("SELECT cancel_requested FROM download_jobs WHERE id = ?").get(jobId) as { cancel_requested?: number } | undefined;
        if (Number(cancelRow?.cancel_requested ?? 0) === 1) {
          markItemFailed(db, item.id, "キャンセル", now());
          continue;
        }
        if (quotaFull) {
          markItemFailed(db, item.id, "容量の上限に達しました", now());
          continue;
        }
        let hasSpace = true;
        try {
          hasSpace = (await deps.remainingBytes(job.memberId)) > 0;
        } catch {
          hasSpace = true;
        }
        if (!hasSpace) {
          quotaFull = true;
          markItemFailed(db, item.id, "容量の上限に達しました", now());
          continue;
        }
        markItemRunning(db, item.id);
        try {
          const result = await deps.processItem(item.url, job.memberId, item.uploader ?? undefined);
          markItemDone(db, item.id, result, now());
        } catch (err) {
          markItemFailed(db, item.id, err instanceof Error ? err.message : String(err), now());
        }
      }
      const finalItems = listJobItems(db, jobId);
      if (finalItems.some((i) => i.status === "done")) {
        try {
          await deps.rescan();
        } catch (err) {
          console.error("scan failed", err);
          deps.reportError?.("Navidrome スキャン", err);
        }
      }
      await finalizeJob(jobId, job.memberId, finalItems, now());
    } catch (err) {
      console.error("download job crashed", err);
      deps.reportError?.("ダウンロードジョブ", err);
      const message = err instanceof Error ? err.message : String(err);
      const at = now();
      try {
        for (const item of listJobItems(db, jobId)) {
          if (item.status === "queued" || item.status === "running") {
            markItemFailed(db, item.id, `内部エラー: ${message}`, at);
          }
        }
        const finalItems = listJobItems(db, jobId);
        if (finalItems.some((i) => i.status === "done")) {
          try {
            await deps.rescan();
          } catch (rescanErr) {
            console.error("scan failed", rescanErr);
            deps.reportError?.("Navidrome スキャン", rescanErr);
          }
        }
        await finalizeJob(jobId, job.memberId, finalItems, at);
      } catch (cleanupErr) {
        console.error("download job cleanup failed", cleanupErr);
        deps.reportError?.("ダウンロードジョブ後処理", cleanupErr);
      }
    }
  }

  function schedule(jobId: string): void {
    if (scheduled.has(jobId)) return;
    scheduled.add(jobId);
    tail = tail
      .then(() => runJob(jobId), () => runJob(jobId))
      .catch((err) => console.error("download job failed", err))
      .finally(() => {
        scheduled.delete(jobId);
      });
  }

  return {
    enqueue(memberId, items) {
      pruneDownloadHistory(db, now());
      const id = createDownloadJob(db, memberId, items, now());
      schedule(id);
      return id;
    },
    resume() {
      pruneDownloadHistory(db, now());
      resetInterruptedJobs(db);
      for (const id of listQueuedJobIds(db)) schedule(id);
      const pending = listPendingNotificationJobs(db);
      if (pending.length) {
        tail = tail
          .then(async () => {
            for (const job of pending) await deliverNotification(job.id);
          })
          .catch((err) => {
            console.error("notification flush failed", err);
            deps.reportError?.("SimpleX 通知再送", err);
          });
      }
    },
    idle() {
      return tail;
    },
  };
}
