import { describe, it, expect } from "vitest";
import { LANGUAGES, decorateHtml, dirFor, isLang, langFromRequest, translateHtml } from "../src/i18n.js";

describe("i18n", () => {
  it("includes only Asian languages and RTL metadata", () => {
    expect(LANGUAGES.map((l) => l.code)).toEqual([
      "ja", "zh", "ko", "tr", "vi", "id", "hi", "bn", "ta", "ar", "fa", "ur",
    ]);
    expect(isLang("zh")).toBe(true);
    expect(isLang("en")).toBe(false);
    expect(isLang("xx")).toBe(false);
    expect(dirFor("ar")).toBe("rtl");
    expect(dirFor("ur")).toBe("rtl");
    expect(dirFor("fa")).toBe("rtl");
    expect(dirFor("ja")).toBe("ltr");
  });

  it("resolves language from query, cookie, and Accept-Language", () => {
    expect(langFromRequest(undefined, "ko", "ja-JP")).toBe("ko");
    expect(langFromRequest("mc_lang=ar", undefined, "ja-JP")).toBe("ar");
    expect(langFromRequest(undefined, undefined, "vi-VN,vi;q=0.9,zh;q=0.8")).toBe("vi");
    expect(langFromRequest(undefined, undefined, undefined)).toBe("ja");
  });

  it("translates Japanese UI and numeric templates for every non-Japanese language", () => {
    for (const lang of LANGUAGES) {
      if (lang.code === "ja") continue;
      expect(translateHtml("曲を追加", lang.code)).not.toBe("曲を追加");
      const rendered = translateHtml("処理待ちのジョブが上限（3件）に達しています。完了後に再度お試しください。", lang.code);
      expect(rendered).not.toContain("処理待ち");
      expect(rendered).toContain("3");
    }
    expect(translateHtml("曲を追加", "ja")).toBe("曲を追加");
  });

  it("decorates HTML with language direction and selector", () => {
    const html = '<html lang="ja"><body><nav><a href="/share">トップ</a></nav><p>曲を追加</p></body></html>';
    const out = decorateHtml(html, "ar", "/share/add");
    expect(out).toContain('<html lang="ar" dir="rtl">');
    expect(out).toContain('class="lang-switch"');
    expect(out).toContain("/share/lang/zh?next=%2Fshare%2Fadd");
    expect(out).not.toContain(">トップ<");
    expect(out).not.toContain(">曲を追加<");
  });
});
