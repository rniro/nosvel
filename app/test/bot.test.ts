import { describe, it, expect } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { handleCommand } from "../src/simplex/bot.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  createMember(db, { navidromeUserId: "nd1", username: "alice", simplexContact: "c1" });
  const ctx = {
    db,
    navidrome: {} as any,
    isAdminContact: () => true,
    registerMember: async () => "登録しました",
    notifyAdmin: async () => {},
  };
  return { ctx };
}

describe("notification-only bot", () => {
  it("registers unknown contacts on contactReady only", async () => {
    const { ctx } = setup();
    expect(await handleCommand(ctx, { contactId: "new", text: "hi" })).toBe("");
    expect(await handleCommand(ctx, { contactId: "new", text: "", contactReady: true })).toBe("登録しました");
  });

  it("ignores all member input including commands", async () => {
    const { ctx } = setup();
    for (const text of ["/help", "/quota", "/list", "/dl url https://youtu.be/x", "/admin errors", "hello"]) {
      expect(await handleCommand(ctx, { contactId: "c1", text })).toBe("");
    }
  });
});
