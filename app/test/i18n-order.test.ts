import { describe, it, expect } from "vitest";
import { translateText } from "../src/i18n.js";

describe("i18n replacement order", () => {
  it("prefers full literal phrases over shorter numeric patterns", () => {
    const src = "参加リンクの有効期限は10分、1回限りです。新規参加ページから再発行してください。";
    const out = translateText(src, "ko");
    expect(out).toBe("참가 링크의 유효 기간은 10분이며 1회만 사용할 수 있습니다. 신규 참가 페이지에서 다시 발급하세요.");
  });
});
