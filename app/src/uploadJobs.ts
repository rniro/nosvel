import { rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { TrackResult } from "./pipeline.js";

export type UploadJobStatus = "queued" | "running" | "done" | "failed";

export type UploadJob = {
  id: string;
  memberId: string;
  filename: string;
  sizeBytes: number;
  status: UploadJobStatus;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
};

type Row = {
  id: string;
  member_id: string;
  filename: string;
  size_bytes: number;
  status: UploadJobStatus;
  error: string | null;
  created_at: string;
  finished_at: string | null;
};

function toJob(row: Row): UploadJob {
  return {
    id: row.id,
    memberId: row.member_id,
    filename: row.filename,
    sizeBytes: Number(row.size_bytes),
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

export function createUploadJob(
  db: DatabaseSync,
  memberId: string,
  filename: string,
  sizeBytes: number,
  id: string = randomUUID(),
  now: Date = new Date(),
): string {
  db.prepare(
    "INSERT INTO upload_jobs (id, member_id, filename, size_bytes, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)",
  ).run(id, memberId, filename, sizeBytes, now.toISOString());
  return id;
}

export function activeStagedBytes(db: DatabaseSync, memberId: string): number {
  const row = db
    .prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM upload_jobs WHERE member_id = ? AND status IN ('queued','running','failed')")
    .get(memberId) as { n: number };
  return Number(row.n);
}

export function getUploadJob(db: DatabaseSync, id: string): UploadJob | null {
  const row = db
    .prepare("SELECT id, member_id, filename, size_bytes, status, error, created_at, finished_at FROM upload_jobs WHERE id = ?")
    .get(id) as Row | undefined;
  return row ? toJob(row) : null;
}

export function listUploadJobs(db: DatabaseSync, memberId: string, limit = 10): UploadJob[] {
  const rows = db
    .prepare("SELECT id, member_id, filename, size_bytes, status, error, created_at, finished_at FROM upload_jobs WHERE member_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?")
    .all(memberId, limit) as Row[];
  return rows.map(toJob);
}

export function listQueuedUploadJobIds(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT id FROM upload_jobs WHERE status = 'queued' ORDER BY created_at ASC, rowid ASC")
    .all() as { id: string }[];
  return rows.map((r) => r.id);
}

export function resetInterruptedUploadJobs(db: DatabaseSync): void {
  db.exec("UPDATE upload_jobs SET status = 'queued', finished_at = NULL WHERE status = 'running'");
}

function markRunning(db: DatabaseSync, id: string): boolean {
  const res = db.prepare("UPDATE upload_jobs SET status = 'running', error = NULL WHERE id = ? AND status = 'queued'").run(id);
  return Number(res.changes) === 1;
}

function markFinished(
  db: DatabaseSync,
  id: string,
  status: "done" | "failed",
  error: string | null,
  now: Date,
): void {
  db.prepare("UPDATE upload_jobs SET status = ?, error = ?, finished_at = ? WHERE id = ?").run(status, error, now.toISOString(), id);
}

export function deleteUploadJobRows(db: DatabaseSync, id: string): void {
  db.prepare("DELETE FROM upload_jobs WHERE id = ?").run(id);
}

export type UploadWorkerDeps = {
  db: DatabaseSync;
  uploadDir: string;
  processStaged(job: { jobId: string; memberId: string; stagedDir: string }): Promise<TrackResult>;
  fallbackStore(memberId: string, filename: string, stagedDir: string): Promise<{ storedAs: string }>;
  rescan(): Promise<void>;
  notify(memberId: string, text: string): Promise<void>;
  now?: () => Date;
  reportError?: (scope: string, err: unknown, context?: Record<string, unknown>) => void;
};

export type UploadWorker = {
  enqueue(jobId: string): void;
  resume(): void;
  idle(): Promise<void>;
};

export function createUploadWorker(deps: UploadWorkerDeps): UploadWorker {
  const db = deps.db;
  const now = deps.now ?? (() => new Date());
  const scheduled = new Set<string>();
  let tail: Promise<void> = Promise.resolve();

  async function deliver(memberId: string, text: string): Promise<void> {
    try {
      await deps.notify(memberId, text);
    } catch (err) {
      deps.reportError?.("SimpleX メンバー通知", err);
    }
  }

  async function runJob(jobId: string): Promise<void> {
    const job = getUploadJob(db, jobId);
    if (!job || job.status !== "queued") return;
    if (!markRunning(db, jobId)) return;
    const stagedDir = `${deps.uploadDir}/${jobId}`;
    try {
      const result = await deps.processStaged({ jobId, memberId: job.memberId, stagedDir });
      try {
        await deps.rescan();
      } catch (err) {
        deps.reportError?.("Navidrome スキャン", err);
      }
      rmSync(stagedDir, { recursive: true, force: true });
      markFinished(db, jobId, "done", null, now());
      await deliver(
        job.memberId,
        `【Nosvel】アップロードした曲を追加しました: ${result.artist} - ${result.title}`,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      deps.reportError?.("音源アップロード処理", err, { jobId });
      try {
        const fallback = await deps.fallbackStore(job.memberId, job.filename, stagedDir);
        try {
          await deps.rescan();
        } catch (scanErr) {
          deps.reportError?.("Navidrome スキャン", scanErr);
        }
        rmSync(stagedDir, { recursive: true, force: true });
        markFinished(db, jobId, "done", message, now());
        await deliver(
          job.memberId,
          `【Nosvel】メタデータ取得に失敗したため、ファイルをそのまま追加しました: ${fallback.storedAs}`,
        );
      } catch (fallbackErr) {
        const fallbackMessage = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
        deps.reportError?.("音源アップロード退避保存", fallbackErr, { jobId });
        markFinished(db, jobId, "failed", `${message} / ${fallbackMessage}`, now());
        await deliver(job.memberId, "【Nosvel】アップロードした曲を追加できませんでした。管理者へ連絡してください。");
      }
    }
  }

  function schedule(jobId: string): void {
    if (scheduled.has(jobId)) return;
    scheduled.add(jobId);
    tail = tail
      .then(() => runJob(jobId), () => runJob(jobId))
      .catch((err) => deps.reportError?.("アップロードジョブ", err, { jobId }))
      .finally(() => {
        scheduled.delete(jobId);
      });
  }

  return {
    enqueue(jobId: string) {
      schedule(jobId);
    },
    resume() {
      resetInterruptedUploadJobs(db);
      for (const jobId of listQueuedUploadJobIds(db)) schedule(jobId);
    },
    idle() {
      return tail;
    },
  };
}
