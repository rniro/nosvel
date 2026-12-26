import { describe, it, expect, vi } from "vitest";
import { createSerialQueue } from "../src/queue.js";

describe("serial queue", () => {
  it("runs tasks one at a time in FIFO order", async () => {
    const q = createSerialQueue();
    const log: string[] = [];
    const t1 = q.run(async () => {
      log.push("start1");
      await new Promise((r) => setTimeout(r, 20));
      log.push("end1");
      return 1;
    });
    const t2 = q.run(async () => {
      log.push("start2");
      log.push("end2");
      return 2;
    });
    expect(await Promise.all([t1, t2])).toEqual([1, 2]);
    expect(log).toEqual(["start1", "end1", "start2", "end2"]);
  });

  it("keeps running after a task fails", async () => {
    const q = createSerialQueue();
    await expect(q.run(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await q.run(async () => "ok")).toBe("ok");
  });
});

describe("job serial queue", () => {
  it("runs scheduled jobs serially and ignores duplicate ids", async () => {
    const q = createSerialQueue();
    const log: string[] = [];
    const onError = vi.fn();

    q.schedule("a", async () => {
      log.push("a-start");
      await new Promise((resolve) => setTimeout(resolve, 10));
      log.push("a-end");
    }, onError);
    q.schedule("a", async () => log.push("a-duplicate"), onError);
    q.schedule("b", async () => log.push("b"), onError);

    await q.idle();
    expect(log).toEqual(["a-start", "a-end", "b"]);
    expect(onError).not.toHaveBeenCalled();
  });

  it("isolates scheduled job failures", async () => {
    const q = createSerialQueue();
    const onError = vi.fn();

    q.schedule("a", async () => { throw new Error("boom"); }, onError);
    q.schedule("b", async () => {}, onError);

    await q.idle();
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError.mock.calls[0][0]).toBeInstanceOf(Error);
  });
});
