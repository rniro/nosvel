import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { createInviteGuard } from "../src/guards.js";
import { createSessionSigner } from "../src/session.js";
import { issuePortalInvite } from "../src/invites.js";
import { createPortalApp } from "../src/portal.js";

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDb(":memory:");
  migrate(db);
  const admin = createMember(db, { navidromeUserId: "nd-admin", username: "admin" });
  const sessions = createSessionSigner("test-secret");
  const deps = {
    db,
    altcha: { challenge: vi.fn(async () => ({ test: true })), verify: vi.fn(async (p: unknown) => p === "good") },
    guard: createInviteGuard({ db, maxMembers: 10, now: () => 1_000_000 }),
    sessions,
    countryOf: () => "JP",
    verifyPassword: vi.fn(async (_u: string, p: string) => p === "Passw0rd!"),
    updateUsername: vi.fn(async () => {}),
    setPassword: vi.fn(async () => {}),
    publicUrl: "https://example.test",
    ...overrides,
  };
  const app = createPortalApp(deps as never);
  return { db, admin, deps, app };
}

async function loginCookie(app: ReturnType<typeof setup>["app"], username = "admin") {
  const res = await app.request("/share/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `username=${username}&password=Passw0rd!`,
  });
  return res.headers.get("set-cookie")!.split(";")[0];
}

describe("web push gate and subscription", () => {
  it("locks member pages until a push subscription exists and allows the enable flow", async () => {
    const push = {
      publicKey: "test-public-key",
      hasSubscription: vi.fn(() => false),
      saveSubscription: vi.fn((memberId: string, input: unknown) => {
        void memberId;
        const sub = input as { endpoint: string; keys: { p256dh: string; auth: string } };
        return sub;
      }),
    };
    const { app, admin } = setup({ push });
    const cookie = await loginCookie(app);
    const locked = await app.request("/share/mypage", { headers: { cookie } });
    expect(locked.status).toBe(303);
    expect(locked.headers.get("location")).toBe("/share/push-required");
    const library = await app.request("/share/library", { headers: { cookie } });
    expect(library.status).toBe(303);
    const enable = await app.request("/share/push-required", { headers: { cookie } });
    expect(enable.status).toBe(200);
    expect(await enable.text()).toContain('id="enable-push"');

    const key = await app.request("/share/api/push/public-key");
    expect(key.status).toBe(200);
    expect(await key.json()).toEqual({ publicKey: "test-public-key" });

    const subscription = { endpoint: "https://push.example/sub", keys: { p256dh: "p", auth: "a" } };
    const subscribed = await app.request("/share/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ subscription }),
    });
    expect(subscribed.status).toBe(200);
    expect(push.saveSubscription).toHaveBeenCalledWith(admin.id, subscription);

    push.hasSubscription.mockReturnValue(true);
    expect((await app.request("/share/mypage", { headers: { cookie } })).status).toBe(200);
  });

  it("rejects invalid push subscriptions", async () => {
    const push = {
      publicKey: "test-public-key",
      hasSubscription: vi.fn(() => true),
      saveSubscription: vi.fn(() => { throw new Error("invalid"); }),
    };
    const { app } = setup({ push });
    const cookie = await loginCookie(app);
    const res = await app.request("/share/api/push/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ subscription: {} }),
    });
    expect(res.status).toBe(400);
  });

  it("serves the service worker with push handlers", async () => {
    const { app } = setup();
    const res = await app.request("/share/sw.js");
    expect(res.status).toBe(200);
    const sw = await res.text();
    expect(sw).toContain('addEventListener("push"');
    expect(sw).toContain("showNotification");
  });
});

describe("web registration and notification center", () => {
  it("renders the web registration form and registers with push subscription", async () => {
    const webRegistration = vi.fn(async () => ({ ok: true as const, memberId: "member-new", recoveryCode: "RECOVERY-CODE" }));
    const { app, db } = setup({
      webRegistration,
      issueWebInvite: vi.fn(async () => "https://example.test/share/register?invite=x"),
    });
    const invite = issuePortalInvite(db);
    const form = await app.request(`/share/register?invite=${invite.id}`);
    expect(form.status).toBe(200);
    const formHtml = await form.text();
    expect(formHtml).toContain('id="register-form"');
    expect(formHtml).toContain('id="push-subscription"');
    expect(formHtml).toContain("altcha-widget");

    const subscription = { endpoint: "https://push.example/sub", keys: { p256dh: "p", auth: "a" } };
    const body = new URLSearchParams({
      invite: invite.id,
      username: "newuser",
      password: "password123",
      altcha: "good",
      pushSubscription: JSON.stringify(subscription),
    }).toString();
    const res = await app.request("/share/register", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("登録が完了しました");
    expect(html).toContain("RECOVERY-CODE");
    expect(res.headers.get("set-cookie")).toContain("mc_session=");
    expect(webRegistration).toHaveBeenCalledWith({
      inviteId: invite.id,
      username: "newuser",
      password: "password123",
      pushSubscription: subscription,
    });
  });

  it("shows registration validation errors without logging in", async () => {
    const webRegistration = vi.fn(async () => ({ ok: false as const, status: 409 as const, message: "そのユーザー名は使用中です" }));
    const { app, db } = setup({ webRegistration });
    const invite = issuePortalInvite(db);
    const res = await app.request("/share/register", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        invite: invite.id,
        username: "taken",
        password: "password123",
        altcha: "good",
        pushSubscription: "{}",
      }).toString(),
    });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain("そのユーザー名は使用中です");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("serves the in-app notification center and marks notifications read", async () => {
    const { app, admin, db } = setup();
    db.prepare("INSERT INTO notifications (id, member_id, title, body, created_at) VALUES (?, ?, ?, ?, ?)")
      .run("n1", admin.id, "Nosvel", "テスト通知", new Date().toISOString());
    const cookie = await loginCookie(app);
    const res = await app.request("/share/notifications", { headers: { cookie } });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("テスト通知");
    const row = db.prepare("SELECT read_at FROM notifications WHERE id = 'n1'").get() as { read_at: string | null };
    expect(row.read_at).not.toBeNull();
  });
});