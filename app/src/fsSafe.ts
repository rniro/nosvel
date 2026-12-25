import { randomUUID } from "node:crypto";
import { constants, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { resolve, sep } from "node:path";

export function realInside(root: string, full: string): boolean {
  try {
    const realRoot = realpathSync(root);
    const real = realpathSync(full);
    return real === realRoot || real.startsWith(realRoot + sep);
  } catch { return false; }
}

export function safeExistingFile(root: string, candidate: string): string | null {
  const full = resolve(candidate);
  const base = resolve(root);
  if (!full.startsWith(base + sep)) return null;
  try {
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) return null;
  } catch { return null; }
  return realInside(base, full) ? full : null;
}

export function safeUnlinkInside(root: string, candidate: string): boolean {
  const full = safeExistingFile(root, candidate);
  if (!full) return false;
  unlinkSync(full);
  return true;
}

export function safeWriteInside(root: string, filename: string, data: Uint8Array): string {
  mkdirSync(root, { recursive: true });
  const base = resolve(root);
  if (realpathSync(base) !== base) throw new Error("unsafe directory");
  const dest = resolve(base, filename);
  if (!dest.startsWith(base + sep)) throw new Error("invalid file path");
  const tmp = resolve(base, ".upload-" + randomUUID());
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
  const fd = openSync(tmp, flags, 0o660);
  try {
    const buf = Buffer.from(data);
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } catch (err) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(tmp); } catch {}
    throw err;
  }
  closeSync(fd);
  renameSync(tmp, dest);
  return dest;
}

export function safeReadText(root: string, candidate: string, maxBytes: number): string {
  const full = safeExistingFile(root, candidate);
  if (!full) return "";
  let realRoot: string;
  try { realRoot = realpathSync(resolve(root)); } catch { return ""; }
  let fd: number;
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return "";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return "";
    try {
      const actual = readlinkSync(`/proc/self/fd/${fd}`);
      if (actual !== realRoot && !actual.startsWith(realRoot + sep)) return "";
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return "";
    }
    return readFileSync(fd, "utf8");
  } catch {
    return "";
  } finally {
    try { closeSync(fd); } catch {}
  }
}

export function uniqueUploadName(dir: string, rawName: string): string {
  const clean = rawName.replace(/[^\w.\-()\s\u3040-\u30ff\u4e00-\u9fff]/g, "_").slice(0, 120) || "upload";
  const dot = clean.lastIndexOf(".");
  const ext = dot > 0 ? clean.slice(dot).toLowerCase() : "";
  const stem = dot > 0 ? clean.slice(0, dot) : clean;
  let name = clean;
  if (existsSync(resolve(dir, name))) name = stem + "-" + Date.now() + ext;
  return name;
}
