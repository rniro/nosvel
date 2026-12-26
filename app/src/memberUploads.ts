import { randomUUID } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, extname, resolve, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "./navidrome.js";
import { activeStagedBytes, createUploadJob } from "./uploadJobs.js";
import { validateAudioFile } from "./mediaCheck.js";
import { appendAudit } from "./audit.js";
import { safeWriteInside, uniqueUploadName } from "./fsSafe.js";
import { memberMediaRoot, remainingMemberQuota, removeStaged } from "./memberMedia.js";

export function createUploadFallbackStore(memberMusicRoot: string) {
  return async (memberId: string, filename: string, stagedDir: string) => {
    const dir = `${memberMediaRoot(memberMusicRoot, memberId)}/music`;
    mkdirSync(dir, { recursive: true });
    const src = resolve(stagedDir, basename(filename));
    const st = lstatSync(src);
    if (!st.isFile() || st.isSymbolicLink()) throw new Error("staged file is not a regular file");
    const data = readFileSync(src);
    const name = uniqueUploadName(dir, basename(filename));
    safeWriteInside(dir, name, data);
    return { storedAs: name };
  };
}

export type MemberUploadDeps = {
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "startScan">;
  memberMusicRoot: string;
  uploadStageDir: string;
  enqueueJob: (jobId: string) => void;
  reportError: (scope: string, err: unknown) => void;
  validateAudio?: (path: string, ext: string) => Promise<void>;
  remainingQuota?: (memberId: string) => number | null;
  storeFile?: (memberId: string, filename: string, data: Uint8Array) => Promise<{ storedAs: string }>;
};

export function createMemberUploads(deps: MemberUploadDeps) {
  const uploadQueues = new Map<string, Promise<unknown>>();
  const memberRootOf = (memberId: string) => memberMediaRoot(deps.memberMusicRoot, memberId);
  const remainingQuota = deps.remainingQuota
    ?? ((memberId: string) => remainingMemberQuota(deps.db, deps.memberMusicRoot, memberId));
  const validateAudio = deps.validateAudio ?? validateAudioFile;

  function enqueueUpload<T>(memberId: string, fn: () => Promise<T>): Promise<T> {
    const prev = uploadQueues.get(memberId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    uploadQueues.set(memberId, next);
    next.finally(() => { if (uploadQueues.get(memberId) === next) uploadQueues.delete(memberId); }).catch(() => {});
    return next;
  }

  const uploadFile = async (memberId: string, filename: string, data: Uint8Array) => {
    if (deps.storeFile) {
      const remaining = remainingQuota(memberId);
      if (remaining === null) throw new Error("no license");
      if (data.byteLength > remaining) throw new Error("quota exceeded");
      return deps.storeFile(memberId, filename, data);
    }
    const dir = memberRootOf(memberId) + "/music";
    mkdirSync(dir, { recursive: true });
    const remaining = remainingQuota(memberId);
    if (remaining === null) throw new Error("no license");
    if (data.byteLength > remaining) throw new Error("quota exceeded");
    const name = uniqueUploadName(dir, filename);
    safeWriteInside(dir, name, data);
    await deps.navidrome.startScan().catch((err) => deps.reportError("Navidrome スキャン", err));
    return { storedAs: name };
  };

  const uploadStream = (
    memberId: string,
    filename: string,
    stream: ReadableStream<Uint8Array>,
    declared: number,
  ) => enqueueUpload(memberId, async () => {
    const rawBase = basename(filename).replace(/[\x00-\x1f\\]/g, "_") || "upload";
    const ext = extname(rawBase).toLowerCase().slice(0, 10);
    const stem = rawBase.slice(0, rawBase.length - ext.length).slice(0, 100) || "upload";
    const safeName = stem + ext;
    const stageBase = resolve(deps.uploadStageDir);
    mkdirSync(stageBase, { recursive: true });
    if (realpathSync(stageBase) !== stageBase) throw new Error("unsafe upload staging directory");
    const quota = remainingQuota(memberId);
    if (quota === null) throw new Error("no license");
    const remaining = Math.max(0, quota - activeStagedBytes(deps.db, memberId));
    if (declared > 0 && declared > remaining) throw new Error("quota exceeded");
    const jobId = randomUUID();
    const stagedDir = resolve(stageBase, jobId);
    if (!stagedDir.startsWith(stageBase + sep)) throw new Error("invalid staging path");
    mkdirSync(stagedDir, { recursive: true });
    const dest = resolve(stagedDir, safeName);
    if (!dest.startsWith(stagedDir + sep)) throw new Error("invalid upload path");
    const tmp = resolve(stagedDir, ".stream-" + randomUUID());
    const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o660);
    const reader = stream.getReader();
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || !value.byteLength) continue;
        total += value.byteLength;
        if (total > remaining) throw new Error("quota exceeded");
        writeSync(fd, Buffer.from(value));
      }
    } catch (err) {
      closeSync(fd);
      try { unlinkSync(tmp); } catch {}
      removeStaged(stagedDir);
      throw err;
    }
    closeSync(fd);
    renameSync(tmp, dest);
    try {
      await validateAudio(dest, ext);
    } catch {
      removeStaged(stagedDir);
      throw new Error("invalid media");
    }
    try {
      createUploadJob(deps.db, memberId, safeName, total, jobId);
    } catch (err) {
      removeStaged(stagedDir);
      throw err;
    }
    appendAudit(deps.db, memberId, "upload.accept", safeName + " " + total + " bytes");
    deps.enqueueJob(jobId);
    return { storedAs: safeName };
  });

  return { uploadFile, uploadStream };
}