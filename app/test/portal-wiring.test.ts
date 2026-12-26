import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember } from "../src/members.js";
import { parseDbipCsv } from "../src/geoip.js";
import { createPortalDeps, type PortalWiringDeps } from "../src/portal/wiring.js";
import type { NavidromeAdmin } from "../src/navidrome.js";
import type { DownloadContext } from "../src/downloads.js";

function setup(configOverrides: Partial<PortalWiringDeps["config"]> = {}) {
  const db = openDb(":memory:");
  migrate(db);
  const member = createMember(db, { navidromeUserId: "nd-1", username: "alice" });
  const navidrome = {
    verifyPassword: vi.fn(async (_username: string, password: string) => password === "ok"),
    updateUsername: vi.fn(async () => {}),
    setPassword: vi.fn(async () => {}),
    listLibraries: vi.fn(async () => [{ id: 1, path: `/music/member/${member.id}/music` }]),
    listAlbums: vi.fn(async () => [{ id: "a1", libraryId: 1, name: "Album", artist: "Artist" }]),
    listSongs: vi.fn(async () => []),
    subsonicStreamUrl: vi.fn((songId: string) => `https://nd.test/stream/${songId}`),
    startScan: vi.fn(async () => {}),
    deleteUser: vi.fn(async () => {}),
    deleteLibrary: vi.fn(async () => {}),
    createUser: vi.fn(async () => ({ id: "u1" })),
    createLibrary: vi.fn(async () => ({ id: "l1" })),
    assignLibrary: vi.fn(async () => {}),
  } as unknown as NavidromeAdmin;
  const simplex = { createInviteLink: vi.fn(async () => "https://simplex.test/invite") };
  const alerts = { report: vi.fn(() => "alert-1") };
  const account = {
    deleteAccount: vi.fn(async () => {}),
    avatar: { set: vi.fn(async () => {}), get: vi.fn(async () => null) },
  };
  const uploads = {
    uploadFile: vi.fn(async () => ({ storedAs: "a.mp3" })),
    uploadStream: vi.fn(async () => ({ storedAs: "b.mp3" })),
  };
  const downloadContext: DownloadContext = {
    search: vi.fn(async () => []),
    download: vi.fn(async () => []),
    remainingBytes: vi.fn(async () => 100),
    pending: { set() {}, get() { return null; }, clear() {} },
  };
  const ytdlp = {
    fetchChannel: vi.fn(async () => ({ title: "Channel", channelUrl: "https://yt.test/channel", items: [], truncated: false })),
    searchArtists: vi.fn(async () => []),
    searchAlbums: vi.fn(async () => []),
    fetchAlbum: vi.fn(async () => ({ title: "Album", channelUrl: "https://yt.test/album", items: [], truncated: false })),
  };
  const downloadWorker = { enqueue: vi.fn(() => "job-1") };
  const notifyMember = vi.fn(async () => {});
  const config = {
    publicUrl: "https://example.test",
    enableYoutubeDownload: true,
    sessionSecret: "secret",
    altchaHmacKey: "hmac",
    maxMembers: 10,
    inviteCooldownMs: 0,
    operatorName: "運営",
    operatorContact: "contact",
    downloadWorkerUrl: "https://worker.test" as string | null,
    downloadWorkerToken: "token" as string | null,
    memberMusicRoot: "/music/member",
    ...configOverrides,
  };
  const deps = createPortalDeps({
    config,
    db,
    navidrome,
    simplex,
    alerts,
    geoRanges: parseDbipCsv("1.0.0.0,1.0.0.255,JP\n"),
    linkIssueQueue: { run: async (task) => task() },
    account,
    uploads,
    downloadContext,
    ytdlp,
    downloadWorker,
    notifyMember,
  });
  return { db, member, navidrome, simplex, alerts, account, uploads, downloadContext, ytdlp, downloadWorker, notifyMember, deps };
}

describe("portal wiring", () => {
  it("connects auth, country lookup, library, channel, uploads and notifications", async () => {
    const { db, member, navidrome, downloadContext, ytdlp, uploads, notifyMember, deps } = setup();
    expect(await deps.verifyPassword("alice", "ok")).toBe(true);
    expect(await deps.verifyPassword("alice", "bad")).toBe(false);
    await deps.updateUsername(member.id, "alice2");
    expect(navidrome.updateUsername).toHaveBeenCalledWith(member.id, "alice2");
    await deps.setPassword(member.id, "newpass");
    expect(navidrome.setPassword).toHaveBeenCalledWith(member.id, "newpass");
    expect(deps.countryOf?.("1.0.0.5")).toBe("JP");
    expect(deps.download).toBe(downloadContext);
    expect((await deps.library!.albums(member.id)).map((a) => a.id)).toEqual(["a1"]);
    expect((await deps.channel!.fetch("https://yt.test/channel")).title).toBe("Channel");
    expect(deps.channel?.searchArtists).toBeDefined();
    expect(deps.channel?.searchAlbums).toBeDefined();
    expect(await deps.channel!.fetchAlbum("https://yt.test/album")).toMatchObject({ title: "Album" });
    expect(deps.uploadFile).toBe(uploads.uploadFile);
    expect(deps.uploadStream).toBe(uploads.uploadStream);
    await deps.notifyMember?.(member.id, "hello");
    expect(notifyMember).toHaveBeenCalledWith(member.id, "hello");
    expect(ytdlp.fetchChannel).toHaveBeenCalled();
    deps.audit?.(member.id, "test.action", "detail");
    const row = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'test.action'").get() as { n: number };
    expect(Number(row.n)).toBe(1);
  });

  it("reports YouTube worker status and handles disabled or unconfigured modes", async () => {
    const { deps } = setup();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ cookie_age_sec: 123.9 }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      expect(await deps.youtubeStatus?.()).toEqual({ enabled: true, ok: true, cookieAgeSec: 123 });
      fetchMock.mockResolvedValueOnce(new Response("bad", { status: 500 }));
      expect(await deps.youtubeStatus?.()).toEqual({ enabled: true, ok: false, cookieAgeSec: null });
      fetchMock.mockRejectedValueOnce(new Error("offline"));
      expect(await deps.youtubeStatus?.()).toEqual({ enabled: true, ok: false, cookieAgeSec: null });
    } finally {
      vi.unstubAllGlobals();
    }

    const disabled = setup({ enableYoutubeDownload: false }).deps;
    expect(await disabled.youtubeStatus?.()).toEqual({ enabled: false, ok: false, cookieAgeSec: null });
    expect(disabled.download).toBeUndefined();
    expect(disabled.channel).toBeUndefined();
    expect(disabled.enqueueDownload).toBeUndefined();

    const unconfigured = setup({ downloadWorkerUrl: null, downloadWorkerToken: null }).deps;
    expect(await unconfigured.youtubeStatus?.()).toEqual({ enabled: true, ok: false, cookieAgeSec: null });
  });

  it("serializes invite issuing and enforces pending invite state", async () => {
    const { member, simplex, deps } = setup();
    const link = await deps.issueInvite?.("1.2.3.4");
    expect(link).toBe("https://simplex.test/invite");
    expect(simplex.createInviteLink).toHaveBeenCalledTimes(1);
    await expect(deps.issueSimplexLink?.(member.id)).rejects.toThrow("portal invite pending");
    expect(simplex.createInviteLink).toHaveBeenCalledTimes(1);
  });

  it("issues a web registration link and stores a portal invite", async () => {
    const { db, deps } = setup();
    const link = await deps.issueWebInvite?.("1.2.3.4");
    expect(link).toMatch(/^https:\/\/example\.test\/share\/register\?invite=/);
    const inviteId = new URL(link!).searchParams.get("invite");
    expect(inviteId).toBeTruthy();
    const row = db.prepare("SELECT id FROM portal_invites WHERE id = ? AND used_at IS NULL").get(inviteId) as { id: string } | undefined;
    expect(row?.id).toBe(inviteId);
  });

  it("audits download enqueueing and issues verifiable stream tokens", async () => {
    const { db, member, downloadWorker, deps } = setup();
    const items = [{ url: "https://www.youtube.com/watch?v=abcdefghijk" }];
    expect(deps.enqueueDownload?.(member.id, items)).toBe("job-1");
    expect(downloadWorker.enqueue).toHaveBeenCalledWith(member.id, items);
    const row = db.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE action = 'download.enqueue'").get() as { n: number };
    expect(Number(row.n)).toBe(1);
    const token = deps.issueStreamToken?.(member.id, "song-1");
    expect(deps.verifyStreamToken?.(token!)).toEqual({ memberId: member.id, songId: "song-1" });
  });
});