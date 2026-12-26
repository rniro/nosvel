import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, findActiveById } from "../src/members.js";
import { createMemberAccount } from "../src/memberAccount.js";

function setup() {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const avatarDir = mkdtempSync(join(tmpdir(), "nosvel-avatars-"));
  const navidrome = {
    listLibraries: vi.fn(async () => [{ id: 7, path: `/music/member/${member.id}/music` }]),
    deleteUser: vi.fn(async () => {}),
    deleteLibrary: vi.fn(async () => {}),
  };
  const provisioner = { deleteMember: vi.fn(async () => {}) };
  const account = createMemberAccount({ db, navidrome, provisioner, avatarDir });
  return { db, member, avatarDir, navidrome, provisioner, account };
}

describe("member account", () => {
  it("stores and reads avatar bytes and mime", async () => {
    const { avatarDir, account } = setup();
    try {
      expect(await account.avatar.get("member-1")).toBeNull();
      await account.avatar.set("member-1", "image/png", new Uint8Array([1, 2, 3]));
      const avatar = await account.avatar.get("member-1");
      expect(avatar?.mime).toBe("image/png");
      expect(Array.from(avatar?.data ?? [])).toEqual([1, 2, 3]);
    } finally {
      rmSync(avatarDir, { recursive: true, force: true });
    }
  });

  it("deletes Navidrome user, library, files, provision and member record", async () => {
    const { db, member, avatarDir, navidrome, provisioner, account } = setup();
    try {
      await account.avatar.set(member.id, "image/png", new Uint8Array([9]));
      await account.deleteAccount(member);
      expect(navidrome.deleteUser).toHaveBeenCalledWith("nd-1");
      expect(navidrome.deleteLibrary).toHaveBeenCalledWith(7);
      expect(provisioner.deleteMember).toHaveBeenCalledWith(member.id);
      expect(await account.avatar.get(member.id)).toBeNull();
      expect(findActiveById(db, member.id)).toBeNull();
    } finally {
      rmSync(avatarDir, { recursive: true, force: true });
    }
  });

  it("ignores 404 deletion failures but propagates other errors", async () => {
    const { db, member, avatarDir, navidrome, provisioner, account } = setup();
    try {
      navidrome.deleteUser.mockRejectedValueOnce(new Error("Navidrome API failed: 404"));
      navidrome.deleteLibrary.mockRejectedValueOnce(new Error("library not found"));
      await account.deleteAccount(member);
      expect(provisioner.deleteMember).toHaveBeenCalledTimes(1);
      expect(findActiveById(db, member.id)).toBeNull();

      const next = createMember(db, { navidromeUserId: "nd-2", username: "bob" });
      navidrome.deleteUser.mockRejectedValueOnce(new Error("server error 500"));
      await expect(account.deleteAccount(next)).rejects.toThrow("server error 500");
      expect(provisioner.deleteMember).toHaveBeenCalledTimes(1);
      expect(findActiveById(db, next.id)).not.toBeNull();
    } finally {
      rmSync(avatarDir, { recursive: true, force: true });
    }
  });
});