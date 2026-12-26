import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { findByUsername, createMember } from "../src/members.js";
import { findUsablePortalInviteById, issuePortalInvite } from "../src/invites.js";
import { verifyRecoveryCode } from "../src/recovery.js";
import { createWebRegistration } from "../src/webRegistration.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const invite = issuePortalInvite(db);
  const navidrome = {
    createUser: vi.fn(async () => ({ id: "nd-user-1" })),
    createLibrary: vi.fn(async () => ({ id: "nd-lib-1" })),
    assignLibrary: vi.fn(async () => {}),
  };
  const provisioner = { provision: vi.fn(async () => ({ ok: true })) };
  const webPush = {
    validateSubscription: vi.fn((input: unknown) => {
      const raw = input as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
      if (!raw?.endpoint?.startsWith("https://") || !raw.keys?.p256dh || !raw.keys?.auth) throw new Error("invalid");
      return { endpoint: raw.endpoint, keys: { p256dh: raw.keys.p256dh, auth: raw.keys.auth } };
    }),
    saveSubscription: vi.fn(),
  };
  const reportError = vi.fn();
  const register = createWebRegistration({
    db,
    navidrome,
    provisioner,
    webPush,
    libraryRoot: "/music/member",
    reportError,
  });
  return { db, invite, navidrome, provisioner, webPush, reportError, register };
}

const subscription = { endpoint: "https://push.example/sub", keys: { p256dh: "p", auth: "a" } };

describe("web registration service", () => {
  it("creates account, provision, library, member, push subscription and recovery code", async () => {
    const { db, invite, navidrome, provisioner, webPush, register } = setup();
    const result = await register({
      inviteId: invite.id,
      username: "alice_new",
      password: "password123",
      pushSubscription: subscription,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.recoveryCode).toBeTruthy();
    expect(findByUsername(db, "alice_new")?.id).toBe(result.memberId);
    expect(navidrome.createUser).toHaveBeenCalledWith({ username: "alice_new", password: "password123" });
    expect(provisioner.provision).toHaveBeenCalledWith({ memberId: result.memberId, quotaBytes: 5 * 1024 ** 3 });
    expect(navidrome.createLibrary).toHaveBeenCalledWith({
      name: "alice_new",
      path: `/music/member/${result.memberId}/music`,
    });
    expect(navidrome.assignLibrary).toHaveBeenCalledWith("nd-user-1", "nd-lib-1");
    expect(webPush.saveSubscription).toHaveBeenCalledWith(result.memberId, subscription);
    expect(findUsablePortalInviteById(db, invite.id)).toBeNull();
    expect(verifyRecoveryCode(db, result.memberId, result.recoveryCode)).toBe(true);
  });

  it("validates invite, username, password, duplicate name and push subscription", async () => {
    const { db, invite, navidrome, register } = setup();
    createMember(db, { navidromeUserId: "existing", username: "taken" });
    const cases = [
      [{ inviteId: "missing", username: "validuser", password: "password123", pushSubscription: subscription }, 400, "参加リンク"],
      [{ inviteId: invite.id, username: "x", password: "password123", pushSubscription: subscription }, 400, "ユーザー名"],
      [{ inviteId: invite.id, username: "validuser", password: "short", pushSubscription: subscription }, 400, "パスワード"],
      [{ inviteId: invite.id, username: "taken", password: "password123", pushSubscription: subscription }, 409, "使用中"],
      [{ inviteId: invite.id, username: "validuser", password: "password123", pushSubscription: null }, 400, "Web通知"],
    ] as const;
    for (const [input, status, message] of cases) {
      const result = await register(input);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.status).toBe(status);
        expect(result.message).toContain(message);
      }
    }
    expect(navidrome.createUser).not.toHaveBeenCalled();
  });

  it("restores the invite when provisioning fails", async () => {
    const { db, invite, provisioner, reportError, register } = setup();
    provisioner.provision.mockRejectedValueOnce(new Error("disk full"));
    const result = await register({
      inviteId: invite.id,
      username: "bob_new",
      password: "password123",
      pushSubscription: subscription,
    });
    expect(result).toEqual({ ok: false, status: 502, message: "登録に失敗しました" });
    expect(reportError).toHaveBeenCalledWith("Web登録", expect.any(Error));
    expect(findUsablePortalInviteById(db, invite.id)).not.toBeNull();
    expect(findByUsername(db, "bob_new")).toBeUndefined();
  });
});