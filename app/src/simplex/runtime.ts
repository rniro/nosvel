import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { NavidromeAdmin } from "../navidrome.js";
import { addSimplexContact, findActiveById } from "../members.js";
import { consumeSimplexLinkRequest, findUsableSimplexLinkRequest } from "../invites.js";
import { createPendingStore } from "../downloads.js";
import type { Candidate } from "../ytdlp.js";
import type { PipelineJob, TrackResult } from "../pipeline.js";
import type { AdminAlertDispatcher } from "../adminAlerts.js";
import type { BotContext } from "./bot.js";
import { handleCommand } from "./bot.js";
import type { SimplexClient } from "./client.js";

type Runner = { run<T>(task: () => Promise<T>): Promise<T> };

export type BotContextDeps = {
  db: DatabaseSync;
  navidrome: NavidromeAdmin;
  simplex: Pick<SimplexClient, "sendDM" | "broadcast" | "disableCalls">;
  adminContacts: string[];
  register(contactId: string): Promise<string>;
  registrationQueue: Runner;
  downloadQueue: Runner;
  ytdlp: { search(query: string, limit?: number): Promise<Candidate[]> };
  pipeline: { process(job: PipelineJob): Promise<TrackResult> };
  scanManager: { schedule(): void };
  memberRootOf(memberId: string): string;
  remainingQuota(memberId: string): number | null;
  reportError(scope: string, err: unknown): void;
};

export function createBotContext(deps: BotContextDeps): BotContext {
  return {
    db: deps.db,
    navidrome: deps.navidrome,
    isAdminContact: (contactId) => deps.adminContacts.includes(contactId),
    registerMember(contactId) {
      return deps.registrationQueue.run(async () => {
        const linkReq = findUsableSimplexLinkRequest(deps.db);
        if (linkReq) {
          const target = findActiveById(deps.db, linkReq.memberId);
          if (target && addSimplexContact(deps.db, target.id, contactId) === "ok") {
            consumeSimplexLinkRequest(deps.db, linkReq.id);
            await deps.simplex.disableCalls(contactId).catch(() => {});
            for (const admin of deps.adminContacts) {
              await deps.simplex.sendDM(admin, `SimpleXアカウントを連携しました: ${target.username}`).catch(() => {});
            }
            return `SimpleXアカウントを ${target.username} に連携しました`;
          }
        }
        const reply = await deps.register(contactId);
        await deps.simplex.disableCalls(contactId).catch(() => {});
        if (reply.startsWith("SimpleX 接続を確認しました")) {
          const notice = `【Nosvel】新規メンバーが登録されました（SimpleX contact: ${contactId}）`;
          for (const admin of deps.adminContacts) {
            await deps.simplex.sendDM(admin, notice).catch(() => {});
          }
        }
        return reply;
      });
    },
    async notifyAdmin(text) {
      for (const contact of deps.adminContacts) {
        await deps.simplex.sendDM(contact, text);
      }
    },
    broadcast: (text) => deps.simplex.broadcast(text),
    dl: {
      search: (query) => deps.ytdlp.search(query),
      download: (url, memberId, opts, uploader) =>
        deps.downloadQueue.run(async () => {
          const result = await deps.pipeline.process({
            jobId: randomUUID(),
            url,
            uploader,
            playlist: opts?.playlist,
            memberMusicDir: `${deps.memberRootOf(memberId)}/music`,
          });
          await deps.navidrome.startScan().catch((err) => {
            console.error("scan failed", err);
            deps.reportError("Navidrome スキャン", err);
            deps.scanManager.schedule();
          });
          return [result];
        }),
      remainingBytes: async (memberId) => deps.remainingQuota(memberId) ?? 0,
      pending: createPendingStore(),
    },
  };
}

export type SimplexRuntimeDeps = {
  simplex: Pick<SimplexClient, "onMessage" | "onReconnect" | "configureBot" | "sendDM">;
  ctx: BotContext;
  alerts: Pick<AdminAlertDispatcher, "report" | "flush">;
  displayName: string;
  botIcon?: string;
};

export function createSimplexRuntime(deps: SimplexRuntimeDeps) {
  let eventChain: Promise<void> = Promise.resolve();

  return {
    attach(): void {
      deps.simplex.onMessage((msg) => {
        eventChain = eventChain.then(async () => {
          const reply = await handleCommand(deps.ctx, msg);
          if (reply) await deps.simplex.sendDM(msg.contactId, reply);
        }).catch(async (err) => {
          console.error("command failed", err);
          const errorId = deps.alerts.report("SimpleX コマンド処理", err, { source: "simplex", contactId: msg.contactId });
          await deps.simplex.sendDM(msg.contactId, `エラーが発生しました\nエラーID: ${errorId}`).catch(() => {});
        });
      });

      deps.simplex.onReconnect(async () => {
        try {
          await deps.simplex.configureBot({ displayName: deps.displayName, image: deps.botIcon });
        } catch (err) {
          console.error("simplex bot reconfigure failed", err);
          deps.alerts.report("SimpleX Bot 再設定", err);
        }
        await deps.alerts.flush().catch(() => {});
      });
    },

    async configure(): Promise<void> {
      try {
        await deps.simplex.configureBot({ displayName: deps.displayName, image: deps.botIcon });
      } catch (err) {
        console.error("simplex bot configuration failed", err);
        deps.alerts.report("SimpleX Bot 設定", err);
      }
    },
  };
}
export type SimplexRuntime = ReturnType<typeof createSimplexRuntime>;
