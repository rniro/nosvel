import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { setLicensePlan } from "../src/licenses.js";
import { createUploadJob } from "../src/uploadJobs.js";
import { createMediaWorkers } from "../src/mediaWorkers.js";

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-media-workers-")));
  const musicRoot = join(root, "member");
  const uploadStageDir = join(root, "uploads");
  mkdirSync(musicRoot, { recursive: true });
  mkdirSync(uploadStageDir, { recursive: true });
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  setLicensePlan(db, member.id, "custom", 1024 * 1024);
  const navidrome = { startScan: vi.fn(async () => {}) };
  const alerts = { report: vi.fn(() => "alert-1") };
  const pipeline = {
    process: vi.fn(async () => ({
      path: "/music/member/${member.id}/music/Artist/Album/song.mp3",
      title: "Song",
      artist: "Artist",
      album: "Album",
      hasArt: false,
      hasLyrics: false,
    })),
    processUpload: vi.fn(async () => ({
      path: "/music/member/${member.id}/music/Artist/Album/song.mp3",
      title: "Song",
      artist: "Artist",
      album: "Album",
      hasArt: false,
      hasLyrics: false,
    })),
  };
  const scanManager = { rescan: vi.fn(async () => {}), schedule: vi.fn() };
  const downloadQueue = { run: vi.fn(async <T>(task: () => Promise<T>): Promise<T> => task()) };
  const notify = vi.fn(async () => {});
  const config = {
    memberMusicRoot: musicRoot,
    uploadStageDir,
    mediaProcessorUrl: null,
    publicUrl: "https://example.test",
    notificationRetryMs: 1000,
  };
  const workers = createMediaWorkers({
    config,
    db,
    navidrome,
    alerts,
    pipeline: pipeline as never,
    scanManager,
    downloadQueue,
    remainingBytes: async () => 1024 * 1024,
    memberRootOf: (memberId) => `${musicRoot}/${memberId}`,
    notify,
  });
  return { root, musicRoot, uploadStageDir, db, member, navidrome, alerts, pipeline, scanManager, downloadQueue, notify, workers };
}

describe("media workers wiring", () => {
  it("runs upload jobs through the upload pipeline and rescans after success", async () => {
    const { root, uploadStageDir, db, member, navidrome, pipeline, notify, workers } = setup();
    try {
      const jobId = createUploadJob(db, member.id, "song.mp3", 4);
      workers.uploadWorker.enqueue(jobId);
      await workers.uploadWorker.idle();
      expect(pipeline.processUpload).toHaveBeenCalledWith({
        jobId,
        stagedDir: join(uploadStageDir, jobId),
        memberMusicDir: expect.stringContaining(`${member.id}/music`),
      });
      expect(pipeline.process).not.toHaveBeenCalled();
      expect(navidrome.startScan).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(member.id, expect.stringContaining("アップロードした曲を追加しました"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("runs download jobs through the configured queue and pipeline", async () => {
    const { root, db, member, pipeline, scanManager, downloadQueue, notify, workers } = setup();
    try {
      const jobId = workers.downloadWorker.enqueue(member.id, [
        { url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Uploader" },
      ]);
      expect(jobId).toBeTruthy();
      await workers.downloadWorker.idle();
      expect(downloadQueue.run).toHaveBeenCalled();
      expect(pipeline.process).toHaveBeenCalledWith(expect.objectContaining({
        url: "https://www.youtube.com/watch?v=abcdefghijk",
        uploader: "Uploader",
      }));
      expect(scanManager.rescan).toHaveBeenCalled();
      expect(notify).toHaveBeenCalledWith(member.id, expect.stringContaining("曲の追加が完了しました"));
      expect(db).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("exposes member uploads wired to the upload worker", async () => {
    const { root, musicRoot, member, navidrome, workers } = setup();
    try {
      const result = await workers.memberUploads.uploadFile(member.id, "song.mp3", new Uint8Array([1, 2]));
      expect(result).toEqual({ storedAs: "song.mp3" });
      expect(existsSync(join(musicRoot, member.id, "music", "song.mp3"))).toBe(true);
      expect(navidrome.startScan).toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});