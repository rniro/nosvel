import { createHash } from "node:crypto";
import { readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export type MyFile = { id: string; name: string };

const BRACKET_ID = /^(.*) \[([A-Za-z0-9_-]{6,})\]$/;

function walkFiles(root: string, relDir = ""): string[] {
  const dir = relDir ? join(root, relDir) : root;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = relDir ? relDir + "/" + entry.name : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(root, rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

function fileIdentity(relPath: string): { id: string; name: string } {
  const slash = relPath.lastIndexOf("/");
  const dir = slash >= 0 ? relPath.slice(0, slash + 1) : "";
  const baseName = slash >= 0 ? relPath.slice(slash + 1) : relPath;
  const base = baseName.replace(/\.[^.]+$/, "");
  const m = BRACKET_ID.exec(base);
  if (m) return { id: m[2], name: dir + m[1] };
  const key = relPath.replace(/\.[^.]+$/, "");
  return { id: createHash("sha1").update(key).digest("hex").slice(0, 12), name: key };
}

function pruneEmptyDirs(root: string, relDir = ""): void {
  const dir = relDir ? join(root, relDir) : root;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const rel = relDir ? relDir + "/" + entry.name : entry.name;
      pruneEmptyDirs(root, rel);
    }
  }
  if (relDir) {
    try {
      rmdirSync(dir);
    } catch {
      // not empty or inaccessible
    }
  }
}

export function listMyFiles(musicDir: string): MyFile[] {
  const out: MyFile[] = [];
  const seen = new Set<string>();
  for (const rel of walkFiles(musicDir)) {
    const info = fileIdentity(rel);
    if (seen.has(info.id)) continue;
    seen.add(info.id);
    out.push(info);
  }
  return out;
}

export function removeMyFile(musicDir: string, id: string): number {
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return 0;
  let removed = 0;
  for (const rel of walkFiles(musicDir)) {
    if (fileIdentity(rel).id !== id) continue;
    try {
      unlinkSync(join(musicDir, rel));
      removed++;
    } catch {
      // ignore
    }
  }
  if (removed > 0) pruneEmptyDirs(musicDir);
  return removed;
}
