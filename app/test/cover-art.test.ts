import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createLibraryTrack } from "../src/libraryCatalog.js";
import { createCoverArtProvider } from "../src/coverArt.js";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "nosvel-cover-"));
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const track = createLibraryTrack(db, {
    id: "cover-track", memberId: member.id, title: "T", artist: "A", album: "B",
    ext: ".mp3", mimeType: "audio/mpeg", sizeBytes: 10, sha256: "x", objectKey: "member/1/tracks/t.mp3",
  });
  return { root, db, member, track };
}

describe("cover art provider", () => {
  it("extracts embedded cover via ffmpeg and caches the result", async () => {
    const { root, db, member, track } = setup();
    try {
      const runFfmpeg = vi.fn(async (_args: string[]) => new Uint8Array([0xff, 0xd8, 0xff]));
      const provider = createCoverArtProvider({
        db, cache: { ensureCached: vi.fn(async () => join(root, "audio.mp3")) }, cacheDir: join(root, "cache"), runFfmpeg,
      });
      const first = await provider(member.id, track.id);
      expect(first?.mime).toBe("image/jpeg");
      expect(Array.from(first?.data ?? [])).toEqual([0xff, 0xd8, 0xff]);
      expect(runFfmpeg).toHaveBeenCalledTimes(1);
      await provider(member.id, track.id);
      expect(runFfmpeg).toHaveBeenCalledTimes(1);
      const fresh = createCoverArtProvider({ db, cache: { ensureCached: vi.fn(async () => join(root, "audio.mp3")) }, cacheDir: join(root, "cache"), runFfmpeg });
      expect((await fresh(member.id, track.id))?.data.length).toBe(3);
      expect(runFfmpeg).toHaveBeenCalledTimes(1);
      expect(await provider("other", track.id)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns null when no cover can be extracted", async () => {
    const { root, db, member, track } = setup();
    try {
      const provider = createCoverArtProvider({
        db, cache: { ensureCached: vi.fn(async () => join(root, "audio.mp3")) }, cacheDir: join(root, "cache"),
        runFfmpeg: vi.fn(async () => { throw new Error("no artwork"); }),
      });
      expect(await provider(member.id, track.id)).toBeNull();
      expect(await provider(member.id, track.id)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
