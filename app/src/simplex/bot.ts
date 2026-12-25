import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "../navidrome.js";
import { requireActiveMember } from "../members.js";
import type { DownloadContext } from "../downloads.js";

export type QuotaContext = {
  usage(memberId: string): Promise<{ usedBytes: number; quotaBytes: number }>;
  list(memberId: string): Promise<{ id: string; name: string }[]>;
  remove(memberId: string, id: string): Promise<number>;
};

export type BotContext = {
  db: DatabaseSync;
  navidrome: NavidromeAdmin;
  isAdminContact(contactId: string): boolean;
  registerMember(contactId: string): Promise<string>;
  notifyAdmin(text: string): Promise<void>;
  broadcast?(text: string): Promise<void>;
  dl?: DownloadContext;
  quota?: QuotaContext;
  webUrl?: string;
};

/** SimpleX Chat is notification-only: register on contactReady, ignore all member input. */
export async function handleCommand(
  ctx: BotContext,
  msg: { contactId: string; text: string; contactReady?: boolean },
): Promise<string> {
  const member = requireActiveMember(ctx.db, msg.contactId);
  if (!member) {
    if (msg.contactReady) return ctx.registerMember(msg.contactId);
    return "";
  }
  return "";
}
