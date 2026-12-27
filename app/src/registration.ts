import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "./navidrome.js";
import { consumePortalInvite, findUsablePortalInvite, issueSetupToken } from "./invites.js";
import { createMember, findBySimplexContact } from "./members.js";
import { getLicense } from "./licenses.js";
import type { Provisioned, ProvisionInput } from "./provision.js";

type RegisterDeps = {
  db: DatabaseSync;
  navidrome: Pick<NavidromeAdmin, "createUser" | "createLibrary" | "assignLibrary">;
  /** コンテナ内のメンバー用ライブラリの親ディレクトリ（例: /music/member） */
  libraryRoot: string;
  provision(input: ProvisionInput): Promise<Provisioned>;
  publicUrl: string;
  cloudStorage?: boolean;
};

export async function registerMember(
  deps: RegisterDeps,
  input: { contactId: string },
): Promise<string> {
  const portalInvite = findUsablePortalInvite(deps.db);
  if (!portalInvite) return "参加リンクの有効期限が切れています。ポータルから再発行してください";
  if (findBySimplexContact(deps.db, input.contactId)) return "この連絡先は既に登録済みです";

  const username = `member-${randomBytes(3).toString("hex")}`;
  const tempPassword = randomBytes(12).toString("base64url");
  const memberId = randomUUID();
  const user = await deps.navidrome.createUser({ username, password: tempPassword });
  try {
    if (!deps.cloudStorage) {
      // ライブラリのパスはプロビジョニングで作成されるため、先にプロビジョニングする
      await deps.provision({ memberId, quotaBytes: 5 * 1024 ** 3 });
      const library = await deps.navidrome.createLibrary({
        name: username,
        path: `${deps.libraryRoot}/${memberId}/music`,
      });
      await deps.navidrome.assignLibrary(user.id, library.id);
    }
  } catch (err) {
    await (deps.navidrome as { deleteUser?: (id: string) => Promise<void> }).deleteUser?.(user.id).catch(() => {});
    throw err;
  }

  const member = createMember(deps.db, {
    id: memberId,
    navidromeUserId: user.id,
    username,
    simplexContact: input.contactId,
  });
  const license = getLicense(deps.db, member.id);
  const setup = issueSetupToken(deps.db, member.id);
  // bot は単一プロセスで直列処理するため、検証と消費の間の競合は起きない前提
  consumePortalInvite(deps.db, portalInvite.id);

  return [
    "SimpleX 接続を確認しました。参加手続きを開始しました。",
    `UUID: ${member.id}`,
    `${deps.publicUrl}/share/setup?token=${setup.token}`,
    "上のサイトでユーザー名とパスワードを設定してください（24時間有効・一度だけ）。",
    "",
    `ストレージ上限: ${Number(((license?.quotaBytes ?? 0) / 1024 ** 3).toFixed(1))}GB`,
  ].join("\n");
}
