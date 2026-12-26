import { randomUUID } from "node:crypto";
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

export type MediaWorkersDeps = {
  config: Pick<Config, "memberMusicRoot" | "uploadStageDir" | "mediaProcessorUrl" | "publicUrl" | "notificationRetryMs">;
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "startScan">;
  alerts: Pick<AdminAlertDispatcher, "report">;
  pipeline: {
    process(job: PipelineJob): Promise<TrackResult>;
    processUpload(job: { jobId: string; stagedDir: string; memberMusicDir: string }): Promise<TrackResult>;
  };
  scanManager: { rescan(): Promise<void>; schedule(): void };
  downloadQueue: { run<T>(task: () => Promise<T>): Promise<T> };
  remainingBytes(memberId: string): Promise<number>;
  memberRootOf(memberId: string): string;
  notify(memberId: string, text: string): Promise<void>;
};

export function createMediaWorkers(deps: MediaWorkersDeps): {
  downloadWorker: DownloadWorker;
  uploadWorker: UploadWorker;
  memberUploads: ReturnType<typeof createMemberUploads>;
} {
  const reportError = (scope: string, err: unknown, context?: Record<string, unknown>) => deps.alerts.report(scope, err, context);

  const downloadWorker = createDownloadWorker({
    db: deps.db,
    remainingBytes: deps.remainingBytes,
    processItem: (url, memberId, uploader) =>
      deps.downloadQueue.run(() =>
        deps.pipeline.process({
          jobId: randomUUID(),
          url,
          uploader,
          memberMusicDir: `${deps.memberRootOf(memberId)}/music`,
        }),
      ),
    rescan: deps.scanManager.rescan,
    notify: deps.notify,
    publicUrl: deps.config.publicUrl,
    notificationRetryMs: deps.config.notificationRetryMs,
    reportError,
  });

  const uploadWorker = createUploadWorker({
    db: deps.db,
    uploadDir: deps.config.uploadStageDir,
    processStaged: (job) =>
      deps.config.mediaProcessorUrl
        ? processUploadRemote(deps.config.mediaProcessorUrl, { jobId: job.jobId, memberId: job.memberId })
        : deps.pipeline.processUpload({
            jobId: job.jobId,
            stagedDir: job.stagedDir,
            memberMusicDir: `${deps.memberRootOf(job.memberId)}/music`,
          }),
    fallbackStore: createUploadFallbackStore(deps.config.memberMusicRoot),
    rescan: async () => {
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
  });

  return { downloadWorker, uploadWorker, memberUploads };
}