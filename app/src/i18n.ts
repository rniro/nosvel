import { TRANSLATIONS } from "./i18nData.js";

export type Lang =
  | "en" | "zh" | "es" | "fr" | "ar" | "hi" | "bn" | "pt" | "ru" | "ja"
  | "de" | "id" | "ur" | "ko" | "sw" | "tr" | "it" | "fa" | "vi" | "ta";

export type LanguageInfo = { code: Lang; label: string; rtl?: boolean };

export const LANGUAGES: LanguageInfo[] = [
  { code: "en", label: "English" },
  { code: "zh", label: "中文" },
  { code: "es", label: "Español" },
  { code: "fr", label: "Français" },
  { code: "ar", label: "العربية", rtl: true },
  { code: "hi", label: "हिन्दी" },
  { code: "bn", label: "বাংলা" },
  { code: "pt", label: "Português" },
  { code: "ru", label: "Русский" },
  { code: "ja", label: "日本語" },
  { code: "de", label: "Deutsch" },
  { code: "id", label: "Bahasa Indonesia" },
  { code: "ur", label: "اردو", rtl: true },
  { code: "ko", label: "한국어" },
  { code: "sw", label: "Kiswahili" },
  { code: "tr", label: "Türkçe" },
  { code: "it", label: "Italiano" },
  { code: "fa", label: "فارسی", rtl: true },
  { code: "vi", label: "Tiếng Việt" },
  { code: "ta", label: "தமிழ்" },
];

const LANG_CODES = new Set<string>(LANGUAGES.map((l) => l.code));

export function isLang(value: string | null | undefined): value is Lang {
  return Boolean(value && LANG_CODES.has(value));
}

export function languageInfo(lang: Lang): LanguageInfo {
  return LANGUAGES.find((l) => l.code === lang) ?? LANGUAGES[LANGUAGES.length - 1];
}

export function dirFor(lang: Lang): "rtl" | "ltr" {
  return languageInfo(lang).rtl ? "rtl" : "ltr";
}

export function langFromRequest(
  cookieHeader: string | undefined,
  queryLang: string | undefined,
  acceptLanguage: string | undefined,
): Lang {
  if (isLang(queryLang?.toLowerCase())) return queryLang.toLowerCase() as Lang;
  if (cookieHeader) {
    for (const part of cookieHeader.split(";")) {
      const [name, ...rest] = part.trim().split("=");
      if (name === "mc_lang") {
        const value = rest.join("=").trim().toLowerCase();
        if (isLang(value)) return value;
      }
    }
  }
  if (acceptLanguage) {
    for (const item of acceptLanguage.split(",")) {
      const code = item.split(";")[0].trim().toLowerCase().split("-")[0];
      if (isLang(code)) return code;
    }
  }
  return "ja";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

type CompiledEntry = {
  source: string;
  translation: string;
  regex?: RegExp;
  groups?: number;
};

function compileEntries(lang: Lang): CompiledEntry[] {
  const map = TRANSLATIONS[lang];
  if (!map) return [];
  const entries = Object.entries(map)
    .filter(([, v]) => typeof v === "string" && v.trim().length > 0)
    .map(([source, translation]) => ({ source, translation }));
  entries.sort((a, b) => b.source.length - a.source.length);
  return entries.map(({ source, translation }) => {
    if (!/\{[0-9]+\}/.test(source)) return { source, translation };
    const parts = source.split(/(\{[0-9]+\})/g);
    let pattern = "";
    let groups = 0;
    for (const part of parts) {
      if (/^\{[0-9]+\}$/.test(part)) {
        pattern += "([0-9][0-9,]*)";
        groups++;
      } else {
        pattern += escapeRegExp(part);
      }
    }
    return { source, translation, regex: new RegExp(pattern, "g"), groups };
  });
}

const compiledCache = new Map<Lang, CompiledEntry[]>();

function compiled(lang: Lang): CompiledEntry[] {
  let entries = compiledCache.get(lang);
  if (!entries) {
    entries = compileEntries(lang);
    compiledCache.set(lang, entries);
  }
  return entries;
}

export function translateHtml(html: string, lang: Lang): string {
  if (lang === "ja") return html;
  let out = html;
  const entries = compiled(lang);
  for (const entry of entries) {
    if (!entry.regex) continue;
    const regex = new RegExp(entry.regex.source, entry.regex.flags);
    out = out.replace(regex, (...args: unknown[]) => {
      const groups = args.slice(1, 1 + (entry.groups ?? 0)) as string[];
      return entry.translation.replace(/\{(\d+)\}/g, (match, index) => groups[Number(index)] ?? match);
    });
  }
  for (const entry of entries) {
    if (entry.regex) continue;
    if (!out.includes(entry.source)) continue;
    out = out.split(entry.source).join(entry.translation);
  }
  return out;
}

export function translateText(text: string, lang: Lang): string {
  return translateHtml(text, lang);
}

const escAttr = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function decorateHtml(html: string, lang: Lang, nextPath: string): string {
  const translated = translateHtml(html, lang);
  const info = languageInfo(lang);
  const dir = dirFor(lang);
  const links = LANGUAGES.map((item) => {
    const href = `/share/lang/${item.code}?next=${encodeURIComponent(nextPath)}`;
    const current = item.code === lang ? ' aria-current="true"' : "";
    return `<a href="${escAttr(href)}"${current}>${escAttr(item.label)}</a>`;
  }).join("");
  const selector = `<details class="lang-switch"><summary>${escAttr(info.label)}</summary><div class="lang-list">${links}</div></details>`;
  let out = translated.replace(/<html lang="ja">/, `<html lang="${lang}" dir="${dir}">`);
  out = out.replace("</nav>", `${selector}</nav>`);
  return out;
}
