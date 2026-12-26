import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { findBySimplexContact } from "../src/members.js";
import { findUsablePortalInvite, issuePortalInvite } from "../src/invites.js";
import { createMemberRegistration } from "../src/memberRegistration.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  issuePortalInvite(db);
  const navidrome = {
    createUser: vi.fn(async () => ({ id: "nd-user-1" })),
    createLibrary: vi.fn(async () => ({ id: "nd-lib-1" })),
    assignLibrary: vi.fn(async () => {}),
  };
  const provisioner = { provision: vi.fn(async () => ({ ok: true })) };
  const reportError = vi.fn();
  const register = createMemberRegistration({
    db,
    navidrome,
    provisioner,
    libraryRoot: "/music/member",
    publicUrl: "https://example.test",
    reportError,
  });
  return { db, navidrome, provisioner, reportError, register };
}

describe("member registration service", () => {
  it("creates Navidrome user, provisions storage, assigns library and consumes invite", async () => {
    const { db, navidrome, provisioner, register } = setup();
    const reply = await register("contact-1");
    expect(reply).toContain("SimpleX 接続を確認しました");
    expect(reply).toContain("https://example.test/share/setup?token=");
    expect(provisioner.provision).toHaveBeenCalledWith(expect.objectContaining({
      memberId: expect.any(String),
      quotaBytes: 5 * 1024 ** 3,
    }));
    expect(navidrome.createLibrary).toHaveBeenCalledWith(expect.objectContaining({
      path: expect.stringMatching(/^\/music\/member\/.+\/music$/),
    }));
    expect(navidrome.assignLibrary).toHaveBeenCalledWith("nd-user-1", "nd-lib-1");
    expect(findBySimplexContact(db, "contact-1")).not.toBeNull();
    expect(findUsablePortalInvite(db)).toBeNull();
  });

  it("reports storage provisioning errors and rejects", async () => {
    const { provisioner, reportError, register } = setup();
    provisioner.provision.mockRejectedValueOnce(new Error("disk full"));
    await expect(register("contact-2")).rejects.toThrow("disk full");
    expect(reportError).toHaveBeenCalledWith("ストレージ割当", expect.any(Error));
  });

  it("returns an expiry message when no portal invite exists", async () => {
    const db = openDb(":memory:");
    migrate(db);
    const register = createMemberRegistration({
      db,
      navidrome: {
        createUser: vi.fn(),
        createLibrary: vi.fn(),
        assignLibrary: vi.fn(),
      },
      provisioner: { provision: vi.fn() },
      libraryRoot: "/music/member",
      publicUrl: "https://example.test",
      reportError: vi.fn(),
    });
    expect(await register("contact-3")).toContain("有効期限が切れています");
  });
});