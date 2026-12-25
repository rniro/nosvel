import { describe, it, expect } from "vitest";
import { WebSocketServer } from "ws";
import { createSimplexClient, parseIncoming, type Incoming } from "../src/simplex/client.js";

const FIXTURE = {
  resp: {
    type: "newChatItems",
    chatItems: [
      {
        chatInfo: { type: "direct", contact: { contactId: 2 } },
        chatItem: { content: { type: "rcvMsgContent", msgContent: { type: "text", text: "/help" } } },
      },
    ],
  },
};

async function startServer(onConnection: (socket: any) => void) {
  const wss = new WebSocketServer({ port: 0 });
  await new Promise<void>((resolve) => wss.on("listening", () => resolve()));
  wss.on("connection", onConnection);
  const port = (wss.address() as any).port;
  return { wss, url: `ws://127.0.0.1:${port}` };
}

describe("simplex client", () => {
  it("parses a newChatItems text message", () => {
    expect(parseIncoming(FIXTURE)).toEqual({ contactId: "2", text: "/help" });
    expect(parseIncoming({ resp: { type: "somethingElse" } })).toBeNull();
    expect(parseIncoming("garbage")).toBeNull();
    expect(parseIncoming({ resp: { type: "contactSndReady", contact: { contactId: 9 } } })).toEqual({
      contactId: "9",
      text: "",
      contactReady: true,
    });
    expect(parseIncoming({ resp: { type: "contactConnected", contact: { contactId: 10 } } })).toEqual({
      contactId: "10",
      text: "",
      contactReady: true,
    });
  });

  it("receives messages and sends DMs", async () => {
    let received: any = null;
    const { wss, url } = await startServer((socket) => {
      socket.on("message", (data: any) => {
        received = JSON.parse(String(data));
        socket.send(JSON.stringify({ corrId: received.corrId, resp: { type: "sent" } }));
      });
      socket.send(JSON.stringify(FIXTURE));
    });
    const client = createSimplexClient({ wsUrl: url });
    const got = new Promise<Incoming>((resolve) => client.onMessage(resolve));
    await client.connect();
    expect(await got).toEqual({ contactId: "2", text: "/help" });
    await client.sendDM("2", "hello");
    expect(received.cmd).toBe("/_send @2 text hello");
    client.close();
    wss.close();
  });

  it("disables voice/calls on the bot profile and contacts, and renames the bot", async () => {
    const cmds: string[] = [];
    const { wss, url } = await startServer((socket) => {
      socket.on("message", (data: any) => {
        const msg = JSON.parse(String(data));
        cmds.push(msg.cmd);
        let resp: any = { type: "ok" };
        if (msg.cmd === "/users") {
          resp = { type: "usersList", users: [{ user: { userId: 1, profile: { displayName: "Old", fullName: "", preferences: { files: { allow: "no" } } } } }] };
        } else if (msg.cmd.startsWith("/_contacts ")) {
          resp = { type: "contactsList", contacts: [{ contactId: 3 }] };
        } else if (msg.cmd.startsWith("/_profile ")) {
          resp = { type: "userProfileUpdated" };
        } else if (msg.cmd.startsWith("/_set prefs ")) {
          resp = { type: "contactPrefsUpdated" };
        }
        socket.send(JSON.stringify({ corrId: msg.corrId, resp }));
      });
    });
    const client = createSimplexClient({ wsUrl: url });
    await client.connect();
    await client.configureBot({ displayName: "HachaMecha", image: "data:image/png;base64,AAA" });
    await client.disableCalls("9");
    expect(cmds[0]).toBe("/users");
    expect(cmds[1]).toContain("/_profile 1 ");
    expect(cmds[1]).toContain('"displayName":"HachaMecha"');
    expect(cmds[1]).toContain('"image":"data:image/png;base64,AAA"');
    expect(cmds[1]).toContain('"calls":{"allow":"no"}');
    expect(cmds[2]).toBe("/_contacts 1");
    expect(cmds[3]).toBe('/_set prefs @3 {"voice":{"allow":"no"},"calls":{"allow":"no"}}');
    expect(cmds[4]).toBe('/_set prefs @9 {"voice":{"allow":"no"},"calls":{"allow":"no"}}');
    client.close();
    wss.close();
  });

  it("reconnects after the WebSocket closes and can send DMs again", async () => {
    let connections = 0;
    const { wss, url } = await startServer((socket) => {
      connections++;
      if (connections === 1) {
        setTimeout(() => socket.terminate(), 20);
        return;
      }
      socket.on("message", (data: any) => {
        const msg = JSON.parse(String(data));
        socket.send(JSON.stringify({ corrId: msg.corrId, resp: { type: "sent" } }));
      });
    });
    const client = createSimplexClient({ wsUrl: url, reconnectDelayMs: 15 });
    let reconnected = 0;
    client.onReconnect(() => { reconnected++; });
    await client.connect();
    for (let i = 0; i < 50 && connections < 2; i++) await new Promise((r) => setTimeout(r, 10));
    expect(connections).toBe(2);
    await new Promise((r) => setTimeout(r, 20));
    expect(reconnected).toBe(1);
    await expect(client.sendDM("2", "after-reconnect")).resolves.toBeUndefined();
    client.close();
    wss.close();
  });

  it("creates a one-time invitation link", async () => {
    let cmd = "";
    const { wss, url } = await startServer((socket) => {
      socket.on("message", (data: any) => {
        const msg = JSON.parse(String(data));
        cmd = msg.cmd;
        socket.send(JSON.stringify({
          corrId: msg.corrId,
          resp: { type: "invitation", connLinkInvitation: { connFullLink: "simplex:/invitation#abc" } },
        }));
      });
    });
    const client = createSimplexClient({ wsUrl: url });
    await client.connect();
    await expect(client.createInviteLink()).resolves.toBe("simplex:/invitation#abc");
    expect(cmd).toBe("/_connect 1");
    client.close();
    wss.close();
  });
});
