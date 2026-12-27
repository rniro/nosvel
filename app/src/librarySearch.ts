export type LibrarySort = "default" | "title" | "artist" | "album" | "newest";

export function normalizeSearchText(value: string): string {
  return (value ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\u30a1-\u30f6]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0x60))
    .replace(/\s+/g, " ")
    .trim();
}

export function searchTokens(query: string): string[] {
  const normalized = normalizeSearchText(query);
  return normalized ? normalized.split(" ").filter(Boolean) : [];
}

export function matchesSearch(fields: (string | null | undefined)[], tokens: string[]): boolean {
  const normalizedTokens = tokens.map(normalizeSearchText).filter(Boolean);
  if (!normalizedTokens.length) return true;
  const normalized = fields.map((f) => normalizeSearchText(f ?? ""));
  return normalizedTokens.every((token) => normalized.some((field) => field.includes(token)));
}

export function normalizeLibrarySort(raw: string | undefined): LibrarySort {
  return raw === "title" || raw === "artist" || raw === "album" || raw === "newest" ? raw : "default";
}

function byLocale(a: string, b: string): number {
  return a.localeCompare(b, "ja", { numeric: true, sensitivity: "base" });
}

export function sortLibrarySongs<T extends { title: string; artist: string; album: string; addedAt?: string }>(
  items: T[],
  sort: LibrarySort,
): T[] {
  if (sort === "default") return items;
  const copy = [...items];
  if (sort === "title") copy.sort((a, b) => byLocale(a.title, b.title));
  else if (sort === "artist") copy.sort((a, b) => byLocale(a.artist, b.artist) || byLocale(a.title, b.title));
  else if (sort === "album") copy.sort((a, b) => byLocale(a.album, b.album) || byLocale(a.title, b.title));
  else copy.sort((a, b) => String(b.addedAt ?? "").localeCompare(String(a.addedAt ?? "")));
  return copy;
}

export function sortLibraryAlbums<T extends { name: string; artist: string }>(items: T[], sort: LibrarySort): T[] {
  if (sort === "default" || sort === "newest") return items;
  const copy = [...items];
  if (sort === "title") copy.sort((a, b) => byLocale(a.name, b.name));
  else if (sort === "artist") copy.sort((a, b) => byLocale(a.artist, b.artist) || byLocale(a.name, b.name));
  else if (sort === "album") copy.sort((a, b) => byLocale(a.name, b.name) || byLocale(a.artist, b.artist));
  return copy;
}
