import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createBotContext, createSimplexRuntime } from "../src/simplex/runtime.js";
import type { NavidromeAdmin } from "../src/navidrome.js";
import type { BotContext } from "../src/simplex/bot.js";

function setupContext() {
  const db = openDb(":memory:");
  migrate(db);
  const sendDM = vi.fn(async () => {});
  const broadcast = vi.fn(async () => {});
  const disableCalls = vi.fn(async () => {});
  const simplex = { sendDM, broadcast, disableCalls };
  const run = async <T>(task: () => Promise<T>): Promise<T> => task();
  const register = vi.fn(async () => "SimpleX 接続を確認しました。参加手続きを開始しました。");
  const process = vi.fn(async () => ({
    path: "/music/member/m1/music/song.mp3",
    title: "Song",
    artist: "Artist",
    album: "Album",
    hasArt: false,
    hasLyrics: false,
  }));
  const navidrome = { startScan: vi.fn(async () => {}) };
  const ctx = createBotContext({
    db,
    navidrome: navidrome as unknown as NavidromeAdmin,
    simplex,
    adminContacts: ["admin-1"],
    register,
    registrationQueue: { run },
    downloadQueue: { run },
    ytdlp: { search: vi.fn(async () => [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "T", uploader: "U", durationSec: 1 }]) },
    pipeline: { process },
    scanManager: { schedule: vi.fn() },
    memberRootOf: (memberId) => `/music/member/${memberId}`,
    remainingQuota: () => 123,
    reportError: vi.fn(),
  });
  return { db, ctx, simplex, register, process, navidrome };
}

describe("bot context", () => {
  it("registers contacts and enforces admin contact checks", async () => {
    const { ctx, simplex, register } = setupContext();
    expect(ctx.isAdminContact("admin-1")).toBe(true);
    expect(ctx.isAdminContact("other")).toBe(false);
    const reply = await ctx.registerMember("contact-1");
    expect(reply).toContain("参加手続きを開始しました");
    expect(register).toHaveBeenCalledWith("contact-1");
    expect(simplex.disableCalls).toHaveBeenCalledWith("contact-1");
    expect(simplex.sendDM).toHaveBeenCalledWith("admin-1", expect.stringContaining("新規メンバーが登録されました"));
  });

  it("delegates admin notifications, broadcast, search and downloads", async () => {
    const { ctx, simplex, process, navidrome } = setupContext();
    await ctx.notifyAdmin("notice");
    expect(simplex.sendDM).toHaveBeenCalledWith("admin-1", "notice");
    await ctx.broadcast?.("all");
    expect(simplex.broadcast).toHaveBeenCalledWith("all");
    expect(await ctx.dl!.search("query")).toHaveLength(1);
    expect(await ctx.dl!.remainingBytes("m1")).toBe(123);
    const tracks = await ctx.dl!.download("https://www.youtube.com/watch?v=abcdefghijk", "m1", {}, "uploader");
    expect(tracks).toHaveLength(1);
    expect(process).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      memberMusicDir: "/music/member/m1/music",
    }));
    expect(navidrome.startScan).toHaveBeenCalled();
  });
});

describe("simplex runtime", () => {
  it("handles incoming commands, replies, and reports command failures", async () => {
    const db = openDb(":memory:");
    migrate(db);
    let onMessage: ((msg: { contactId: string; text: string; contactReady?: boolean }) => void) | null = null;
    const simplex = {
      onMessage: vi.fn((handler) => { onMessage = handler; }),
      onReconnect: vi.fn((handler) => { void handler; }),
      configureBot: vi.fn(async () => {}),
      sendDM: vi.fn(async () => {}),
    };
    const report = vi.fn((scope: string, _err: unknown) => "err-1");
    const alerts = { report, flush: vi.fn(async () => {}) };
    const ctx = { db, registerMember: vi.fn(async () => "welcome") } as unknown as BotContext;
    const runtime = createSimplexRuntime({ simplex, ctx, alerts, displayName: "Nosvel", botIcon: "icon" });
    runtime.attach();
    expect(simplex.onMessage).toHaveBeenCalledTimes(1);

    onMessage!({ contactId: "contact-1", text: "", contactReady: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(ctx.registerMember).toHaveBeenCalledWith("contact-1");
    expect(simplex.sendDM).toHaveBeenCalledWith("contact-1", "welcome");

    (ctx.registerMember as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("boom"));
    onMessage!({ contactId: "contact-2", text: "", contactReady: true });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(report).toHaveBeenCalledWith("SimpleX コマンド処理", expect.any(Error), { source: "simplex", contactId: "contact-2" });
    expect(simplex.sendDM).toHaveBeenCalledWith("contact-2", expect.stringContaining("エラーID: err-1"));
  });

  it("configures the bot on startup and reconnect, reporting failures", async () => {
    const db = openDb(":memory:");
    migrate(db);
    let onReconnect: (() => Promise<void>) | null = null;
    const simplex = {
      onMessage: vi.fn(),
      onReconnect: vi.fn((handler) => { onReconnect = handler; }),
      configureBot: vi.fn(async () => {}),
      sendDM: vi.fn(async () => {}),
    };
    const report = vi.fn();
    const alerts = { report, flush: vi.fn(async () => {}) };
    const ctx = { db, registerMember: vi.fn() } as unknown as BotContext;
    const runtime = createSimplexRuntime({ simplex, ctx, alerts, displayName: "Nosvel", botIcon: "icon" });
    runtime.attach();
    await runtime.configure();
    expect(simplex.configureBot).toHaveBeenCalledWith({ displayName: "Nosvel", image: "icon" });

    simplex.configureBot.mockRejectedValueOnce(new Error("reconnect failed"));
    await onReconnect!();
    expect(report).toHaveBeenCalledWith("SimpleX Bot 再設定", expect.any(Error));
    expect(alerts.flush).toHaveBeenCalled();

    simplex.configureBot.mockRejectedValueOnce(new Error("startup failed"));
    await runtime.configure();
    expect(report).toHaveBeenCalledWith("SimpleX Bot 設定", expect.any(Error));
  });
});