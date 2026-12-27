import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import {
  createDownloadJob,
  createDownloadWorker,
  dismissAllFailedItems,
  dismissFailedItem,
  findRetryItem,
  finishDownloadJob,
  getDownloadJob,
  listActiveJobs,
  listAddedTracks,
  listFailedItems,
  listJobItems,
  listQueuedJobIds,
  markItemDone,
  markItemFailed,
  markItemRunning,
  markJobFinished,
  markJobRunning,
  pruneDownloadHistory,
} from "../src/downloadJobs.js";
import type { TrackResult } from "../src/pipeline.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const alice = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const bob = createMember(db, { navidromeUserId: "nd-2", username: "bob" });
  return { db, alice, bob };
}

const track = (name: string): TrackResult => ({
  path: "/music/" + name + ".m4a",
  title: "Title " + name,
  artist: "Artist",
  album: "Album",
  hasArt: true,
  hasLyrics: false,
});

const jobStatus = (db: ReturnType<typeof openDb>, id: string) =>
  (db.prepare("SELECT status FROM download_jobs WHERE id = ?").get(id) as { status: string }).status;

describe("download jobs", () => {
  it("creates jobs with queued items and separates history by member", () => {
    const { db, alice, bob } = setup();
    const job = createDownloadJob(db, alice.id, [
      { url: "https://www.youtube.com/watch?v=a", uploader: "Artist A", title: "Song A" },
    ]);
    expect(listQueuedJobIds(db)).toEqual([job]);
    expect(listActiveJobs(db, alice.id).map((j) => j.id)).toEqual([job]);
    const items = listJobItems(db, job);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ position: 0, uploader: "Artist A", candidateTitle: "Song A", status: "queued" });
    expect(() => createDownloadJob(db, alice.id, [])).toThrow();
    expect(() => createDownloadJob(db, alice.id, Array.from({ length: 5001 }, (_, i) => ({ url: "https://youtu.be/" + i })))).toThrow();

    markItemDone(db, items[0].id, track("A"));
    markJobFinished(db, job, "done");
    const bobJob = createDownloadJob(db, bob.id, [{ url: "https://www.youtube.com/watch?v=b", title: "Song B" }]);
    const [bobItem] = listJobItems(db, bobJob);
    markItemDone(db, bobItem.id, track("B"));
    expect(listAddedTracks(db, alice.id).map((t) => t.title)).toEqual(["Title A"]);
    expect(listAddedTracks(db, bob.id).map((t) => t.title)).toEqual(["Title B"]);
  });

  it("lists finished failed items by failure time and supports retry/dismiss", () => {
    const { db, alice, bob } = setup();
    const job = createDownloadJob(db, alice.id, [
      { url: "https://www.youtube.com/watch?v=a", uploader: "Artist A", title: "Song A" },
      { url: "https://www.youtube.com/watch?v=b", title: "Song B" },
    ]);
    const items = listJobItems(db, job);
    markItemFailed(db, items[1].id, "download failed", new Date("2026-01-01T00:00:00Z"));
    markJobFinished(db, job, "failed", new Date("2026-01-01T00:01:00Z"));
    const activeJob = createDownloadJob(db, alice.id, [{ url: "https://www.youtube.com/watch?v=d", title: "Active fail" }]);
    const [activeItem] = listJobItems(db, activeJob);
    markItemFailed(db, activeItem.id, "active transient");
    const job2 = createDownloadJob(db, alice.id, [
      { url: "https://www.youtube.com/watch?v=e", title: "Song E" },
      { url: "https://www.youtube.com/watch?v=f", title: "Song F" },
    ]);
    const items2 = listJobItems(db, job2);
    markItemFailed(db, items2[0].id, "err E", new Date("2026-02-01T00:00:00Z"));
    markItemFailed(db, items2[1].id, "err F", new Date("2026-02-02T00:00:00Z"));
    markJobFinished(db, job2, "failed", new Date("2026-02-02T00:01:00Z"));
    const bobJob = createDownloadJob(db, bob.id, [{ url: "https://www.youtube.com/watch?v=c", title: "Song C" }]);
    const [bobItem] = listJobItems(db, bobJob);
    markItemFailed(db, bobItem.id, "bob failed");
    markJobFinished(db, bobJob, "failed");
    const failed = listFailedItems(db, alice.id);
    expect(failed.map((f) => f.candidateTitle)).toEqual(["Song F", "Song E", "Song B"]);
    expect(failed.find((f) => f.candidateTitle === "Song B")).toMatchObject({ error: "download failed" });
    expect(findRetryItem(db, alice.id, items2[0].id)).toEqual({
      url: "https://www.youtube.com/watch?v=e",
      title: "Song E",
    });
    expect(findRetryItem(db, bob.id, items2[0].id)).toBeNull();
    expect(dismissFailedItem(db, bob.id, items2[0].id)).toBe(false);
    expect(dismissFailedItem(db, alice.id, items2[0].id)).toBe(true);
    expect(listFailedItems(db, alice.id).map((f) => f.candidateTitle)).toEqual(["Song F", "Song B"]);
    expect(dismissAllFailedItems(db, bob.id)).toBe(1);
    expect(listFailedItems(db, bob.id)).toEqual([]);
    expect(dismissAllFailedItems(db, alice.id)).toBe(2);
    expect(listFailedItems(db, alice.id)).toEqual([]);
    expect(dismissAllFailedItems(db, alice.id)).toBe(0);
  });

  it("claims a queued job only once", () => {
    const { db, alice } = setup();
    const job = createDownloadJob(db, alice.id, [{ url: "https://www.youtube.com/watch?v=a", title: "A" }]);
    expect(markJobRunning(db, job)).toBe(true);
    expect(markJobRunning(db, job)).toBe(false);
  });

  it("runs queued jobs serially and notifies completion", async () => {
    const { db, alice } = setup();
    const calls: string[] = [];
    let active = 0;
    let maxActive = 0;
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    const rescan = vi.fn(async () => {});
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async (url) => {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
        calls.push(url);
        return track(url.slice(-1));
      },
      rescan,
      notify,
      publicUrl: "https://example.test",
    });
    const job1 = worker.enqueue(alice.id, [{ url: "https://www.youtube.com/watch?v=a", uploader: "Artist A", title: "A" }]);
    const job2 = worker.enqueue(alice.id, [{ url: "https://www.youtube.com/watch?v=b", uploader: "Artist B", title: "B" }]);
    await worker.idle();
    expect(calls).toEqual(["https://www.youtube.com/watch?v=a", "https://www.youtube.com/watch?v=b"]);
    expect(maxActive).toBe(1);
    expect(rescan).toHaveBeenCalledTimes(2);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0][1]).toContain("成功 1 曲 / 失敗 0 曲");
    expect(notify.mock.calls[0][1]).toContain("Artist - Title a");
    expect(notify.mock.calls[0][1]).toContain("https://example.test/share/add");
    expect(jobStatus(db, job1)).toBe("done");
    expect(jobStatus(db, job2)).toBe("done");
    expect(listAddedTracks(db, alice.id)).toHaveLength(2);
  });

  it("continues after an item failure and marks an all-failed job failed", async () => {
    const { db, alice } = setup();
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    const rescan = vi.fn(async () => {});
    const reportError = vi.fn();
    const processItem = vi.fn(async (url: string) => {
      if (url.endsWith("=b")) throw new Error("download boom");
      return track(url.slice(-1));
    });
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem,
      rescan,
      notify,
      publicUrl: "https://example.test",
      reportError,
    });
    const job = worker.enqueue(alice.id, [
      { url: "https://www.youtube.com/watch?v=a", title: "A" },
      { url: "https://www.youtube.com/watch?v=b", title: "B" },
      { url: "https://www.youtube.com/watch?v=c", title: "C" },
    ]);
    await worker.idle();
    expect(processItem).toHaveBeenCalledTimes(3);
    expect(rescan).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toContain("成功 2 曲 / 失敗 1 曲");
    expect(notify.mock.calls[0][1]).toContain("download boom");
    expect(reportError).toHaveBeenCalledWith("曲の追加失敗", expect.any(Error));
    expect(String(reportError.mock.calls[0][1])).toContain("download boom");
    expect(jobStatus(db, job)).toBe("done");

    const failNotify = vi.fn(async (_memberId: string, _text: string) => {});
    const failRescan = vi.fn(async () => {});
    const failWorker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async () => { throw new Error("always fails"); },
      rescan: failRescan,
      notify: failNotify,
    });
    const failedJob = failWorker.enqueue(alice.id, [{ url: "https://www.youtube.com/watch?v=z", title: "Z" }]);
    await failWorker.idle();
    expect(jobStatus(db, failedJob)).toBe("failed");
    expect(failRescan).not.toHaveBeenCalled();
    expect(failNotify).toHaveBeenCalledTimes(1);
    expect(failNotify.mock.calls[0][1]).toContain("成功 0 曲 / 失敗 1 曲");
  });

  it("fails remaining items without downloading when capacity is full", async () => {
    const { db, alice } = setup();
    const processItem = vi.fn(async () => track("x"));
    const rescan = vi.fn(async () => {});
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    const remainingBytes = vi.fn(async () => 0);
    const worker = createDownloadWorker({
      db,
      remainingBytes,
      processItem,
      rescan,
      notify,
    });
    const job = worker.enqueue(alice.id, [
      { url: "https://www.youtube.com/watch?v=a", title: "A" },
      { url: "https://www.youtube.com/watch?v=b", title: "B" },
    ]);
    await worker.idle();
    expect(processItem).not.toHaveBeenCalled();
    expect(rescan).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toContain("成功 0 曲 / 失敗 2 曲");
    expect(notify.mock.calls[0][1]).toContain("容量");
    expect(remainingBytes).toHaveBeenCalledTimes(2);
    expect(listJobItems(db, job).every((i) => i.status === "failed" && i.error?.includes("容量"))).toBe(true);
    expect(jobStatus(db, job)).toBe("failed");
  });

  it("resumes interrupted running jobs", async () => {
    const { db, alice } = setup();
    const job = createDownloadJob(db, alice.id, [
      { url: "https://www.youtube.com/watch?v=a", title: "A" },
      { url: "https://www.youtube.com/watch?v=b", title: "B" },
    ]);
    markJobRunning(db, job);
    const [first] = listJobItems(db, job);
    markItemRunning(db, first.id);
    const calls: string[] = [];
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async (url) => { calls.push(url); return track(url.slice(-1)); },
      rescan: async () => {},
      notify: async () => {},
    });
    worker.resume();
    await worker.idle();
    expect(calls).toEqual(["https://www.youtube.com/watch?v=a", "https://www.youtube.com/watch?v=b"]);
    expect(jobStatus(db, job)).toBe("done");
  });

  it("resumes a job with one done item and one interrupted item", async () => {
    const { db, alice } = setup();
    const job = createDownloadJob(db, alice.id, [
      { url: "https://www.youtube.com/watch?v=a", title: "A" },
      { url: "https://www.youtube.com/watch?v=b", title: "B" },
    ]);
    markJobRunning(db, job);
    const [first, second] = listJobItems(db, job);
    markItemDone(db, first.id, track("a"));
    markItemRunning(db, second.id);
    const calls: string[] = [];
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async (url) => { calls.push(url); return track(url.slice(-1)); },
      rescan: async () => {},
      notify: async () => {},
    });
    worker.resume();
    await worker.idle();
    expect(calls).toEqual(["https://www.youtube.com/watch?v=b"]);
    expect(listJobItems(db, job).every((i) => i.status === "done")).toBe(true);
    expect(listAddedTracks(db, alice.id)).toHaveLength(2);
  });

  it("retries a pending notification while the worker stays running", async () => {
    const { db, alice } = setup();
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    notify.mockRejectedValueOnce(new Error("offline"));
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async () => track("a"),
      rescan: async () => {},
      notify,
      notificationRetryMs: 10,
    });
    const job = worker.enqueue(alice.id, [{ url: "https://www.youtube.com/watch?v=a", title: "A" }]);
    await worker.idle();
    expect(notify).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 60));
    await worker.idle();
    expect(notify).toHaveBeenCalledTimes(2);
    expect((db.prepare("SELECT notified_at FROM download_jobs WHERE id = ?").get(job) as { notified_at: string | null }).notified_at).not.toBeNull();
  });

  it("prunes old finished jobs while keeping added history and pending notices", () => {
    const { db, alice } = setup();
    const oldTime = new Date("2025-01-01T00:00:00Z");
    const oldJob = createDownloadJob(db, alice.id, [{ url: "https://www.youtube.com/watch?v=old", title: "Old" }], oldTime);
    const [oldItem] = listJobItems(db, oldJob);
    markItemDone(db, oldItem.id, track("old"), oldTime);
    markJobFinished(db, oldJob, "done", oldTime);

    const pendingJob = createDownloadJob(db, alice.id, [{ url: "https://www.youtube.com/watch?v=pending", title: "Pending" }], oldTime);
    const [pendingItem] = listJobItems(db, pendingJob);
    markItemDone(db, pendingItem.id, track("pending"), oldTime);
    finishDownloadJob(db, pendingJob, "done", "pending notice", oldTime);

    const recent = createDownloadJob(db, alice.id, [{ url: "https://www.youtube.com/watch?v=recent", title: "Recent" }], new Date("2026-12-20T00:00:00Z"));
    const [recentItem] = listJobItems(db, recent);
    markItemDone(db, recentItem.id, track("recent"), new Date("2026-12-20T00:00:00Z"));
    markJobFinished(db, recent, "done", new Date("2026-12-20T00:00:00Z"));

    const changed = pruneDownloadHistory(db, new Date("2026-12-24T00:00:00Z"), 90);
    expect(changed).toBeGreaterThanOrEqual(2);
    expect(getDownloadJob(db, oldJob)).toBeNull();
    expect(getDownloadJob(db, pendingJob)).not.toBeNull();
    expect(getDownloadJob(db, recent)).not.toBeNull();
    const history = listAddedTracks(db, alice.id).map((t) => t.title);
    expect(history).toEqual(expect.arrayContaining(["Title old", "Title pending", "Title recent"]));
  });

  it("retries a pending completion notification on resume", async () => {
    const { db, alice } = setup();
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    notify.mockRejectedValueOnce(new Error("offline"));
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async () => track("a"),
      rescan: async () => {},
      notify,
    });
    const job = worker.enqueue(alice.id, [{ url: "https://www.youtube.com/watch?v=a", title: "A" }]);
    await worker.idle();
    expect(notify).toHaveBeenCalledTimes(1);
    expect((db.prepare("SELECT notified_at FROM download_jobs WHERE id = ?").get(job) as { notified_at: string | null }).notified_at).toBeNull();
    worker.resume();
    await worker.idle();
    expect(notify).toHaveBeenCalledTimes(2);
    expect((db.prepare("SELECT notified_at FROM download_jobs WHERE id = ?").get(job) as { notified_at: string | null }).notified_at).not.toBeNull();
  });
});
