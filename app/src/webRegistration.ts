import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "./navidrome.js";
import type { ProvisionInput, Provisioned } from "./provision.js";
import { consumePortalInvite, findUsablePortalInviteById, restorePortalInvite } from "./invites.js";
import { createMember, findByUsername } from "./members.js";
import { issueRecoveryCode } from "./recovery.js";
import type { WebPushService } from "./webPush.js";

export type WebRegisterInput = {
  inviteId: string;
  username: string;
  password: string;
  pushSubscription: unknown;
};

export type WebRegisterResult =
  | { ok: true; memberId: string; recoveryCode: string }
  | { ok: false; status: 400 | 409 | 502; message: string };

export function createWebRegistration(deps: {
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "createUser" | "createLibrary" | "assignLibrary">;
  provisioner: { provision(input: ProvisionInput): Promise<Provisioned> };
  webPush: Pick<WebPushService, "validateSubscription" | "saveSubscription">;
  libraryRoot: string;
  cloudStorage?: boolean;
  reportError?: (scope: string, err: unknown) => void;
}) {
  return async (input: WebRegisterInput): Promise<WebRegisterResult> => {
    if (!findUsablePortalInviteById(deps.db, input.inviteId)) {
      return { ok: false, status: 400, message: "参加リンクが無効か期限切れです" };
    }
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(input.username)) {
      return { ok: false, status: 400, message: "ユーザー名は3〜32文字の英数字・_.- にしてください" };
    }
    if (input.password.length < 8) {
      return { ok: false, status: 400, message: "パスワードは8文字以上にしてください" };
    }
    if (findByUsername(deps.db, input.username)) {
      return { ok: false, status: 409, message: "そのユーザー名は使用中です" };
    }
    let subscription: unknown;
    try {
      subscription = deps.webPush.validateSubscription(input.pushSubscription);
    } catch {
      return { ok: false, status: 400, message: "Web通知の有効化が必要です" };
    }
    if (!consumePortalInvite(deps.db, input.inviteId)) {
      return { ok: false, status: 400, message: "参加リンクが無効か期限切れです" };
    }
    const memberId = randomUUID();
    let createdUserId: string | null = null;
    try {
      const user = await deps.navidrome.createUser({ username: input.username, password: input.password });
      createdUserId = user.id;
      if (!deps.cloudStorage) {
        await deps.provisioner.provision({ memberId, quotaBytes: 5 * 1024 ** 3 });
        const library = await deps.navidrome.createLibrary({
          name: input.username,
          path: `${deps.libraryRoot}/${memberId}/music`,
        });
        await deps.navidrome.assignLibrary(user.id, library.id);
      }
      const member = createMember(deps.db, { id: memberId, navidromeUserId: user.id, username: input.username });
      deps.webPush.saveSubscription(member.id, subscription);
      const recoveryCode = issueRecoveryCode(deps.db, member.id);
      return { ok: true, memberId: member.id, recoveryCode };
    } catch (err) {
      if (createdUserId) {
        await (deps.navidrome as { deleteUser?: (id: string) => Promise<void> }).deleteUser?.(createdUserId).catch(() => {});
      }
      restorePortalInvite(deps.db, input.inviteId);
      deps.reportError?.("Web登録", err);
      return { ok: false, status: 502, message: "登録に失敗しました" };
    }
  };
}
