import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.js";
import type { NavidromeAdmin } from "./navidrome.js";
import type { AdminAlertDispatcher } from "./adminAlerts.js";
import type { PipelineJob, TrackResult } from "./pipeline.js";
import type { DownloadWorker } from "./downloadJobs.js";
import type { UploadWorker } from "./uploadJobs.js";
import { createDownloadWorker } from "./downloadJobs.js";
import { createUploadWorker } from "./uploadJobs.js";
import { createMemberUploads, createUploadFallbackStore } from "./memberUploads.js";
import { processUploadRemote } from "./mediaProcessor.js";
import type { CloudIngest } from "./cloudLibrary.js";

export type MediaWorkersDeps = {
  config: Pick<Config, "memberMusicRoot" | "uploadStageDir" | "mediaProcessorUrl" | "publicUrl" | "notificationRetryMs" | "processedDir">;
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "startScan">;
  alerts: Pick<AdminAlertDispatcher, "report">;
  pipeline: {
    process(job: PipelineJob): Promise<TrackResult>;
    processUpload(job: { jobId: string; stagedDir: string; memberMusicDir?: string; destDir?: string }): Promise<TrackResult>;
  };
  scanManager: { rescan(): Promise<void>; schedule(): void };
  downloadQueue: { run<T>(task: () => Promise<T>): Promise<T> };
  remainingBytes(memberId: string): Promise<number>;
  memberRootOf(memberId: string): string;
  notify(memberId: string, text: string): Promise<void>;
  cloud?: {
    ingest: CloudIngest;
    remainingQuota: (memberId: string) => number | null;
    storeFile?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ storedAs: string }>;
  };
};

export function createMediaWorkers(deps: MediaWorkersDeps): {
  downloadWorker: DownloadWorker;
  uploadWorker: UploadWorker;
  memberUploads: ReturnType<typeof createMemberUploads>;
} {
  const reportError = (scope: string, err: unknown, context?: Record<string, unknown>) => deps.alerts.report(scope, err, context);
  const processedJobDir = (jobId: string) => join(deps.config.processedDir, jobId);
  const cleanupDir = (dir: string) => {
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  };

  const downloadWorker = createDownloadWorker({
    db: deps.db,
    remainingBytes: deps.remainingBytes,
    processItem: (url, memberId, uploader) => {
      if (!deps.cloud) {
        return deps.downloadQueue.run(() =>
          deps.pipeline.process({
            jobId: randomUUID(),
            url,
            uploader,
            memberMusicDir: `${deps.memberRootOf(memberId)}/music`,
          }),
        );
      }
      return deps.downloadQueue.run(async () => {
        const jobId = randomUUID();
        const destDir = processedJobDir(jobId);
        try {
          const result = await deps.pipeline.process({ jobId, url, uploader, destDir });
          return await deps.cloud!.ingest.ingestResult(memberId, result);
        } finally {
          cleanupDir(destDir);
        }
      });
    },
    rescan: deps.cloud ? async () => {} : deps.scanManager.rescan,
    notify: deps.notify,
    publicUrl: deps.config.publicUrl,
    notificationRetryMs: deps.config.notificationRetryMs,
    reportError,
  });

  const uploadWorker = createUploadWorker({
    db: deps.db,
    uploadDir: deps.config.uploadStageDir,
    processStaged: (job) => {
      if (!deps.cloud) {
        return deps.config.mediaProcessorUrl
          ? processUploadRemote(deps.config.mediaProcessorUrl, { jobId: job.jobId, memberId: job.memberId })
          : deps.pipeline.processUpload({
              jobId: job.jobId,
              stagedDir: job.stagedDir,
              memberMusicDir: `${deps.memberRootOf(job.memberId)}/music`,
            });
      }
      const destDir = processedJobDir(job.jobId);
      return (async () => {
        try {
          const result = deps.config.mediaProcessorUrl
            ? await processUploadRemote(deps.config.mediaProcessorUrl, { jobId: job.jobId, memberId: job.memberId })
            : await deps.pipeline.processUpload({ jobId: job.jobId, stagedDir: job.stagedDir, destDir });
          return await deps.cloud!.ingest.ingestResult(job.memberId, result);
        } finally {
          cleanupDir(destDir);
        }
      })();
    },
    fallbackStore: deps.cloud
      ? (memberId, filename, stagedDir) => deps.cloud!.ingest.ingestFallback(memberId, filename, stagedDir)
      : createUploadFallbackStore(deps.config.memberMusicRoot),
    rescan: deps.cloud
      ? async () => {}
      : async () => {
          try {
            await deps.navidrome.startScan();
          } catch (err) {
            deps.scanManager.schedule();
            throw err;
          }
        },
    notify: deps.notify,
    reportError,
  });

  const memberUploads = createMemberUploads({
    db: deps.db,
    navidrome: deps.navidrome,
    memberMusicRoot: deps.config.memberMusicRoot,
    uploadStageDir: deps.config.uploadStageDir,
    enqueueJob: (jobId) => uploadWorker.enqueue(jobId),
    reportError: (scope, err) => deps.alerts.report(scope, err),
    ...(deps.cloud ? { remainingQuota: deps.cloud.remainingQuota } : {}),
    ...(deps.cloud?.storeFile ? { storeFile: deps.cloud.storeFile } : {}),
  });

  return { downloadWorker, uploadWorker, memberUploads };
}