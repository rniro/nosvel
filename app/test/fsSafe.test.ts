import { describe, it, expect } from "vitest";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { safeReadText, safeWriteInside, safeUnlinkInside } from "../src/fsSafe.js";

describe("fsSafe", () => {
  it("rejects symlink reads and writes safely via temp+rename", () => {
    const baseTmp = realpathSync(tmpdir());
    const root = mkdtempSync(join(baseTmp, "nosvel-fs-"));
    const outside = mkdtempSync(join(baseTmp, "nosvel-out-"));
    try {
      mkdirSync(join(root, "music"));
      writeFileSync(join(outside, "secret.txt"), "secret");
      symlinkSync(join(outside, "secret.txt"), join(root, "music", "evil.lrc"));
      expect(safeReadText(root, join(root, "music", "evil.lrc"), 100)).toBe("");
      writeFileSync(join(root, "music", "ok.lrc"), "lyrics");
      expect(safeReadText(root, join(root, "music", "ok.lrc"), 100)).toBe("lyrics");
      safeWriteInside(join(root, "music"), "a.txt", new TextEncoder().encode("hi"));
      expect(safeReadText(root, join(root, "music", "a.txt"), 100)).toBe("hi");
      expect(safeUnlinkInside(root, join(root, "music", "evil.lrc"))).toBe(false);
      expect(safeReadText(root, join(outside, "secret.txt"), 100)).toBe("");
    } finally {
      rmSync(root, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });
});
