import { describe, it, expect } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearWorkRoot, createPipeline } from "../src/pipeline.js";

const result = { path: "/m/Artist/Album/raw.m4a", title: "Song", artist: "Artist", album: "Album", hasArt: true, hasLyrics: true };

describe("pipeline", () => {
  it("runs yt-dlp then the processing script and parses json", async () => {
    const calls: string[][] = [];
    const p = createPipeline({
      run: async (bin, args) => {
        calls.push([bin, ...args]);
        if (bin === "python3") return { stdout: JSON.stringify(result) + "\n", stderr: "" };
        return { stdout: "", stderr: "" };
      },
    });
    const out = await p.process({ jobId: "j1", url: "https://x/watch?v=a", uploader: "Artist", memberMusicDir: "/m" });
    expect(out).toEqual(result);
    expect(calls[0][0]).toBe("yt-dlp");
    expect(calls[1]).toContain("/app/scripts/process.py");
    expect(calls[1]).toContain("/tmp/work/j1");
    expect(calls[1]).toContain("/app/config/beets.yaml");
    expect(calls[1]).toContain("/m");
  });

  it("maps quota errors to a clear message", async () => {
    const p = createPipeline({
      run: async (bin) => {
        if (bin === "python3") throw new Error("process failed: exit 3\ncopy failed: [Errno 28] No space left on device");
        return { stdout: "", stderr: "" };
      },
    });
    await expect(p.process({ jobId: "j2", url: "u", memberMusicDir: "/m" })).rejects.toThrow(/容量上限/);
  });

  it("cleans per-job work directories and stale work root", async () => {
    const workRoot = mkdtempSync(join(tmpdir(), "music-pipeline-"));
    const run = async (bin: string) =>
      bin === "python3" ? { stdout: JSON.stringify(result) + "\n", stderr: "" } : { stdout: "", stderr: "" };
    const p = createPipeline({ workRoot, run });
    await p.process({ jobId: "clean-ok", url: "u", memberMusicDir: "/m" });
    expect(existsSync(join(workRoot, "clean-ok"))).toBe(false);
    const failing = createPipeline({ workRoot, run: async () => { throw new Error("boom"); } });
    await expect(failing.process({ jobId: "clean-fail", url: "u", memberMusicDir: "/m" })).rejects.toThrow();
    expect(existsSync(join(workRoot, "clean-fail"))).toBe(false);
    mkdirSync(join(workRoot, "stale"), { recursive: true });
    writeFileSync(join(workRoot, "stale", "leftover"), "x");
    clearWorkRoot(workRoot);
    expect(existsSync(workRoot)).toBe(true);
    expect(readdirSync(workRoot)).toEqual([]);
    rmSync(workRoot, { recursive: true, force: true });
  });

  it("does not enforce a 100MB download cap", async () => {
    let args: string[] = [];
    const p = createPipeline({
      run: async (_bin, a) => { args = a; return { stdout: JSON.stringify({ path: "/m/x.m4a", title: "T", artist: "A", album: "B", hasArt: false, hasLyrics: false }), stderr: "" }; },
    });
    await p.process({ jobId: "j3", url: "u", memberMusicDir: "/m" });
    expect(args).not.toContain("--max-filesize");
  });
});
