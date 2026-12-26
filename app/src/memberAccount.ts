import type { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Member } from "./members.js";
import { deleteMemberAccount } from "./members.js";
import type { NavidromeAdmin } from "./navidrome.js";
import { findMemberLibrary } from "./memberMedia.js";

export type MemberAccountDeps = {
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "listLibraries" | "deleteUser" | "deleteLibrary">;
  provisioner: { deleteMember(memberId: string): Promise<void> };
  avatarDir: string;
  deleteCloudData?: (memberId: string) => Promise<void>;
};

export function createMemberAccount(deps: MemberAccountDeps) {
  const avatarPath = (memberId: string) => resolve(deps.avatarDir, memberId);

  const deleteAccount = async (member: Member): Promise<void> => {
    const ignore404 = async (fn: () => Promise<void>) => {
      try { await fn(); } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (/failed: 404|not found/i.test(msg)) return;
        throw err;
      }
    };
    await ignore404(() => deps.navidrome.deleteUser(member.navidromeUserId));
    const lib = await findMemberLibrary(deps.navidrome, member.id);
    if (lib) await ignore404(() => deps.navidrome.deleteLibrary(lib.id));
    await deps.provisioner.deleteMember(member.id);
    try { unlinkSync(avatarPath(member.id)); } catch {}
    try { unlinkSync(avatarPath(member.id) + ".mime"); } catch {}
    if (deps.deleteCloudData) await deps.deleteCloudData(member.id);
    deleteMemberAccount(deps.db, member.id);
  };

  return {
    deleteAccount,
    avatar: {
      set: async (memberId: string, mime: string, data: Uint8Array) => {
        mkdirSync(deps.avatarDir, { recursive: true });
        writeFileSync(avatarPath(memberId), data);
        writeFileSync(avatarPath(memberId) + ".mime", mime);
      },
      get: async (memberId: string) => {
        try {
          const data = readFileSync(avatarPath(memberId));
          const mime = readFileSync(avatarPath(memberId) + ".mime", "utf8").trim();
          return { mime, data };
        } catch { return null; }
      },
    },
  };
}