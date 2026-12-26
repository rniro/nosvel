import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { AwsClient } from "aws4fetch";

export type StoredTrackObject = {
  objectKey: string;
  sizeBytes: number;
  sha256: string;
};

export type TrackObjectStorage = {
  put(memberId: string, trackId: string, ext: string, sourcePath: string): Promise<StoredTrackObject>;
  get(objectKey: string, destPath: string, expectedSha256?: string): Promise<{ sizeBytes: number; sha256: string }>;
  remove(objectKey: string): Promise<void>;
};

type Transport = { fetch(input: string, init?: RequestInit): Promise<Response> };

export type B2ObjectStorageOptions = {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  encryptionKey: string;
  transport?: Transport;
};

const MAGIC = Buffer.from("NSV1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export function mimeTypeForExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case ".mp3": return "audio/mpeg";
    case ".m4a": return "audio/mp4";
    case ".flac": return "audio/flac";
    case ".ogg": return "audio/ogg";
    case ".opus": return "audio/ogg; codecs=opus";
    case ".wav": return "audio/wav";
    case ".aac": return "audio/aac";
    default: return "application/octet-stream";
  }
}

export function trackObjectKey(memberId: string, trackId: string, ext: string): string {
  return `member/${memberId}/tracks/${trackId}${ext}`;
}

function parseEncryptionKey(value: string): Buffer {
  let key: Buffer;
  try {
    key = Buffer.from(value, "base64");
  } catch {
    throw new Error("invalid MUSIC_ENCRYPTION_KEY");
  }
  if (key.length !== 32) throw new Error("MUSIC_ENCRYPTION_KEY must be 32 bytes base64");
  return key;
}

export function createB2ObjectStorage(opts: B2ObjectStorageOptions): TrackObjectStorage {
  const base = opts.endpoint.replace(/\/+$/, "");
  const bucket = encodeURIComponent(opts.bucket);
  const key = parseEncryptionKey(opts.encryptionKey);
  const transport: Transport = opts.transport ?? new AwsClient({
    accessKeyId: opts.accessKeyId,
    secretAccessKey: opts.secretAccessKey,
    service: "s3",
    region: opts.region,
  });
  const urlFor = (objectKey: string) =>
    `${base}/${bucket}/${objectKey.split("/").map(encodeURIComponent).join("/")}`;

  return {
    async put(memberId, trackId, ext, sourcePath) {
      const plain = await readFile(sourcePath);
      const sha256 = createHash("sha256").update(plain).digest("hex");
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const encrypted = Buffer.concat([cipher.update(plain), cipher.final()]);
      const tag = cipher.getAuthTag();
      const body = Buffer.concat([MAGIC, iv, tag, encrypted]);
      const objectKey = trackObjectKey(memberId, trackId, ext);
      const res = await transport.fetch(urlFor(objectKey), {
        method: "PUT",
        headers: { "content-type": "application/octet-stream" },
        body,
      });
      if (!res.ok) throw new Error(`B2 upload failed: ${res.status}`);
      return { objectKey, sizeBytes: plain.length, sha256 };
    },

    async get(objectKey, destPath, expectedSha256) {
      const res = await transport.fetch(urlFor(objectKey), { method: "GET" });
      if (!res.ok) throw new Error(`B2 download failed: ${res.status}`);
      const packed = Buffer.from(await res.arrayBuffer());
      if (packed.length < MAGIC.length + IV_BYTES + TAG_BYTES || !packed.subarray(0, MAGIC.length).equals(MAGIC)) {
        throw new Error("invalid encrypted object");
      }
      const ivStart = MAGIC.length;
      const tagStart = ivStart + IV_BYTES;
      const dataStart = tagStart + TAG_BYTES;
      const iv = packed.subarray(ivStart, tagStart);
      const tag = packed.subarray(tagStart, dataStart);
      const encrypted = packed.subarray(dataStart);
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      let plain: Buffer;
      try {
        plain = Buffer.concat([decipher.update(encrypted), decipher.final()]);
      } catch {
        throw new Error("B2 object authentication failed");
      }
      const sha256 = createHash("sha256").update(plain).digest("hex");
      if (expectedSha256 && sha256 !== expectedSha256) throw new Error("B2 object checksum mismatch");
      await writeFile(destPath, plain);
      return { sizeBytes: plain.length, sha256 };
    },

    async remove(objectKey) {
      const res = await transport.fetch(urlFor(objectKey), { method: "DELETE" });
      if (!res.ok && res.status !== 404) throw new Error(`B2 delete failed: ${res.status}`);
    },
  };
}