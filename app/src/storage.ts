import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function dirSizeBytes(dir: string): number {
  let total = 0;
  const walk = (d: string) => {
    let entries;
    try {
      entries = readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          total += statSync(p).size;
        } catch {
          // 走査中の削除は無視
        }
      }
    }
  };
  walk(dir);
  return total;
}
