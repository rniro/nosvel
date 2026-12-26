import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config.js";

const base = {
  NAVIDROME_URL: "http://navidrome:4533/music",
  NAVIDROME_ADMIN_USER: "admin",
  NAVIDROME_ADMIN_PASSWORD: "pw",
  SESSION_SECRET: "secret",
  ALTCHA_HMAC_KEY: "hmac",
};

describe("config cloud storage", () => {
  it("defaults cloud settings off and cache/processed paths safe", () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.b2S3Endpoint).toBeNull();
    expect(cfg.musicEncryptionKey).toBeNull();
    expect(cfg.musicCacheDir).toBe("/data/cache");
    expect(cfg.musicCacheMaxBytes).toBe(700 * 1024 * 1024);
    expect(cfg.processedDir).toBe("/processed");
  });

  it("rejects incomplete B2 configuration", () => {
    expect(() => loadConfig({ ...base, B2_S3_ENDPOINT: "https://s3.us-west-004.backblazeb2.com" })).toThrow("incomplete");
    expect(() => loadConfig({ ...base, B2_S3_ENDPOINT: "x", B2_S3_REGION: "r", B2_S3_BUCKET: "b", B2_S3_ACCESS_KEY_ID: "k", B2_S3_SECRET_ACCESS_KEY: "s" })).toThrow("incomplete");
  });

  it("parses complete B2 configuration and numeric limits", () => {
    const cfg = loadConfig({
      ...base,
      B2_S3_ENDPOINT: "https://s3.us-west-004.backblazeb2.com/",
      B2_S3_REGION: "us-west-004",
      B2_S3_BUCKET: "nosvel",
      B2_S3_ACCESS_KEY_ID: "key",
      B2_S3_SECRET_ACCESS_KEY: "secret",
      MUSIC_ENCRYPTION_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
      MUSIC_CACHE_DIR: "/cache",
      MUSIC_CACHE_MAX_BYTES: "1000000",
      PROCESSED_DIR: "/processed",
    });
    expect(cfg.b2S3Endpoint).toBe("https://s3.us-west-004.backblazeb2.com");
    expect(cfg.b2S3Bucket).toBe("nosvel");
    expect(cfg.musicEncryptionKey).toBe("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
    expect(cfg.musicCacheDir).toBe("/cache");
    expect(cfg.musicCacheMaxBytes).toBe(1_000_000);
  });
});
