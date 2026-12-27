#!/usr/bin/env node
import { existsSync } from "node:fs";
import { loadConfig } from "../dist/config.js";
import { openDb } from "../dist/db.js";
import { migrate } from "../dist/schema.js";
import { createNavidromeAdmin } from "../dist/navidrome.js";
import { createB2ObjectStorage } from "../dist/objectStorage.js";
import { migrateLegacyLibrary } from "../dist/cloudMigration.js";

const dryRun = process.argv.includes("--dry-run");
const quiet = process.argv.includes("--quiet");

function fail(message) {
  console.error(message);
  process.exit(1);
}

let config;
try {
  config = loadConfig(process.env);
} catch (err) {
  fail("設定エラー: " + (err instanceof Error ? err.message : String(err)));
}
if (!config.b2S3Endpoint || !config.b2S3Region || !config.b2S3Bucket ||
    !config.b2S3AccessKeyId || !config.b2S3SecretAccessKey || !config.musicEncryptionKey) {
  fail("B2設定が不足しています（6変数すべて必要）");
}
if (!existsSync(config.memberMusicRoot)) fail("既存音楽ディレクトリが見つかりません: " + config.memberMusicRoot);

let db;
try {
  db = openDb(config.dbPath);
  migrate(db);
} catch (err) {
  fail("DBを開けません: " + (err instanceof Error ? err.message : String(err)));
}

let legacyTracks = [];
try {
  const navidrome = createNavidromeAdmin({
    baseUrl: config.navidromeUrl,
    username: config.navidromeAdminUser,
    password: config.navidromeAdminPassword,
  });
  const songs = await navidrome.listSongs();
  legacyTracks = songs.map((song) => ({
    path: song.path,
    title: song.title,
    artist: song.artist,
    album: song.album,
    albumArtist: song.albumArtist ?? null,
    date: song.date ?? "",
    genre: song.genre ?? "",
    trackNo: song.trackNo ?? null,
    discNo: song.discNo ?? null,
    hasArt: Boolean(song.hasArt),
    bitRate: song.bitRate ?? null,
    sampleRate: song.sampleRate ?? null,
    channels: song.channels ?? null,
    durationSec: typeof song.duration === "number" && Number.isFinite(song.duration) ? song.duration : null,
  }));
} catch (err) {
  fail("Navidromeメタデータ取得に失敗しました: " + (err instanceof Error ? err.message : String(err)));
}

const storage = createB2ObjectStorage({
  endpoint: config.b2S3Endpoint,
  region: config.b2S3Region,
  bucket: config.b2S3Bucket,
  accessKeyId: config.b2S3AccessKeyId,
  secretAccessKey: config.b2S3SecretAccessKey,
  encryptionKey: config.musicEncryptionKey,
});

try {
  const summary = await migrateLegacyLibrary(
    { db, storage, memberMusicRoot: config.memberMusicRoot, legacyTracks },
    { dryRun, log: quiet ? undefined : (line) => console.error(line) },
  );
  const report = {
    dryRun: summary.dryRun,
    scannedMembers: summary.scannedMembers,
    ignoredDirectories: summary.ignoredDirectories.length,
    scannedFiles: summary.scannedFiles,
    migrated: summary.migrated,
    skipped: summary.skipped,
    errors: summary.errors,
    bytes: summary.bytes,
  };
  if (!quiet) {
    const { items, ...rest } = summary;
    console.log(JSON.stringify({ ...rest, items: items.filter((item) => item.status === "error") }, null, 2));
  } else {
    console.log(JSON.stringify(report));
  }
  if (summary.errors > 0) process.exitCode = 1;
} catch (err) {
  console.error("移行失敗: " + (err instanceof Error ? err.message : String(err)));
  process.exitCode = 1;
} finally {
  try { db.close(); } catch {}
}
