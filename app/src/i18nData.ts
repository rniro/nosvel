// Language data is stored brotli-compressed under app/locales-data/*.json.br.
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

const LANGS = ["zh", "ko", "tr", "vi", "id", "hi", "bn", "ta", "ar", "fa", "ur"] as const;

export const TRANSLATIONS: Record<string, Record<string, string>> = Object.fromEntries(
  LANGS.map((lang) => {
    const path = new URL(`../locales-data/${lang}.json.br`, import.meta.url);
    const data = brotliDecompressSync(readFileSync(path)).toString("utf8");
    return [lang, JSON.parse(data) as Record<string, string>];
  }),
);
