import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listMyFiles, removeMyFile } from "../src/myfiles.js";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "myfiles-"));
  const music = join(root, "music");
  mkdirSync(music);
  writeFileSync(join(music, "Song A [abc123].mp3"), "x");
  writeFileSync(join(music, "Song A [abc123].lrc"), "lrc");
  writeFileSync(join(music, "Song B [def456].mp3"), "y");
  writeFileSync(join(root, ".download-archive"), "youtube abc123\nyoutube def456\n");
  return { root, music };
}

describe("myfiles", () => {
  it("lists files with bracketed ids", () => {
    const { music } = setup();
    expect(listMyFiles(music)).toEqual([
      { id: "abc123", name: "Song A" },
      { id: "def456", name: "Song B" },
    ]);
  });

  it("lists and removes nested downloaded tracks and their lyrics", () => {
    const { music } = setup();
    mkdirSync(join(music, "Artist", "Album"), { recursive: true });
    writeFileSync(join(music, "Artist", "Album", "raw.m4a"), "audio");
    writeFileSync(join(music, "Artist", "Album", "raw.lrc"), "lyrics");
    const nested = listMyFiles(music).find((f) => f.name === "Artist/Album/raw");
    expect(nested).toMatchObject({ name: "Artist/Album/raw" });
    expect(nested!.id).toMatch(/^[0-9a-f]{12}$/);
    expect(removeMyFile(music, nested!.id)).toBe(2);
    expect(removeMyFile(music, nested!.id)).toBe(0);
    expect(readdirSync(music).sort()).toEqual(["Song A [abc123].lrc", "Song A [abc123].mp3", "Song B [def456].mp3"]);
  });

  it("removes matching audio, lyrics and archive entry", () => {
    const { root, music } = setup();
    expect(removeMyFile(music, "abc123")).toBe(2);
    expect(readdirSync(music).sort()).toEqual(["Song B [def456].mp3"]);
    expect(removeMyFile(music, "../evil")).toBe(0);
    expect(readdirSync(join(root)).includes(".download-archive")).toBe(true);
  });
});
