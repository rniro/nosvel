import { describe, it, expect, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import {
  activeStagedBytes,
  createUploadJob,
  createUploadWorker,
  getUploadJob,
} from "../src/uploadJobs.js";
import type { TrackResult } from "../src/pipeline.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const alice = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const uploadDir = mkdtempSync(join(tmpdir(), "nosvel-upload-"));
  return { db, alice, uploadDir };
}

function stage(uploadDir: string, id: string) {
  const dir = join(uploadDir, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "song.mp3"), "data");
  return dir;
}

const result: TrackResult = {
  path: "/music/Artist/Album/song.mp3",
  title: "Song",
  artist: "Artist",
  album: "Album",
  hasArt: true,
  hasLyrics: false,
};

describe("upload jobs", () => {
  it("processes staged upload in background and reserves quota until done", async () => {
    const { db, alice, uploadDir } = setup();
    const id = createUploadJob(db, alice.id, "song.mp3", 4);
    const dir = stage(uploadDir, id);
    expect(activeStagedBytes(db, alice.id)).toBe(4);
    const notified: string[] = [];
    const processStaged = vi.fn(async () => result);
    const worker = createUploadWorker({
      db,
      uploadDir,
      processStaged,
      fallbackStore: async () => ({ storedAs: "song.mp3" }),
      rescan: async () => {},
      notify: async (_memberId, text) => { notified.push(text); },
    });
    worker.enqueue(id);
    await worker.idle();
    expect(processStaged).toHaveBeenCalledWith({ jobId: id, memberId: alice.id, stagedDir: dir });
    expect(getUploadJob(db, id)?.status).toBe("done");
    expect(existsSync(dir)).toBe(false);
    expect(activeStagedBytes(db, alice.id)).toBe(0);
    expect(notified[0]).toContain("Artist - Song");
    rmSync(uploadDir, { recursive: true, force: true });
  });

  it("falls back to storing the raw file if metadata processing fails", async () => {
    const { db, alice, uploadDir } = setup();
    const id = createUploadJob(db, alice.id, "song.mp3", 4);
    stage(uploadDir, id);
    const notified: string[] = [];
    const fallbackStore = vi.fn(async () => ({ storedAs: "song.mp3" }));
    const worker = createUploadWorker({
      db,
      uploadDir,
      processStaged: async () => { throw new Error("beets failed"); },
      fallbackStore,
      rescan: async () => {},
      notify: async (_memberId, text) => { notified.push(text); },
    });
    worker.enqueue(id);
    await worker.idle();
    expect(fallbackStore).toHaveBeenCalledTimes(1);
    expect(getUploadJob(db, id)?.status).toBe("done");
    expect(getUploadJob(db, id)?.error).toContain("beets failed");
    expect(notified[0]).toContain("そのまま追加");
    rmSync(uploadDir, { recursive: true, force: true });
  });

  it("keeps staged file and marks failure when fallback also fails", async () => {
    const { db, alice, uploadDir } = setup();
    const id = createUploadJob(db, alice.id, "song.mp3", 4);
    const dir = stage(uploadDir, id);
    const worker = createUploadWorker({
      db,
      uploadDir,
      processStaged: async () => { throw new Error("beets failed"); },
      fallbackStore: async () => { throw new Error("disk full"); },
      rescan: async () => {},
      notify: async () => {},
    });
    worker.enqueue(id);
    await worker.idle();
    expect(getUploadJob(db, id)?.status).toBe("failed");
    expect(existsSync(dir)).toBe(true);
    expect(activeStagedBytes(db, alice.id)).toBe(4);
    rmSync(uploadDir, { recursive: true, force: true });
  });
});
