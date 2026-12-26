import { describe, it, expect, vi } from "vitest";
import { generateVAPIDKeys } from "web-push";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createWebPush } from "../src/webPush.js";

function setup(sendNotification = vi.fn(async () => ({}))) {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const keys = generateVAPIDKeys();
  const webPush = createWebPush({
    db,
    config: { publicKey: keys.publicKey, privateKey: keys.privateKey, subject: "mailto:test@example.com" },
    sendNotification: sendNotification as never,
    now: () => new Date("2026-01-01T00:00:00Z"),
  });
  return { db, member, webPush, sendNotification };
}

describe("web push", () => {
  it("validates and upserts browser subscriptions", () => {
    const { db, member, webPush } = setup();
    const sub = { endpoint: "https://push.example/sub", keys: { p256dh: "p", auth: "a" } };
    expect(webPush.validateSubscription(sub)).toEqual(sub);
    expect(() => webPush.validateSubscription({ endpoint: "http://insecure", keys: { p256dh: "p", auth: "a" } })).toThrow("invalid push subscription");
    expect(() => webPush.validateSubscription({ endpoint: "https://push.example/sub", keys: { p256dh: "", auth: "a" } })).toThrow("invalid push subscription");
    expect(webPush.hasSubscription(member.id)).toBe(false);
    webPush.saveSubscription(member.id, sub);
    webPush.saveSubscription(member.id, sub);
    expect(webPush.hasSubscription(member.id)).toBe(true);
    const count = db.prepare("SELECT COUNT(*) AS n FROM push_subscriptions WHERE member_id = ?").get(member.id) as { n: number };
    expect(Number(count.n)).toBe(1);
  });

  it("sends payloads to all member subscriptions and removes gone endpoints", async () => {
    const sendNotification = vi.fn(async () => ({}));
    const { member, webPush } = setup(sendNotification);
    webPush.saveSubscription(member.id, { endpoint: "https://push.example/ok", keys: { p256dh: "p", auth: "a" } });
    webPush.saveSubscription(member.id, { endpoint: "https://push.example/gone", keys: { p256dh: "p2", auth: "a2" } });
    sendNotification.mockRejectedValueOnce(Object.assign(new Error("gone"), { statusCode: 410 }));
    const result = await webPush.notifyMember(member.id, { title: "Nosvel", body: "hello", url: "/share/notifications" });
    expect(result).toEqual({ sent: 1, removed: 1 });
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(webPush.hasSubscription(member.id)).toBe(true);
  });

  it("removes a subscription when the only endpoint is gone and throws other send errors", async () => {
    const sendNotification = vi.fn(async () => ({}));
    const { member, webPush } = setup(sendNotification);
    webPush.saveSubscription(member.id, { endpoint: "https://push.example/gone", keys: { p256dh: "p", auth: "a" } });
    sendNotification.mockRejectedValueOnce(Object.assign(new Error("missing"), { statusCode: 404 }));
    expect(await webPush.notifyMember(member.id, { title: "Nosvel", body: "hello" })).toEqual({ sent: 0, removed: 1 });
    expect(webPush.hasSubscription(member.id)).toBe(false);

    webPush.saveSubscription(member.id, { endpoint: "https://push.example/err", keys: { p256dh: "p", auth: "a" } });
    sendNotification.mockRejectedValueOnce(new Error("network error"));
    await expect(webPush.notifyMember(member.id, { title: "Nosvel", body: "hello" })).rejects.toThrow("network error");
    expect(webPush.hasSubscription(member.id)).toBe(true);
  });
});