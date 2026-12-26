import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { addSimplexContact, createMember, softDeleteMember } from "../src/members.js";
import { createMemberNotifier } from "../src/notifications.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  addSimplexContact(db, member.id, "contact-1");
  const sendDM = vi.fn(async () => {});
  const reportError = vi.fn();
  const webPush = { notifyMember: vi.fn(async () => ({ sent: 1, removed: 0 })) };
  const notifier = createMemberNotifier({
    db,
    simplex: { sendDM },
    publicUrl: "https://example.test/",
    reportError,
    webPush,
  });
  return { db, member, sendDM, reportError, webPush, notifier };
}

describe("member notifier", () => {
  it("sends a login link to linked SimpleX contacts", async () => {
    const { member, sendDM, notifier } = setup();
    await notifier(member.id, "hello");
    expect(sendDM).toHaveBeenCalledTimes(1);
    const [contactId, text] = sendDM.mock.calls[0] as unknown as [string, string];
    expect(contactId).toBe("contact-1");
    expect(text).toContain("hello");
    expect(text).toContain("https://example.test/share/auth/token?token=");
  });

  it("does nothing for missing, inactive, or unlinked members", async () => {
    const { db, member, sendDM, notifier } = setup();
    const unlinked = createMember(db, { navidromeUserId: "nd-2", username: "bob" });
    await notifier("missing", "hello");
    await notifier(unlinked.id, "hello");
    softDeleteMember(db, member.id);
    await notifier(member.id, "hello");
    expect(sendDM).not.toHaveBeenCalled();
  });

  it("reports delivery failures and rethrows the last error", async () => {
    const { member, sendDM, reportError, notifier } = setup();
    sendDM.mockRejectedValueOnce(new Error("send failed"));
    await expect(notifier(member.id, "hello")).rejects.toThrow("send failed");
    expect(reportError).toHaveBeenCalledWith("SimpleX メンバー通知", expect.any(Error));
  });
});