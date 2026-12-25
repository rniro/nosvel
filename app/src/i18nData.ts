// Language data is stored brotli-compressed under app/locales-data/*.json.br.
import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

const LANGS = ["en", "zh", "es", "fr", "ar", "hi", "bn", "pt", "ru", "de", "id", "ur", "ko", "sw", "tr", "it", "fa", "vi", "ta"] as const;

export const TRANSLATIONS: Record<string, Record<string, string>> = Object.fromEntries(
  LANGS.map((lang) => {
    const path = new URL(`../locales-data/${lang}.json.br`, import.meta.url);
    const data = brotliDecompressSync(readFileSync(path)).toString("utf8");
    return [lang, JSON.parse(data) as Record<string, string>];
  }),
);
