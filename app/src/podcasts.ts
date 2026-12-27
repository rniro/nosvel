import { lookup } from "node:dns/promises";

export type ParsedPodcastEpisode = {
  guid: string;
  title: string;
  description: string;
  enclosureUrl: string;
  publishedAt: string | null;
  durationSec: number | null;
};

export type ParsedPodcastFeed = {
  title: string;
  description: string;
  imageUrl: string;
  episodes: ParsedPodcastEpisode[];
};

function decodeEntities(value: string): string {
  return value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#39;|&apos;/g, "'");
}

function stripTags(value: string): string {
  const withoutCdata = value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(withoutCdata.replace(/<[^>]*>/g, " ")).replace(/\s+/g, " ").trim();
}

function tag(block: string, names: string[]): string {
  for (const name of names) {
    const re = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${name}>`, "i");
    const m = re.exec(block);
    if (m) return stripTags(m[1]);
  }
  return "";
}

function parseDuration(raw: string): number | null {
  const value = raw.trim();
  if (!value) return null;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value);
  const parts = value.split(":").map(Number);
  if (parts.some((n) => !Number.isFinite(n))) return null;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return null;
}

export function parsePodcastFeed(xml: string): ParsedPodcastFeed {
  const channelMatch = /<channel(?:\s[^>]*)?>([\s\S]*?)<\/channel>/i.exec(xml);
  const channel = channelMatch ? channelMatch[1] : xml;
  const title = tag(channel, ["title"]) || "Podcast";
  const description = tag(channel, ["description", "itunes:summary"]);
  const imageTag = /<itunes:image[^>]*\bhref=["']([^"']+)["']/i.exec(channel);
  const imageUrlTag = /<image[\s\S]*?<url>([\s\S]*?)<\/url>/i.exec(channel);
  const imageUrl = (imageTag?.[1] ?? (imageUrlTag ? stripTags(imageUrlTag[1]) : "")) || "";
  const episodes: ParsedPodcastEpisode[] = [];
  const itemRe = /<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi;
  let item: RegExpExecArray | null;
  while ((item = itemRe.exec(channel)) !== null && episodes.length < 200) {
    const block = item[1];
    const enclosure = /<enclosure[^>]*\burl=["']([^"']+)["']/i.exec(block);
    if (!enclosure) continue;
    const enclosureUrl = decodeEntities(enclosure[1]);
    if (!/^https?:\/\//i.test(enclosureUrl)) continue;
    const title = tag(block, ["title"]) || "Episode";
    const guidRaw = tag(block, ["guid"]) || enclosureUrl;
    const description = tag(block, ["description", "itunes:summary", "content:encoded"]);
    const pubRaw = tag(block, ["pubDate"]);
    let publishedAt: string | null = null;
    if (pubRaw) {
      const parsed = new Date(pubRaw);
      if (!Number.isNaN(parsed.getTime())) publishedAt = parsed.toISOString();
    }
    const durationSec = parseDuration(tag(block, ["itunes:duration"]));
    episodes.push({ guid: guidRaw, title, description, enclosureUrl, publishedAt, durationSec });
  }
  return { title, description, imageUrl, episodes };
}

function isPrivateIp(ip: string): boolean {
  const value = ip.toLowerCase();
  if (value.includes(":")) {
    if (value === "::1" || value === "::") return true;
    if (value.startsWith("fe80:") || value.startsWith("fc") || value.startsWith("fd")) return true;
    if (value.startsWith("::ffff:")) return isPrivateIp(value.slice(7));
    return false;
  }
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 10 || a === 127 || a === 0 || a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("Invalid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Only http/https URLs are supported");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (!host || host === "localhost" || host.endsWith(".localhost")) throw new Error("URL host is not allowed");
  let addresses: { address: string }[];
  try { addresses = await lookup(host, { all: true, verbatim: true }); } catch { throw new Error("URL host could not be resolved"); }
  if (!addresses.length || addresses.some((a) => isPrivateIp(a.address))) throw new Error("URL host is not allowed");
  return url;
}

export async function safeFetchBytes(
  rawUrl: string,
  opts: { maxBytes: number; accept?: string; redirects?: number },
): Promise<{ bytes: Uint8Array; contentType: string; finalUrl: string }> {
  const url = await assertPublicUrl(rawUrl);
  const redirects = opts.redirects ?? 0;
  const res = await fetch(url, {
    redirect: "manual",
    headers: opts.accept ? { accept: opts.accept } : undefined,
    signal: AbortSignal.timeout(15_000),
  });
  if ([301, 302, 303, 307, 308].includes(res.status)) {
    if (redirects >= 3) throw new Error("Too many redirects");
    const loc = res.headers.get("location");
    if (!loc) throw new Error("Invalid redirect");
    const next = new URL(loc, url).toString();
    return safeFetchBytes(next, { ...opts, redirects: redirects + 1 });
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > opts.maxBytes) throw new Error("Response too large");
  if (!res.body) throw new Error("Empty response");
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > opts.maxBytes) {
      await reader.cancel().catch(() => {});
      throw new Error("Response too large");
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return { bytes, contentType: res.headers.get("content-type") ?? "", finalUrl: url.toString() };
}

export async function fetchPodcastFeed(url: string): Promise<{ feed: ParsedPodcastFeed; finalUrl: string }> {
  const { bytes, finalUrl } = await safeFetchBytes(url, { maxBytes: 2 * 1024 * 1024, accept: "application/rss+xml, application/atom+xml, application/xml, text/xml, */*" });
  const xml = new TextDecoder("utf-8").decode(bytes);
  return { feed: parsePodcastFeed(xml), finalUrl };
}