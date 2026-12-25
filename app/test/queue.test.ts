import { describe, it, expect } from "vitest";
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
