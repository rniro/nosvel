import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { issuePortalInvite } from "../src/invites.js";
import { registerMember } from "../src/registration.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const navidrome = {
    createUser: vi.fn(async () => ({ id: "nd-new" })),
    createLibrary: vi.fn(async () => ({ id: "lib-1" })),
    assignLibrary: vi.fn(async () => {}),
  };
  const provision = vi.fn(async () => ({ provisioned: true }));
  return { db, navidrome, provision };
}

const deps = (s: ReturnType<typeof setup>) => ({
  ...s,
  libraryRoot: "/music/member",
  publicUrl: "https://legacy.example.com",
});

describe("registerMember", () => {
  it("creates the user and returns setup instructions on first connection", async () => {
    const s = setup();
    issuePortalInvite(s.db);
    const message = await registerMember(deps(s), { contactId: "c1" });
    expect(s.navidrome.createUser).toHaveBeenCalledOnce();
    expect(s.navidrome.createLibrary).toHaveBeenCalledWith({
      name: expect.any(String),
      path: expect.stringMatching(/^\/music\/member\/[0-9a-f-]{36}\/music$/),
    });
    expect(s.navidrome.assignLibrary).toHaveBeenCalledWith("nd-new", "lib-1");
    const row = s.db.prepare("SELECT id FROM members WHERE simplex_contact = 'c1'").get() as { id: string };
    expect(message).toContain(`UUID: ${row.id}`);
    expect(message).toMatch(/https:\/\/nosvel\.duckdns\.org\/share\/setup\?token=[A-Za-z0-9_-]+/);
    expect(message).not.toContain("PRIVATE KEY");
    expect(s.provision).toHaveBeenCalledWith({ memberId: row.id, quotaBytes: 5 * 1024 ** 3 });
    const tokenRow = s.db.prepare("SELECT token_hash FROM setup_tokens").get() as { token_hash: string };
    expect(tokenRow.token_hash).toBeTruthy();
    const used = s.db.prepare("SELECT used_at FROM portal_invites").get() as { used_at: string | null };
    expect(used.used_at).not.toBeNull();
  });

  it("rejects when no usable portal invite exists", async () => {
    const s = setup();
    const message = await registerMember(deps(s), { contactId: "c2" });
    expect(message).toContain("期限が切れています");
    expect(s.navidrome.createUser).not.toHaveBeenCalled();
  });

  it("does not consume the invite when Navidrome fails", async () => {
    const s = setup();
    s.navidrome.createUser.mockRejectedValueOnce(new Error("boom"));
    issuePortalInvite(s.db);
    await expect(registerMember(deps(s), { contactId: "c3" })).rejects.toThrow("boom");
    const row = s.db.prepare("SELECT used_at FROM portal_invites").get() as { used_at: string | null };
    expect(row.used_at).toBeNull();
  });

  it("rejects an already-registered contact", async () => {
    const s = setup();
    issuePortalInvite(s.db);
    await registerMember(deps(s), { contactId: "c4" });
    issuePortalInvite(s.db);
    const message = await registerMember(deps(s), { contactId: "c4" });
    expect(message).toContain("既に登録");
  });
});
