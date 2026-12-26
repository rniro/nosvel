import { describe, it, expect, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createB2ObjectStorage, trackObjectKey, mimeTypeForExt } from "../src/objectStorage.js";

function fakeTransport() {
  const objects = new Map<string, Buffer>();
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    if (method === "PUT") {
      objects.set(url, Buffer.from(init?.body as Uint8Array));
      return new Response(null, { status: 200 });
    }
    if (method === "GET") {
      const body = objects.get(url);
      return body ? new Response(new Uint8Array(body), { status: 200 }) : new Response("missing", { status: 404 });
    }
    if (method === "DELETE") {
      objects.delete(url);
      return new Response(null, { status: 204 });
    }
    return new Response("bad", { status: 400 });
  });
  return { objects, fetch };
}

describe("B2 object storage", () => {
  it("encrypts uploads and decrypts downloads with checksum verification", async () => {
    const root = mkdtempSync(join(tmpdir(), "nosvel-objects-"));
    try {
      const src = join(root, "song.m4a");
      const dst = join(root, "out.m4a");
      const plain = Buffer.from("hello encrypted audio payload");
      writeFileSync(src, plain);
      const { objects, fetch } = fakeTransport();
      const storage = createB2ObjectStorage({
        endpoint: "https://s3.test/",
        region: "us-west-004",
        bucket: "bucket",
        accessKeyId: "key",
        secretAccessKey: "secret",
        encryptionKey: randomBytes(32).toString("base64"),
        transport: { fetch },
      });
      const stored = await storage.put("member-1", "track-1", ".m4a", src);
      expect(stored.objectKey).toBe(trackObjectKey("member-1", "track-1", ".m4a"));
      const storedBytes = objects.values().next().value as Buffer;
      expect(storedBytes.subarray(0, 4).toString("ascii")).toBe("NSV1");
      expect(storedBytes.toString("latin1")).not.toContain("hello encrypted");
      await storage.get(stored.objectKey, dst, stored.sha256);
      expect(readFileSync(dst)).toEqual(plain);
      await expect(storage.get(stored.objectKey, dst, "0".repeat(64))).rejects.toThrow("checksum mismatch");
      await storage.remove(stored.objectKey);
      await storage.remove(stored.objectKey);
      expect(objects.size).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects invalid encryption keys and detects tampering", async () => {
    const { fetch, objects } = fakeTransport();
    expect(() => createB2ObjectStorage({
      endpoint: "https://s3.test", region: "r", bucket: "b", accessKeyId: "a", secretAccessKey: "s", encryptionKey: "short", transport: { fetch },
    })).toThrow("MUSIC_ENCRYPTION_KEY");
    const root = mkdtempSync(join(tmpdir(), "nosvel-objects-"));
    try {
      const src = join(root, "song.mp3");
      writeFileSync(src, "payload");
      const storage = createB2ObjectStorage({
        endpoint: "https://s3.test", region: "r", bucket: "b", accessKeyId: "a", secretAccessKey: "s",
        encryptionKey: randomBytes(32).toString("base64"), transport: { fetch },
      });
      const stored = await storage.put("m", "t", ".mp3", src);
      const key = [...objects.keys()][0];
      const packed = objects.get(key)!;
      packed[packed.length - 1] ^= 0xff;
      objects.set(key, packed);
      await expect(storage.get(stored.objectKey, join(root, "bad"))).rejects.toThrow();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("maps file extensions to MIME types", () => {
    expect(mimeTypeForExt(".mp3")).toBe("audio/mpeg");
    expect(mimeTypeForExt(".m4a")).toBe("audio/mp4");
    expect(mimeTypeForExt(".flac")).toBe("audio/flac");
    expect(mimeTypeForExt(".unknown")).toBe("application/octet-stream");
  });
});
