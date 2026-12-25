import WebSocket from "ws";

export type Incoming = { contactId: string; text: string; contactReady?: boolean };

export function parseIncoming(raw: unknown): Incoming | null {
  const resp = (raw as any)?.resp;
  if (!resp) return null;
  if (resp.type === "contactSndReady" || resp.type === "contactConnected") {
    const contactId = resp.contact?.contactId;
    return contactId ? { contactId: String(contactId), text: "", contactReady: true } : null;
  }
  if (resp.type !== "newChatItems") return null;
  const item = resp.chatItems?.[0];
  if (!item || item.chatInfo?.type !== "direct") return null;
  const contact = item.chatInfo.contact;
  const content = item.chatItem?.content;
  if (!contact || content?.type !== "rcvMsgContent") return null;
  const msg = content.msgContent;
  if (msg?.type !== "text" || typeof msg.text !== "string") return null;
  return { contactId: String(contact.contactId), text: msg.text };
}

export type SimplexClient = {
  connect(): Promise<void>;
  onMessage(handler: (m: Incoming) => void): void;
  onReconnect(handler: () => void | Promise<void>): void;
  sendDM(contactId: string, text: string): Promise<void>;
  broadcast(text: string): Promise<void>;
  createInviteLink(): Promise<string>;
  configureBot(opts?: { displayName?: string; image?: string }): Promise<void>;
  disableCalls(contactId: string): Promise<void>;
  close(): void;
};

const COMMAND_TIMEOUT_MS = 10_000;

export function createSimplexClient(opts: {
  wsUrl: string;
  WebSocketImpl?: typeof WebSocket;
  reconnectDelayMs?: number;
}): SimplexClient {
  const WS = opts.WebSocketImpl ?? WebSocket;
  const reconnectDelayMs = opts.reconnectDelayMs ?? 3000;
  const handlers: Array<(m: Incoming) => void> = [];
  const reconnectHandlers: Array<() => void | Promise<void>> = [];
  const pending = new Map<string, { resolve: (resp: any) => void; reject: (e: Error) => void }>();
  let nextCorrId = 1;
  let socket: WebSocket | null = null;
  let manuallyClosed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  function rejectPending(message: string): void {
    for (const [corrId, p] of pending) {
      pending.delete(corrId);
      p.reject(new Error(message));
    }
  }

  function scheduleReconnect(): void {
    if (manuallyClosed || reconnectTimer) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (manuallyClosed) return;
      openSocket(false).catch((err) => {
        console.error("simplex reconnect failed", err);
        scheduleReconnect();
      });
    }, reconnectDelayMs);
    (reconnectTimer as { unref?: () => void }).unref?.();
  }

  function openSocket(isInitial: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = new WS(opts.wsUrl);
      } catch (err) {
        reject(err);
        return;
      }
      socket = ws;
      ws.on("open", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
        if (!isInitial) {
          for (const handler of reconnectHandlers) {
            Promise.resolve()
              .then(handler)
              .catch((err) => console.error("simplex reconnect handler failed", err));
          }
        }
      });
      ws.on("error", (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      ws.on("close", () => {
        if (socket === ws) socket = null;
        rejectPending("simplex disconnected");
        if (!settled) {
          settled = true;
          if (isInitial) reject(new Error("simplex connection closed"));
          else scheduleReconnect();
        } else if (!manuallyClosed) {
          scheduleReconnect();
        }
      });
      ws.on("message", (data) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(String(data));
        } catch {
          return;
        }
        const corrId = (parsed as any)?.corrId;
        if (typeof corrId === "string") {
          const p = pending.get(corrId);
          if (p) {
            pending.delete(corrId);
            p.resolve((parsed as any).resp);
          }
        }
        const incoming = parseIncoming(parsed);
        if (incoming) for (const h of handlers) h(incoming);
      });
    });
  }

  function request(cmd: string): Promise<any> {
    const ws = socket;
    if (!ws || ws.readyState !== 1) return Promise.reject(new Error("not connected"));
    const corrId = String(nextCorrId++);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(corrId);
        reject(new Error("simplex command timed out"));
      }, COMMAND_TIMEOUT_MS);
      pending.set(corrId, {
        resolve: (resp) => {
          clearTimeout(timer);
          if (resp?.type === "chatCmdError") {
            reject(new Error("simplex: " + JSON.stringify(resp.chatError)));
          } else {
            resolve(resp);
          }
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      try {
        ws.send(JSON.stringify({ corrId, cmd }));
      } catch (err) {
        clearTimeout(timer);
        pending.delete(corrId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }
  async function sendCommand(cmd: string): Promise<void> {
    await request(cmd);
  }
  const NO_CALLS = { voice: { allow: "no" }, calls: { allow: "no" } };

  return {
    connect() {
      manuallyClosed = false;
      return openSocket(true);
    },
    onMessage(handler) {
      handlers.push(handler);
    },
    onReconnect(handler) {
      reconnectHandlers.push(handler);
    },
    sendDM(contactId, text) {
      return sendCommand(`/_send @${contactId} text ${text}`);
    },
    async createInviteLink() {
      const resp = await request("/_connect 1");
      const link = resp?.connLinkInvitation?.connFullLink;
      if (typeof link !== "string" || !link) throw new Error("simplex: invite link missing in response");
      return link;
    },
    async configureBot(opts = {}) {
      const users = await request("/users");
      const user = users?.users?.[0]?.user;
      if (!user) return;
      const profile = user.profile ?? {};
      const displayName = opts.displayName || profile.displayName;
      const image = opts.image ?? profile.image;
      const prefs = { ...(profile.preferences ?? {}), ...NO_CALLS };
      const needsProfile =
        displayName !== profile.displayName ||
        (opts.image !== undefined && opts.image !== profile.image) ||
        profile.preferences?.voice?.allow !== "no" ||
        profile.preferences?.calls?.allow !== "no";
      if (needsProfile) {
        await request(
          `/_profile ${user.userId} ${JSON.stringify({
            displayName,
            fullName: profile.fullName ?? "",
            ...(profile.shortDescr ? { shortDescr: profile.shortDescr } : {}),
            ...(profile.description ? { description: profile.description } : {}),
            ...(image ? { image } : {}),
            preferences: prefs,
          })}`,
        );
      }
      const contacts = await request(`/_contacts ${user.userId}`);
      for (const contact of contacts?.contacts ?? []) {
        await request(`/_set prefs @${contact.contactId} ${JSON.stringify(NO_CALLS)}`);
      }
    },
    disableCalls(contactId) {
      return sendCommand(`/_set prefs @${contactId} ${JSON.stringify(NO_CALLS)}`);
    },
    broadcast(text) {
      const groupId = process.env.SIMPLEX_GROUP_ID;
      if (!groupId) return Promise.reject(new Error("SIMPLEX_GROUP_ID is not set"));
      return sendCommand(`/_send #${groupId} text ${text}`);
    },
    close() {
      manuallyClosed = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      const ws = socket;
      socket = null;
      if (ws) {
        try {
          ws.close();
        } catch {
          // ignore close error
        }
      }
      rejectPending("simplex closed");
    },
  };
}
