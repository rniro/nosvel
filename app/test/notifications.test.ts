import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, softDeleteMember } from "../src/members.js";
import { createMemberNotifier } from "../src/notifications.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const reportError = vi.fn();
  const webPush = { notifyMember: vi.fn(async () => ({ sent: 1, removed: 0 })) };
  const notifier = createMemberNotifier({
    db,
    publicUrl: "https://example.test/",
    reportError,
    webPush,
  });
  return { db, member, reportError, webPush, notifier };
}

describe("member notifier", () => {
  it("stores a notification and sends it through Web Push", async () => {
    const { db, member, webPush, notifier } = setup();
    await notifier(member.id, "hello");
    expect(webPush.notifyMember).toHaveBeenCalledWith(member.id, {
      title: "Nosvel",
      body: "hello",
      url: "https://example.test/share/notifications",
    });
    const row = db.prepare("SELECT body FROM notifications WHERE member_id = ?").get(member.id) as { body: string };
    expect(row.body).toBe("hello");
  });

  it("does nothing for missing or inactive members", async () => {
    const { db, member, webPush, notifier } = setup();
    await notifier("missing", "hello");
    softDeleteMember(db, member.id);
    await notifier(member.id, "hello");
    expect(webPush.notifyMember).not.toHaveBeenCalled();
  });

  it("reports Web Push failures without throwing", async () => {
    const { member, reportError, webPush, notifier } = setup();
    webPush.notifyMember.mockRejectedValueOnce(new Error("push failed"));
    await expect(notifier(member.id, "hello")).resolves.toBeUndefined();
    expect(reportError).toHaveBeenCalledWith("Web Push 通知", expect.any(Error));
  });
});
