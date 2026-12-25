import { describe, it, expect } from "vitest";
import { formatCandidates, parseSelection, createPendingStore, handleDownloadCommand, type Candidate } from "../src/downloads.js";

const cands: Candidate[] = [
  { url: "https://www.youtube.com/watch?v=a", title: "Song A", uploader: "Artist A", durationSec: 213 },
  { url: "https://www.youtube.com/watch?v=b", title: "Song B", uploader: "Artist B", durationSec: 60 },
];

function setup(overrides: Partial<Parameters<typeof handleDownloadCommand>[0]> = {}) {
  const calls = { search: [] as string[], download: [] as string[] };
  const store = createPendingStore();
  const dl = {
    search: async (q: string) => { calls.search.push(q); return cands; },
    download: async (url: string) => {
      calls.download.push(url);
      return [{ path: "/m/a.m4a", title: "Song", artist: "Artist", album: "Album", hasArt: true, hasLyrics: false }];
    },
    remainingBytes: async () => 2 * 1024 ** 3,
    pending: store,
    ...overrides,
  };
  return { dl, calls };
}

describe("downloads", () => {
  it("formats candidates as a numbered list", () => {
    expect(formatCandidates(cands)).toBe("1. Song A — Artist A (3:33)\n2. Song B — Artist B (1:00)");
  });

  it("parses comma selections", () => {
    expect(parseSelection("1,2", 2)).toEqual([0, 1]);
    expect(parseSelection("3", 2)).toBeNull();
  });

  it("searches and stores pending candidates", async () => {
    const { dl, calls } = setup();
    const reply = await handleDownloadCommand(dl, "u1", "c1", "/dl jazz");
    expect(calls.search).toEqual(["jazz"]);
    expect(reply).toContain("1. Song A");
    expect(dl.pending.get("c1")?.candidates.length).toBe(2);
  });

  it("downloads the selected candidate and reports remaining quota", async () => {
    const { dl, calls } = setup();
    await handleDownloadCommand(dl, "u1", "c1", "/dl jazz");
    const reply = await handleDownloadCommand(dl, "u1", "c1", "/dl 2");
    expect(calls.download).toEqual(["https://www.youtube.com/watch?v=b"]);
    expect(reply).toContain("取得しました: 1 曲");
    expect(reply).toContain("Artist - Song / Album");
    expect(reply).toContain("ジャケット: あり");
    expect(reply).toContain("残り容量");
  });

  it("downloads a direct url, treating list= as playlist", async () => {
    const { dl } = setup();
    const reply = await handleDownloadCommand(dl, "u1", "c1", "/dl url https://www.youtube.com/playlist?list=X");
    expect(reply).toContain("取得しました: 1 曲");
  });

  it("rejects non-YouTube direct URLs", async () => {
    const { dl, calls } = setup();
    const reply = await handleDownloadCommand(dl, "u1", "c1", "/dl url https://example.com/file");
    expect(reply).toBe("YouTube の URL を指定してください");
    expect(calls.download).toEqual([]);
  });

  it("refuses when quota is exhausted", async () => {
    const { dl, calls } = setup({ remainingBytes: async () => 0 });
    await handleDownloadCommand(dl, "u1", "c1", "/dl jazz");
    const reply = await handleDownloadCommand(dl, "u1", "c1", "/dl 1");
    expect(reply).toMatch(/容量の上限/);
    expect(calls.download).toEqual([]);
  });

  it("expires pending candidates", () => {
    let now = 1000;
    const store = createPendingStore(() => now);
    store.set("c1", "q", cands);
    expect(store.get("c1")).not.toBeNull();
    now += 10 * 60 * 1000 + 1;
    expect(store.get("c1")).toBeNull();
  });
});
