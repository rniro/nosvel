import { describe, it, expect } from "vitest";
import { translateText } from "../src/i18n.js";

describe("i18n replacement order", () => {
  it("prefers full literal phrases over shorter numeric patterns", () => {
    const src = "参加リンクの有効期限は10分、1回限りです。新規参加ページから再発行してください。";
    const out = translateText(src, "en");
    expect(out).toBe("Invite links expire after 10 minutes and are single-use. Reissue from the new signup page.");
  });
});
