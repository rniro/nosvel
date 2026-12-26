import { describe, it, expect, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { setLicensePlan } from "../src/licenses.js";
import { activeStagedBytes, getUploadJob } from "../src/uploadJobs.js";
import { createMemberUploads, createUploadFallbackStore } from "../src/memberUploads.js";

function setup(quotaBytes = 100) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "nosvel-member-uploads-")));
  const musicRoot = join(root, "music");
  const stage = join(root, "stage");
  mkdirSync(musicRoot, { recursive: true });
  mkdirSync(stage, { recursive: true });
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  setLicensePlan(db, member.id, "custom", quotaBytes);
  const navidrome = { startScan: vi.fn(async () => {}) };
  const enqueueJob = vi.fn();
  const reportError = vi.fn();
  const validateAudio = vi.fn(async () => {});
  const uploads = createMemberUploads({
    db,
    navidrome,
    memberMusicRoot: musicRoot,
    uploadStageDir: stage,
    enqueueJob,
    reportError,
    validateAudio,
  });
  return { root, musicRoot, stage, db, member, navidrome, enqueueJob, reportError, validateAudio, uploads };
}

function streamOf(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe("member uploads", () => {
  it("stores direct uploads within quota and scans the library", async () => {
    const { root, musicRoot, db, member, navidrome, uploads } = setup(10);
    try {
      const result = await uploads.uploadFile(member.id, "song.mp3", new Uint8Array([1, 2, 3]));
      expect(result).toEqual({ storedAs: "song.mp3" });
      expect(existsSync(join(musicRoot, member.id, "music", "song.mp3"))).toBe(true);
      expect(navidrome.startScan).toHaveBeenCalledTimes(1);
      await expect(
        uploads.uploadFile(member.id, "too-big.mp3", new Uint8Array(8)),
      ).rejects.toThrow("quota exceeded");
      expect(db).toBeTruthy();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stages streamed uploads, validates media, creates a queued job and enqueues it", async () => {
    const { root, stage, db, member, enqueueJob, validateAudio, uploads } = setup(10);
    try {
      const result = await uploads.uploadStream(
        member.id,
        "My Song.mp3",
        streamOf(new Uint8Array([1, 2, 3, 4])),
        4,
      );
      expect(result).toEqual({ storedAs: "My Song.mp3" });
      expect(validateAudio).toHaveBeenCalledWith(
        expect.stringContaining("My Song.mp3"),
        ".mp3",
      );
      expect(enqueueJob).toHaveBeenCalledTimes(1);
      const jobId = enqueueJob.mock.calls[0][0] as string;
      expect(getUploadJob(db, jobId)?.status).toBe("queued");
      expect(activeStagedBytes(db, member.id)).toBe(4);
      expect(existsSync(join(stage, jobId, "My Song.mp3"))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("removes staged files when media validation fails", async () => {
    const { root, stage, db, member, enqueueJob, validateAudio, uploads } = setup(10);
    validateAudio.mockRejectedValueOnce(new Error("invalid media"));
    try {
      await expect(
        uploads.uploadStream(member.id, "bad.mp3", streamOf(new Uint8Array([1, 2])), 2),
      ).rejects.toThrow("invalid media");
      expect(enqueueJob).not.toHaveBeenCalled();
      expect(activeStagedBytes(db, member.id)).toBe(0);
      expect(readdirSync(stage)).toEqual([]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stores fallback copies safely and rejects staged symlinks", async () => {
    const { root, musicRoot, member } = setup(100);
    try {
      const stagedDir = join(root, "staged");
      mkdirSync(stagedDir);
      writeFileSync(join(stagedDir, "song.mp3"), "abc");
      const fallbackStore = createUploadFallbackStore(musicRoot);
      const result = await fallbackStore(member.id, "song.mp3", stagedDir);
      expect(result).toEqual({ storedAs: "song.mp3" });
      expect(existsSync(join(musicRoot, member.id, "music", "song.mp3"))).toBe(true);

      const target = join(root, "outside.mp3");
      writeFileSync(target, "outside");
      symlinkSync(target, join(stagedDir, "link.mp3"));
      await expect(
        fallbackStore(member.id, "link.mp3", stagedDir),
      ).rejects.toThrow("staged file is not a regular file");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});