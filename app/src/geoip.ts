import { readFile } from "node:fs/promises";

export type IpRange = { start: number; end: number; country: string };

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

export function parseDbipCsv(text: string): IpRange[] {
  const ranges: IpRange[] = [];
  for (const line of text.split(/\r?\n/)) {
    const [s, e, country] = line.split(",");
    if (!country) continue;
    const start = ipv4ToInt(s);
    const end = ipv4ToInt(e);
    if (start === null || end === null) continue;
    ranges.push({ start, end, country });
  }
  ranges.sort((a, b) => a.start - b.start);
  return ranges;
}

export function lookupCountry(ranges: IpRange[], ip: string): string | null {
  const v = ipv4ToInt(ip.replace(/^::ffff:/, ""));
  if (v === null) return null;
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (v < r.start) hi = mid - 1;
    else if (v > r.end) lo = mid + 1;
    else return r.country;
  }
  return null;
}

export async function loadDbipCsv(path: string): Promise<IpRange[]> {
  return parseDbipCsv(await readFile(path, "utf8"));
}
