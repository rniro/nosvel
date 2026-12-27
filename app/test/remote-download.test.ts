import { describe, it, expect, vi, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { downloadFromRemote } from "../src/remoteDownload.js";

const makeTar = () => {
  const src = mkdtempSync(join(tmpdir(), "nosvel-remote-src-"));
  writeFileSync(join(src, "raw.m4a"), "audio");
  writeFileSync(join(src, "raw.info.json"), "{}");
  const out = execFileSync("tar", ["-czf", "-", "-C", src, "raw.m4a", "raw.info.json"]);
  rmSync(src, { recursive: true, force: true });
  return out;
};

afterEach(() => vi.unstubAllGlobals());

describe("remote download", () => {
  it("downloads and safely extracts raw files from remote worker", async () => {
    const work = mkdtempSync(join(tmpdir(), "nosvel-remote-dst-"));
    const body = makeTar();
    const fetchMock = vi.fn(async () => new Response(new Uint8Array(body), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    await downloadFromRemote({ baseUrl: "https://nosvel.example.com/internal-download/", token: "secret" }, "https://www.youtube.com/watch?v=RcQFodGTSXk", work);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(existsSync(join(work, "raw.m4a"))).toBe(true);
    expect(existsSync(join(work, "raw.info.json"))).toBe(true);
    expect(existsSync(join(work, ".remote-download.tar.gz"))).toBe(false);
    rmSync(work, { recursive: true, force: true });
  });

  it("surfaces remote worker errors", async () => {
    const work = mkdtempSync(join(tmpdir(), "nosvel-remote-dst-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "Sign in to confirm" }), { status: 502 })));
    await expect(
      downloadFromRemote({ baseUrl: "http://x", token: "t" }, "https://youtu.be/RcQFodGTSXk", work),
    ).rejects.toThrow(/Sign in to confirm/);
    rmSync(work, { recursive: true, force: true });
  });

  it("hides HTML error pages behind a readable worker error", async () => {
    const work = mkdtempSync(join(tmpdir(), "nosvel-remote-dst-"));
    vi.stubGlobal("fetch", vi.fn(async () => new Response("<html><h1>429 Too Many Requests</h1></html>", { status: 429 })));
    await expect(
      downloadFromRemote({ baseUrl: "http://x", token: "t" }, "https://youtu.be/RcQFodGTSXk", work),
    ).rejects.toThrow(/HTTP 429/);
    rmSync(work, { recursive: true, force: true });
  });

  it("rejects archives with unsafe paths", async () => {
    const work = mkdtempSync(join(tmpdir(), "nosvel-remote-dst-"));
    const src = mkdtempSync(join(tmpdir(), "nosvel-remote-src-"));
    writeFileSync(join(src, "evil.txt"), "x");
    const body = execFileSync("tar", ["-czf", "-", "-C", src, "evil.txt"]);
    rmSync(src, { recursive: true, force: true });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(new Uint8Array(body), { status: 200 })));
    await expect(
      downloadFromRemote({ baseUrl: "http://x", token: "t" }, "https://youtu.be/RcQFodGTSXk", work),
    ).rejects.toThrow(/invalid remote download archive/);
    rmSync(work, { recursive: true, force: true });
  });
});
