import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { sendNotification, setVapidDetails } from "web-push";

export type PushSubscriptionKeys = { p256dh: string; auth: string };
export type PushSubscriptionInput = { endpoint: string; keys: PushSubscriptionKeys };
export type PushPayload = { title: string; body: string; url?: string };
export type PushSendResult = { sent: number; removed: number };

type SendNotification = (
  subscription: PushSubscriptionInput,
  payload: string,
  options?: { TTL?: number; urgency?: "very-low" | "low" | "normal" | "high" },
) => Promise<unknown>;

export type WebPushConfig = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

type PushRow = {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
};

export function createWebPush(deps: {
  db: DatabaseSync;
  config: WebPushConfig;
  sendNotification?: SendNotification;
  now?: () => Date;
}) {
  if (!deps.config.publicKey || !deps.config.privateKey) {
    throw new Error("WEB_PUSH_PUBLIC_KEY and WEB_PUSH_PRIVATE_KEY are required");
  }
  setVapidDetails(deps.config.subject, deps.config.publicKey, deps.config.privateKey);
  const now = deps.now ?? (() => new Date());
  const send: SendNotification = deps.sendNotification ?? ((subscription, payload, options) =>
    sendNotification(subscription, payload, options));

  return {
    publicKey: deps.config.publicKey,

    validateSubscription(input: unknown): PushSubscriptionInput {
      const raw = (input ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
      const endpoint = typeof raw.endpoint === "string" ? raw.endpoint.trim() : "";
      const p256dh = typeof raw.keys?.p256dh === "string" ? raw.keys.p256dh.trim() : "";
      const auth = typeof raw.keys?.auth === "string" ? raw.keys.auth.trim() : "";
      if (!/^https:\/\//i.test(endpoint) || endpoint.length > 4096 || !p256dh || p256dh.length > 512 || !auth || auth.length > 512) {
        throw new Error("invalid push subscription");
      }
      return { endpoint, keys: { p256dh, auth } };
    },

    saveSubscription(memberId: string, input: unknown): PushSubscriptionInput {
      const subscription = this.validateSubscription(input);
      const at = now().toISOString();
      deps.db.prepare(
        `INSERT INTO push_subscriptions (id, member_id, endpoint, p256dh, auth, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(endpoint) DO UPDATE SET
           member_id = excluded.member_id,
           p256dh = excluded.p256dh,
           auth = excluded.auth,
           updated_at = excluded.updated_at`,
      ).run(randomUUID(), memberId, subscription.endpoint, subscription.keys.p256dh, subscription.keys.auth, at, at);
      return subscription;
    },

    hasSubscription(memberId: string): boolean {
      const row = deps.db.prepare("SELECT 1 AS n FROM push_subscriptions WHERE member_id = ? LIMIT 1").get(memberId) as { n: number } | undefined;
      return Boolean(row);
    },

    removeSubscription(endpoint: string): void {
      deps.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
    },

    async notifyMember(memberId: string, payload: PushPayload): Promise<PushSendResult> {
      const rows = deps.db
        .prepare("SELECT id, endpoint, p256dh, auth FROM push_subscriptions WHERE member_id = ? ORDER BY created_at ASC")
        .all(memberId) as PushRow[];
      let sent = 0;
      let removed = 0;
      let lastErr: unknown;
      for (const row of rows) {
        try {
          await send(
            { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
            JSON.stringify(payload),
            { TTL: 3600, urgency: "normal" },
          );
          sent++;
        } catch (err) {
          const statusCode = (err as { statusCode?: unknown } | null)?.statusCode;
          if (statusCode === 404 || statusCode === 410) {
            deps.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(row.endpoint);
            removed++;
          } else {
            lastErr = err;
          }
        }
      }
      if (lastErr) throw lastErr;
      return { sent, removed };
    },
  };
}

export type WebPushService = ReturnType<typeof createWebPush>;