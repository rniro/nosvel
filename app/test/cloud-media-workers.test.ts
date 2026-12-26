import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { setLicensePlan } from "../src/licenses.js";
import { createUploadJob, getUploadJob } from "../src/uploadJobs.js";
import { createMediaWorkers } from "../src/mediaWorkers.js";

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-cloud-workers-")));
  const musicRoot = join(root, "member");
  const uploadStageDir = join(root, "uploads");
  const processedDir = join(root, "processed");
  mkdirSync(musicRoot, { recursive: true });
  mkdirSync(uploadStageDir, { recursive: true });
  mkdirSync(processedDir, { recursive: true });
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  setLicensePlan(db, member.id, "custom", 1024 * 1024);
  const navidrome = { startScan: vi.fn(async () => {}) };
  const alerts = { report: vi.fn(() => "alert-1") };
  const result = { path: "", title: "Song", artist: "Artist", album: "Album", hasArt: false, hasLyrics: false };
  const pipeline = {
    process: vi.fn(async (job: { jobId: string; destDir?: string }) => {
      const dir = job.destDir!;
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "song.mp3");
      writeFileSync(path, "audio");
      return { ...result, path };
    }),
    processUpload: vi.fn(async (job: { jobId: string; destDir?: string }) => {
      const dir = job.destDir!;
      mkdirSync(dir, { recursive: true });
      const path = join(dir, "song.mp3");
      writeFileSync(path, "audio");
      return { ...result, path };
    }),
  };
  const ingest = {
    ingestResult: vi.fn(async (_memberId: string, r: typeof result) => ({ ...r, hasLyrics: false })),
    ingestFallback: vi.fn(async () => ({ storedAs: "raw.mp3" })),
    ingestBytes: vi.fn(async () => ({ storedAs: "direct.mp3" })),
  };
  const scanManager = { rescan: vi.fn(async () => {}), schedule: vi.fn() };
  const downloadQueue = { run: vi.fn(async <T>(task: () => Promise<T>): Promise<T> => task()) };
  const notify = vi.fn(async () => {});
  const remainingQuota = vi.fn(() => 9000);
  const storeFile = vi.fn(async () => ({ storedAs: "direct.mp3" }));
  const workers = createMediaWorkers({
    config: {
      memberMusicRoot: musicRoot,
      uploadStageDir,
      processedDir,
      mediaProcessorUrl: null,
      publicUrl: "https://example.test",
      notificationRetryMs: 1000,
    },
    db,
    navidrome,
    alerts,
    pipeline: pipeline as never,
    scanManager,
    downloadQueue,
    remainingBytes: async () => 1024 * 1024,
    memberRootOf: (memberId) => `${musicRoot}/${memberId}`,
    notify,
    cloud: { ingest: ingest as never, remainingQuota, storeFile },
  });
  return { root, musicRoot, uploadStageDir, processedDir, db, member, navidrome, alerts, pipeline, ingest, scanManager, downloadQueue, notify, remainingQuota, storeFile, workers };
}

describe("cloud media workers", () => {
  it("downloads to processed dir, ingests to cloud, avoids Navidrome scan and cleans up", async () => {
    const s = setup();
    try {
      const jobId = s.workers.downloadWorker.enqueue(s.member.id, [
        { url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Uploader" },
      ]);
      expect(jobId).toBeTruthy();
      await s.workers.downloadWorker.idle();
      expect(s.downloadQueue.run).toHaveBeenCalled();
      const job = s.pipeline.process.mock.calls[0][0] as { destDir: string; memberMusicDir?: string };
      expect(job.destDir).toContain(s.processedDir);
      expect(job.memberMusicDir).toBeUndefined();
      expect(s.ingest.ingestResult).toHaveBeenCalledWith(s.member.id, expect.objectContaining({ title: "Song" }));
      expect(existsSync(job.destDir)).toBe(false);
      expect(s.navidrome.startScan).not.toHaveBeenCalled();
      expect(s.scanManager.rescan).not.toHaveBeenCalled();
      expect(s.notify).toHaveBeenCalledWith(s.member.id, expect.stringContaining("曲の追加が完了しました"));
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("uploads through processed dir, ingests to cloud and cleans up", async () => {
    const s = setup();
    try {
      const jobId = createUploadJob(s.db, s.member.id, "song.mp3", 4);
      s.workers.uploadWorker.enqueue(jobId);
      await s.workers.uploadWorker.idle();
      const job = s.pipeline.processUpload.mock.calls[0][0] as { destDir: string; stagedDir: string };
      expect(job.destDir).toBe(join(s.processedDir, jobId));
      expect(s.ingest.ingestResult).toHaveBeenCalledWith(s.member.id, expect.objectContaining({ title: "Song" }));
      expect(existsSync(job.destDir)).toBe(false);
      expect(s.navidrome.startScan).not.toHaveBeenCalled();
      expect(s.notify).toHaveBeenCalledWith(s.member.id, expect.stringContaining("アップロードした曲を追加しました"));
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("falls back to cloud ingest of the staged file when processing fails", async () => {
    const s = setup();
    try {
      s.pipeline.processUpload.mockRejectedValueOnce(new Error("metadata failed"));
      const jobId = createUploadJob(s.db, s.member.id, "raw.mp3", 4);
      const stagedDir = join(s.uploadStageDir, jobId);
      mkdirSync(stagedDir, { recursive: true });
      writeFileSync(join(stagedDir, "raw.mp3"), "raw");
      s.workers.uploadWorker.enqueue(jobId);
      await s.workers.uploadWorker.idle();
      expect(s.ingest.ingestFallback).toHaveBeenCalledWith(s.member.id, "raw.mp3", stagedDir);
      expect(s.ingest.ingestResult).not.toHaveBeenCalled();
      expect(existsSync(stagedDir)).toBe(false);
      expect(existsSync(join(s.processedDir, jobId))).toBe(false);
      expect(getUploadJob(s.db, jobId)?.status).toBe("done");
      expect(s.notify).toHaveBeenCalledWith(s.member.id, expect.stringContaining("raw.mp3"));
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });

  it("uses cloud quota and storeFile for direct uploads without writing to member music dir", async () => {
    const s = setup();
    try {
      const res = await s.workers.memberUploads.uploadFile(s.member.id, "direct.mp3", new Uint8Array([1, 2]));
      expect(res).toEqual({ storedAs: "direct.mp3" });
      expect(s.remainingQuota).toHaveBeenCalledWith(s.member.id);
      expect(s.storeFile).toHaveBeenCalledWith(s.member.id, "direct.mp3", new Uint8Array([1, 2]));
      expect(existsSync(join(s.musicRoot, s.member.id))).toBe(false);
    } finally {
      rmSync(s.root, { recursive: true, force: true });
    }
  });
});
