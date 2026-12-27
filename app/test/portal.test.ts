import { describe, it, expect, vi } from "vitest";
import { openDb } from "../src/db.js";
import { migrate } from "../src/schema.js";
import { createMember, softDeleteMember } from "../src/members.js";
import { createLibraryTrack, getLibraryTrack } from "../src/libraryCatalog.js";
import { createInviteGuard } from "../src/guards.js";
import { createSessionSigner } from "../src/session.js";
import { createPortalApp } from "../src/portal.js";
import { issueLoginToken, issueSetupToken } from "../src/invites.js";
import {
  createDownloadJob,
  createDownloadWorker,
  listJobItems,
  markItemDone,
  markItemFailed,
  markJobFinished,
} from "../src/downloadJobs.js";

function setup(overrides: Record<string, unknown> = {}) {
  const db = openDb(":memory:");
  migrate(db);
  const admin = createMember(db, { navidromeUserId: "nd-admin", username: "admin" });
  const sessions = createSessionSigner("test-secret");
  const nav = {
    verifyPassword: vi.fn(async (_u: string, p: string) => p === "Passw0rd!"),
    updateUsername: vi.fn(async () => {}),
    setPassword: vi.fn(async () => {}),
  };
  const deps = {
    db,
    altcha: { challenge: vi.fn(async () => ({ test: true })), verify: vi.fn(async (p: unknown) => p === "good") },
    guard: createInviteGuard({ db, maxMembers: 10, now: () => 1_000_000 }),
    sessions,
    countryOf: () => "JP",
    ...nav,
    issueInvite: vi.fn(async () => "https://simplex.test/invite/abc"),
    download: {
      search: vi.fn(async () => [
        {
          url: "https://www.youtube.com/watch?v=abcdefghijk",
          title: "Test Song",
          uploader: "Artist",
          durationSec: 213,
          videoId: "abcdefghijk",
          thumbnail: "https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg",
          channelVerified: true,
          viewCount: 1234567,
          description: "A description excerpt for the song",
          releaseDate: "2026-01-02",
        },
      ]),
      remainingBytes: vi.fn(async () => 2 * 1024 ** 3),
    },
    enqueueDownload: vi.fn(async () => "job-1"),
    reportError: vi.fn(),
    notifyMember: vi.fn(async () => {}),
    channel: {
      fetch: vi.fn(async () => ({
        title: "Test Channel",
        channelUrl: "https://www.youtube.com/@test/videos",
        items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Channel Video", uploader: "Test Channel", durationSec: 60 }],
        truncated: false,
      })),
    },
    publicUrl: "https://legacy.example.com",
    ...overrides,
  };
  const app = createPortalApp(deps);
  return { db, admin, deps, nav, app, sessions };
}

describe("portal", () => {
  it("serves the top page and health", async () => {
    const { app, deps } = setup();
    expect((await app.request("/share")).status).toBe(200);
    expect(await (await app.request("/share/manifest.webmanifest")).json()).toMatchObject({ short_name: "Nosvel", display: "standalone" });
    expect((await app.request("/share/sw.js")).headers.get("service-worker-allowed")).toBe("/");
    expect(await (await app.request("/share")).text()).toContain("Nosvel Beta");
    const about = await app.request("/share/about");
    expect(about.status).toBe(200);
    expect(await about.text()).toContain("オープンソース");
    const join = await app.request("/share/join");
    expect(await join.text()).toContain('challenge="/share/api/altcha"');
    const res = await app.request("/share/health");
    expect(await res.json()).toEqual({ ok: true, members: 1 });
    expect(deps.altcha).toBeDefined();
  });

  it("serves a strict CSP without hashes or unsafe-inline and loads external scripts/styles", async () => {
    const { app } = setup();
    const res = await app.request("/share");
    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toBe("default-src 'self'; img-src 'self' https://i.ytimg.com data:; style-src 'self'; script-src 'self' blob:; worker-src 'self' blob:; frame-src https://www.youtube-nocookie.com; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("sha256-");
    const html = await res.text();
    expect(html).toContain('<link rel="stylesheet" href="/share/assets/portal.css">');
    expect(html).toContain('<script src="/share/assets/portal.js"></script>');
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(html).not.toMatch(/\son[a-z]+=/i);
    expect(html).not.toMatch(/\sstyle=/i);
    const cssRes = await app.request("/share/assets/portal.css");
    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get("content-type")).toContain("text/css");
    const jsRes = await app.request("/share/assets/portal.js");
    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get("content-type")).toContain("javascript");
    const js = await jsRes.text();
    expect(js).not.toContain("eval(");
    expect(js).not.toMatch(/\son[a-z]+=/i);
    for (const path of ["/share/login", "/share/join"]) {
      const pageHtml = await (await app.request(path)).text();
      expect(pageHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(pageHtml).not.toMatch(/\son[a-z]+=/i);
      expect(pageHtml).not.toMatch(/\sstyle=/i);
    }
  });

  it("streams uploads with declared file metadata and quota errors", async () => {
    const uploadStream = vi.fn(async () => ({ storedAs: "song.mp3" }));
    const { app } = setup({ uploadStream });
    const cookie = await loginCookie(app);
    const ok = await app.request("/share/upload", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-file-name": encodeURIComponent("song.mp3"), "content-length": "7", cookie },
      body: "ID3data",
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/share/add?uploaded=1");
    expect(uploadStream).toHaveBeenCalledTimes(1);
    const bad = await app.request("/share/upload", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-file-name": "evil.exe", "content-length": "1", cookie },
      body: "x",
    });
    expect(bad.status).toBe(400);
    uploadStream.mockRejectedValueOnce(new Error("quota exceeded"));
    const full = await app.request("/share/upload", {
      method: "POST",
      headers: { "content-type": "application/octet-stream", "x-file-name": "song.flac", "content-length": "1", cookie },
      body: "x",
    });
    expect(full.status).toBe(409);
    expect(await full.text()).toContain("残り容量");
  });

  it("uses semantic landmarks and responsive minimal CSS without decorative effects", async () => {
    const { app } = setup();
    const page = await app.request("/share");
    const html = await page.text();
    expect(html).toContain('<header class="site-header">');
    expect(html).toContain('<main id="main">');
    expect(html).toContain('/share/assets/portal.css');
    const css = await (await app.request("/share/assets/portal.css")).text();
    expect(css).toContain("@media (max-width:480px)");
    expect(css).toContain("@media (min-width:481px) and (max-width:1024px)");
    expect(css).toContain("@media (min-width:1025px)");
    expect(css).not.toMatch(/linear-gradient|radial-gradient|box-shadow|transition:|animation:|border-radius/);
  });

  it("serves the Japanese-only interface and removes legacy language switching", async () => {
    const { app } = setup();
    const page = await app.request("/share", { headers: { cookie: "mc_lang=zh" } });
    const html = await page.text();
    expect(html).toContain('<html lang="ja">');
    expect(html).not.toContain('class="lang-switch"');
    const removed = await app.request("/share/lang/zh?next=%2Fshare");
    expect(removed.status).toBe(404);
  });
  it("serves credits page and join page with participation wording", async () => {
    const a = setup();
    const credits = await a.app.request("/share/credits");
    expect(credits.status).toBe(200);
    const html = await credits.text();
    expect(html).toContain("Navidrome");
    expect(html).toContain("DB-IP");
    expect(html).toContain("適法性・権利について");
    const top = await a.app.request("/share");
    const topHtml = await top.text();
    expect(topHtml).toContain("Nosvel");
    expect(topHtml).toContain("適法性・権利について");
    expect(topHtml).not.toContain("https://nosvel.example.com/music");
    const join = await a.app.request("/share/join");
    const joinHtml = await join.text();
    expect(joinHtml).toContain("参加リンク");
    expect(joinHtml).toContain("Web参加登録");
    expect(joinHtml).toContain("SimpleX");
    expect(joinHtml).toContain("/share/credits");
  });

  it("serves troubleshooting and keeps removed direct-access pages unavailable", async () => {
    const { app } = setup();
    const troubleshooting = await app.request("/share/troubleshooting");
    expect(troubleshooting.status).toBe(200);
    const th = await troubleshooting.text();
    expect(th).not.toContain("SFTP に接続できない");
    expect(th).toContain("SimpleX の通知が来ない");
    expect(th).toContain("チャンネル一覧は最大1000曲まで取得します");
    expect((await app.request("/share/clients")).status).toBe(404);
    expect((await app.request("/share/network")).status).toBe(404);
  });

  it("allows invites from outside Japan and rejects bad captcha", async () => {
    const a = setup({ countryOf: () => "US" });
    const r1 = await a.app.request("/share/api/invite", { method: "POST", headers: { "x-real-ip": "1.2.3.4", "content-type": "application/json" }, body: JSON.stringify({ payload: "good" }) });
    expect(r1.status).toBe(200);
    const b = setup();
    const r2 = await b.app.request("/share/api/invite", { method: "POST", headers: { "x-real-ip": "1.2.3.4", "content-type": "application/json" }, body: JSON.stringify({ payload: "bad" }) });
    expect(r2.status).toBe(400);
    const r3 = await b.app.request("/share/api/invite", { method: "POST", headers: { "x-real-ip": "1.2.3.4", "content-type": "application/json" }, body: JSON.stringify({ payload: "good" }) });
    expect(r3.status).toBe(200);
    const body = (await r3.json()) as { link: string; qr: string };
    expect(body.link).toBe("https://simplex.test/invite/abc");
    expect(body.shortLink).toMatch(/^https:\/\/legacy\.example\.com\/share\/i\/[A-Za-z0-9_-]+$/);
    const redirect = await b.app.request(new URL(body.shortLink).pathname);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get("location")).toBe("https://simplex.test/invite/abc");
    expect((await b.app.request("/share/i/nope")).status).toBe(404);
    expect(body.qr).toContain("<svg");
    const r4 = await b.app.request("/share/api/invite", { method: "POST", headers: { "x-real-ip": "1.2.3.4", "content-type": "application/json" }, body: JSON.stringify({ payload: "good" }) });
    expect(r4.status).toBe(429);
  });

  it("logs in and updates username and password", async () => {
    const { app, nav, deps } = setup();
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const pageRes = await app.request("/share/mypage", { headers: { cookie } });
    const pageHtml = await pageRes.text();
    expect(pageHtml).toContain("admin");
    expect(pageHtml).toContain('/share/assets/portal.js');
    const portalJs = await (await app.request("/share/assets/portal.js")).text();
    expect(portalJs).toContain('replace(/\\+/g, "-")');

    const ren = await app.request("/share/mypage/username", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "username=newname",
    });
    expect(ren.status).toBe(303);
    expect(nav.updateUsername).toHaveBeenCalledWith("nd-admin", "newname");
    expect((deps.db.prepare("SELECT username FROM members WHERE id = ?").get((deps.db.prepare("SELECT id FROM members").get() as any).id) as any).username).toBe("newname");

    const pw = await app.request("/share/mypage/password", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "current=Passw0rd!&next=newpassword1",
    });
    expect(pw.status).toBe(200);
    expect(nav.setPassword).toHaveBeenCalledWith("nd-admin", "newpassword1");
  });

  it("sets username and password via one-time setup link", async () => {
    const { app, db, admin, nav } = setup();
    const { token } = issueSetupToken(db, admin.id);
    const form = await app.request(`/share/setup?token=${token}`);
    expect(form.status).toBe(200);
    expect(await form.text()).toContain('name="password"');
    const res = await app.request("/share/setup", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: `token=${token}&username=alice&password=longpassword1`,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("設定が完了しました");
    expect(nav.updateUsername).toHaveBeenCalledWith("nd-admin", "alice");
    expect(nav.setPassword).toHaveBeenCalledWith("nd-admin", "longpassword1");
    expect((db.prepare("SELECT username FROM members WHERE id = ?").get(admin.id) as any).username).toBe("alice");
    const again = await app.request(`/share/setup?token=${token}`);
    expect(again.status).toBe(400);
  });

  it("searches with metadata and previews, then queues a URL addition", async () => {
    const { app, admin, deps, db } = setup();
    const noAuth = await app.request("/share/add");
    expect(noAuth.status).toBe(303);
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const page = await app.request("/share/add", { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("曲を検索");
    createDownloadJob(db, admin.id, [{ url: "https://www.youtube.com/watch?v=pending", title: "Pending" }]);
    const search = await app.request("/share/add/search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "query=Test",
    });
    expect(search.status).toBe(200);
    const searchHtml = await search.text();
    expect(searchHtml).toContain("Test Song");
    expect(searchHtml).toContain("3:33");
    expect(searchHtml).toContain("https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
    expect(searchHtml).toContain('class="preview-btn" data-video-id="abcdefghijk"');
    expect(searchHtml).toContain("認証済み");
    expect(searchHtml).toContain("1,234,567回");
    expect(searchHtml).toContain("A description excerpt for the song");
    expect(searchHtml).toContain('name="pick"');
    expect(searchHtml).toContain('action="/share/add/batch"');
    expect(searchHtml).toContain('id="select-all"');
    expect(searchHtml).toContain('id="selected-count"');
    expect(searchHtml).not.toContain("setTimeout(");
    const add = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=" + encodeURIComponent("https://www.youtube.com/watch?v=abcdefghijk") + "&uploader=Artist",
    });
    expect(add.status).toBe(303);
    expect(add.headers.get("location")).toBe("/share/add?accepted=single");
    expect(deps.enqueueDownload).toHaveBeenCalledWith(admin.id, [
      { url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Artist" },
    ]);
    const accepted = await app.request("/share/add?accepted=single", { headers: { cookie } });
    expect(await accepted.text()).toContain("追加を受け付けました");
    const bad = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=javascript:alert(1)",
    });
    expect(bad.status).toBe(400);
    const nonYoutube = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=" + encodeURIComponent("https://example.com/watch?v=x"),
    });
    expect(nonYoutube.status).toBe(400);
    const channel = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=" + encodeURIComponent("https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ"),
    });
    expect(channel.status).toBe(400);
  });

  it("queues selected search results and validates batch input", async () => {
    const { app, admin, deps, db } = setup();
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const pick = JSON.stringify({ url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Artist", title: "Test Song" });
    const ok = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick }).toString(),
    });
    expect(ok.status).toBe(303);
    expect(ok.headers.get("location")).toBe("/share/add?accepted=batch");
    expect(deps.enqueueDownload).toHaveBeenCalledWith(admin.id, [
      { url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Artist", title: "Test Song" },
    ]);

    const empty = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "",
    });
    expect(empty.status).toBe(400);
    const badUrl = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: JSON.stringify({ url: "javascript:alert(1)", title: "bad" }) }).toString(),
    });
    expect(badUrl.status).toBe(400);
    const malformed = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: "not-json" }).toString(),
    });
    expect(malformed.status).toBe(400);
    const missingUrl = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: JSON.stringify({ title: "no url" }) }).toString(),
    });
    expect(missingUrl.status).toBe(400);
    const nonYoutubePick = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: JSON.stringify({ url: "https://example.com/watch?v=x", title: "bad" }) }).toString(),
    });
    expect(nonYoutubePick.status).toBe(400);
    const longUrl = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: JSON.stringify({ url: "https://www.youtube.com/watch?v=" + "a".repeat(2100), title: "long" }) }).toString(),
    });
    expect(longUrl.status).toBe(400);
    const params = new URLSearchParams();
    for (let i = 0; i < 21; i++) params.append("pick", JSON.stringify({ url: "https://www.youtube.com/watch?v=" + i, title: "x" }));
    const tooMany = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: params.toString(),
    });
    expect(tooMany.status).toBe(400);

    const full = setup();
    full.deps.download.remainingBytes.mockResolvedValue(0);
    const fullLogin = await full.app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const fullCookie = fullLogin.headers.get("set-cookie")!.split(";")[0];
    const quota = await full.app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: fullCookie },
      body: new URLSearchParams({ pick }).toString(),
    });
    expect(quota.status).toBe(409);
    expect(full.deps.enqueueDownload).not.toHaveBeenCalled();

    for (let i = 0; i < 50; i++) {
      createDownloadJob(db, admin.id, [{ url: "https://www.youtube.com/watch?v=cap" + i, title: "Cap " + i }]);
    }
    const capped = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick }).toString(),
    });
    expect(capped.status).toBe(429);
    const cappedUrl = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=" + encodeURIComponent("https://www.youtube.com/watch?v=abcdefghijk"),
    });
    expect(cappedUrl.status).toBe(429);
    expect(deps.enqueueDownload).toHaveBeenCalledTimes(1);
  });

  it("runs an async batch worker, shows progress, and lists added songs", async () => {
    const { app, admin, deps, db } = setup();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const notify = vi.fn(async (_memberId: string, _text: string) => {});
    const worker = createDownloadWorker({
      db,
      remainingBytes: async () => 1024 ** 3,
      processItem: async (url) => {
        await gate;
        if (url.endsWith("bad")) throw new Error("missing audio");
        return {
          path: "/music/x.m4a",
          title: "Worker Song",
          artist: "Worker Artist",
          album: "Worker Album",
          hasArt: true,
          hasLyrics: false,
        };
      },
      rescan: async () => {},
      notify,
      publicUrl: "https://legacy.example.com",
    });
    deps.enqueueDownload = (memberId, items) => worker.enqueue(memberId, items);
    const other = createMember(db, { navidromeUserId: "nd-other", username: "other" });
    const otherJob = createDownloadJob(db, other.id, [{ url: "https://www.youtube.com/watch?v=z", title: "Other" }]);
    const [otherItem] = listJobItems(db, otherJob);
    markItemDone(db, otherItem.id, {
      path: "/music/other.m4a", title: "Other Song", artist: "Other Artist", album: "Other Album", hasArt: false, hasLyrics: false,
    });
    markJobFinished(db, otherJob, "done");

    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const pickParams = new URLSearchParams();
    pickParams.append("pick", JSON.stringify({ url: "https://www.youtube.com/watch?v=abcdefghijk", uploader: "Worker Artist", title: "Test Song" }));
    pickParams.append("pick", JSON.stringify({ url: "https://www.youtube.com/watch?v=xxxxxxxxbad", title: "Bad Song" }));
    const batch = await app.request("/share/add/batch", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: pickParams.toString(),
    });
    expect(batch.status).toBe(303);
    expect(batch.headers.get("location")).toBe("/share/add?accepted=batch");
    const afterBatch = await app.request("/share/add?accepted=batch", { headers: { cookie } });
    const batchHtml = await afterBatch.text();
    expect(batchHtml).toContain("まとめて追加を受け付けました");
    expect(batchHtml).toContain("処理中");
    expect(batchHtml).not.toContain('setTimeout(() => location.assign("/share/add"), 5000)');
    expect(batchHtml).not.toContain("location.reload()");
    expect(batchHtml).toContain("状態を更新");

    const active = await app.request("/share/add", { headers: { cookie } });
    const activeHtml = await active.text();
    expect(activeHtml).toContain("処理中");
    expect(activeHtml).not.toContain('setTimeout(() => location.assign("/share/add"), 5000)');

    release();
    await worker.idle();
    const done = await app.request("/share/add", { headers: { cookie } });
    const doneHtml = await done.text();
    expect(doneHtml).toContain("追加曲一覧");
    expect(doneHtml).toContain("Worker Artist - Worker Song");
    expect(doneHtml).toContain("Worker Album");
    expect(doneHtml).toContain("https://www.youtube.com/watch?v=abcdefghijk");
    expect(doneHtml).toContain("追加できなかった曲");
    expect(doneHtml).toContain("Bad Song");
    expect(doneHtml).toContain("missing audio");
    expect(doneHtml).not.toContain("Other Song");
    expect(doneHtml).not.toContain("setTimeout(");
    expect(doneHtml.indexOf("追加曲一覧")).toBeGreaterThan(doneHtml.indexOf("URL から直接追加"));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify.mock.calls[0][1]).toContain("Worker Artist - Worker Song");
    expect(notify.mock.calls[0][1]).toContain("失敗 1 曲");
    expect(notify.mock.calls[0][1]).toContain("missing audio");
  });

  it("escapes hostile search metadata and falls back from unsafe thumbnails", async () => {
    const { app, deps } = setup();
    deps.download.search.mockResolvedValue([{
      url: "https://www.youtube.com/watch?v=abcdefghijk",
      title: '<script>alert("x")</script>',
      uploader: "<b>Uploader</b>",
      durationSec: 10,
      videoId: "abcdefghijk",
      thumbnail: "javascript:alert(1)",
      description: "<img src=x onerror=alert(1)>",
    }]);
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const res = await app.request("/share/add/search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "query=Test",
    });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
    expect(html).toContain("&lt;b&gt;Uploader&lt;/b&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
    expect(html).not.toContain('<script>alert("x")</script>');
    expect(html).not.toContain("<img src=x");
    expect(html).toContain("https://i.ytimg.com/vi/abcdefghijk/hqdefault.jpg");
  });

  it("retries or dismisses failed items", async () => {
    const { app, admin, deps, db } = setup();
    const job = createDownloadJob(db, admin.id, [
      { url: "https://www.youtube.com/watch?v=retry1", title: "Retry Song" },
      { url: "https://www.youtube.com/watch?v=drop1", title: "Drop Song" },
    ]);
    const items = listJobItems(db, job);
    markItemFailed(db, items[0].id, "err retry");
    markItemFailed(db, items[1].id, "err drop");
    markJobFinished(db, job, "failed");
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const page = await app.request("/share/add", { headers: { cookie } });
    const html = await page.text();
    expect(html).toContain("Retry Song");
    expect(html).toContain("Drop Song");
    expect(html).toContain('action="/share/add/retry"');
    expect(html).toContain("再追加");
    expect(html).toContain('action="/share/add/dismiss"');
    const retry = await app.request("/share/add/retry", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "itemId=" + encodeURIComponent(items[0].id),
    });
    expect(retry.status).toBe(303);
    expect(retry.headers.get("location")).toBe("/share/add?accepted=retry");
    expect(deps.enqueueDownload).toHaveBeenCalledWith(admin.id, [
      { url: "https://www.youtube.com/watch?v=retry1", title: "Retry Song" },
    ]);
    const afterRetry = await (await app.request("/share/add", { headers: { cookie } })).text();
    expect(afterRetry).not.toContain("Retry Song");
    expect(afterRetry).toContain("Drop Song");
    const dismiss = await app.request("/share/add/dismiss", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "itemId=" + encodeURIComponent(items[1].id),
    });
    expect(dismiss.status).toBe(303);
    const afterDismiss = await (await app.request("/share/add", { headers: { cookie } })).text();
    expect(afterDismiss).not.toContain("Drop Song");
    const retryAgain = await app.request("/share/add/retry", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "itemId=" + encodeURIComponent(items[0].id),
    });
    expect(retryAgain.status).toBe(404);
  });

  it("dismisses all visible failed items at once", async () => {
    const { app, admin, db } = setup();
    const job = createDownloadJob(db, admin.id, [
      { url: "https://www.youtube.com/watch?v=one", title: "Failed A" },
      { url: "https://www.youtube.com/watch?v=two", title: "Failed B" },
    ]);
    const items = listJobItems(db, job);
    for (const item of items) markItemFailed(db, item.id, "custom error");
    markJobFinished(db, job, "failed");
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const page = await app.request("/share/add", { headers: { cookie } });
    const html = await page.text();
    expect(html).toContain("Failed A");
    expect(html).toContain("Failed B");
    expect(html).toContain('action="/share/add/dismiss-all"');
    expect(html).not.toContain("/share/add/retry-all");
    const res = await app.request("/share/add/dismiss-all", { method: "POST", headers: { cookie } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/share/add");
    const after = await (await app.request("/share/add", { headers: { cookie } })).text();
    expect(after).not.toContain("Failed A");
    expect(after).not.toContain("Failed B");
  });

  it("fetches a channel list, shows confirmation, and queues selected videos", async () => {
    const { app, admin, deps } = setup();
    deps.channel.fetch.mockResolvedValue({
      title: "Channel X",
      channelUrl: "https://www.youtube.com/@channelx/videos",
      truncated: false,
      items: [
        { url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Video A", uploader: "Channel X", durationSec: 120, videoId: "abcdefghijk" },
        { url: "https://www.youtube.com/watch?v=bcdefghijkl", title: "Video B", uploader: "Channel X", durationSec: 180, videoId: "bcdefghijkl" },
      ],
    });
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    const page = await app.request("/share/add", { headers: { cookie } });
    expect(await page.text()).toContain("チャンネルからまとめて追加");

    const res = await app.request("/share/add/channel", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "channel=" + encodeURIComponent("@channelx") + "&altcha=good",
    });
    expect(res.status).toBe(303);
    const loc = res.headers.get("location")!;
    expect(loc).toMatch(/^\/share\/add\/channel\/[0-9a-f-]+$/);
    expect(deps.channel.fetch).toHaveBeenCalledWith("https://www.youtube.com/@channelx/videos");

    const confirm = await app.request(loc, { headers: { cookie } });
    expect(confirm.status).toBe(200);
    const html = await confirm.text();
    expect(html).toContain("Channel X");
    expect(html).toContain("Video A");
    expect(html).toContain("Video B");
    expect(html).toContain('name="pick"');
    expect(html).toContain('type="checkbox"');

    const post = await app.request(loc + "/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ pick: "1", altcha: "good" }).toString(),
    });
    expect(post.status).toBe(303);
    expect(post.headers.get("location")).toBe("/share/add?accepted=channel");
    expect(deps.enqueueDownload).toHaveBeenCalledWith(admin.id, [
      { url: "https://www.youtube.com/watch?v=bcdefghijkl", uploader: "Channel X", title: "Video B" },
    ]);
    expect((await app.request(loc, { headers: { cookie } })).status).toBe(404);
  });

  it("searches channels without URLs and validates channel flow", async () => {
    const { app, deps } = setup();
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    (deps.notifyMember as any).mockClear();
    const channelUrl = "https://www.youtube.com/channel/UCFv2z4iM5vHrS8bZPq4fHQQ";
    deps.download.search.mockResolvedValue([
      { url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Song A", uploader: "URL Channel", durationSec: 120, channelId: "UCFv2z4iM5vHrS8bZPq4fHQQ", channelUrl: channelUrl + "/videos" },
      { url: "https://www.youtube.com/watch?v=bcdefghijkl", title: "Song B", uploader: "URL Channel", durationSec: 180, channelId: "UCFv2z4iM5vHrS8bZPq4fHQQ", channelUrl: channelUrl + "/videos" },
    ]);
    const found = await app.request("/share/add/channel-search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ channelQuery: "URL Channel", altcha: "good" }).toString(),
    });
    expect(found.status).toBe(200);
    const foundHtml = await found.text();
    expect(foundHtml).toContain("チャンネル検索結果: URL Channel");
    expect(foundHtml).toContain("URL Channel");
    expect(foundHtml).toContain("該当動画 2 件");
    expect(foundHtml).toContain('name="channel"');
    expect(deps.notifyMember).not.toHaveBeenCalled();

    const noCaptcha = await app.request("/share/add/channel-search", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ channelQuery: "URL Channel" }).toString(),
    });
    expect(noCaptcha.status).toBe(400);

    const rejected = await app.request("/share/add/url", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "url=" + encodeURIComponent(channelUrl),
    });
    expect(rejected.status).toBe(400);

    deps.channel.fetch.mockResolvedValue({
      title: "URL Channel",
      channelUrl: channelUrl + "/videos",
      truncated: false,
      items: Array.from({ length: 21 }, (_, i) => ({
        url: "https://www.youtube.com/watch?v=" + String(i).padStart(11, "0"),
        title: "Track " + i,
        uploader: "URL Channel",
        durationSec: 60 + i,
      })),
    });
    const added = await app.request("/share/add/channel", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ channel: channelUrl, altcha: "good" }).toString(),
    });
    expect(added.status).toBe(303);
    const loc = added.headers.get("location")!;
    expect(deps.channel.fetch).toHaveBeenCalledWith(channelUrl + "/videos");

    const empty = await app.request(loc + "/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "altcha=good",
    });
    expect(empty.status).toBe(400);
    const bad = await app.request("/share/add/channel", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ channel: "https://example.com/@nope", altcha: "good" }).toString(),
    });
    expect(bad.status).toBe(400);
    deps.channel.fetch.mockRejectedValueOnce(new Error("network down"));
    const failedFetch = await app.request("/share/add/channel", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({ channel: "@channelx", altcha: "good" }).toString(),
    });
    expect(failedFetch.status).toBe(502);
    expect(deps.reportError).toHaveBeenCalledWith("チャンネル一覧取得", expect.any(Error));

    const params = new URLSearchParams({ altcha: "good" });
    for (let i = 0; i < 21; i++) params.append("pick", String(i));
    const all = await app.request(loc + "/confirm", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: params.toString(),
    });
    expect(all.status).toBe(303);
    expect((deps.enqueueDownload as any).mock.calls.at(-1)[1]).toHaveLength(21);
    expect(deps.notifyMember).toHaveBeenCalledTimes(1);
  });

  it("treats malformed session cookies as unauthenticated", async () => {
    const { app } = setup();
    const res = await app.request("/share/mypage", { headers: { cookie: "mc_session=%E0%A4%A.bad" } });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/share/login");
  });

  it("rejects cross-origin POSTs and revokes sessions on logout and password change", async () => {
    const { app } = setup();
    const evil = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://evil.example" },
      body: "username=admin&password=Passw0rd!",
    });
    expect(evil.status).toBe(403);
    const login = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", origin: "https://legacy.example.com" },
      body: "username=admin&password=Passw0rd!",
    });
    expect(login.status).toBe(303);
    const cookie = login.headers.get("set-cookie")!.split(";")[0];
    expect((await app.request("/share/mypage", { headers: { cookie } })).status).toBe(200);
    const out = await app.request("/share/logout", { method: "POST", headers: { cookie } });
    expect(out.status).toBe(303);
    expect((await app.request("/share/mypage", { headers: { cookie } })).status).toBe(303);
    await new Promise((r) => setTimeout(r, 5));

    const login2 = await app.request("/share/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "username=admin&password=Passw0rd!",
    });
    const cookie2 = login2.headers.get("set-cookie")!.split(";")[0];
    const pw = await app.request("/share/mypage/password", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: cookie2 },
      body: "current=Passw0rd!&next=newpassword1",
    });
    expect(pw.status).toBe(200);
    expect((await app.request("/share/mypage", { headers: { cookie: cookie2 } })).status).toBe(303);
  });

  it("rejects ALTCHA replay for a signed challenge payload", async () => {
    const payload = Buffer.from(JSON.stringify({ challenge: { signature: "sig-replay" }, solution: "1" })).toString("base64");
    const { app } = setup({ altcha: { challenge: vi.fn(async () => ({})), verify: vi.fn(async () => true) } });
    const body = JSON.stringify({ payload });
    const headers = { "content-type": "application/json", "x-real-ip": "1.2.3.4" };
    const first = await app.request("/share/api/invite", { method: "POST", headers, body });
    expect(first.status).toBe(200);
    const second = await app.request("/share/api/invite", { method: "POST", headers, body });
    expect(second.status).toBe(400);
  });

  it("logs in with a one-time notification token and publishes resource status", async () => {
    const { app, admin, db } = setup();
    const { token } = issueLoginToken(db, admin.id);
    const res = await app.request(`/share/auth/token?token=${encodeURIComponent(token)}`);
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe("/share/mypage");
    const setCookie = res.headers.get("set-cookie")!;
    expect(setCookie).toContain("mc_session=");
    const cookie = setCookie.split(";")[0];
    expect((await app.request("/share/mypage", { headers: { cookie } })).status).toBe(200);
    expect((await app.request(`/share/auth/token?token=${encodeURIComponent(token)}`)).status).toBe(401);
    expect((await app.request("/share/auth/token?token=nope")).status).toBe(401);
    const expired = issueLoginToken(db, admin.id, new Date(Date.now() - 20 * 60 * 1000));
    expect((await app.request(`/share/auth/token?token=${encodeURIComponent(expired.token)}`)).status).toBe(401);

    const status = await app.request("/share/status");
    expect(status.status).toBe(200);
    const html = await status.text();
    expect(html).toContain("サービス状態");
    expect(html).toContain("ストレージ");
    expect(html).toContain("メモリ");
    expect(html).toContain("CPU 負荷");
    expect(html).toContain("メンバー数");
    expect(await (await app.request("/share")).text()).toContain("/share/status");
  });

  it("stops issuing invites at capacity", async () => {
    const s = setup();
    s.deps.guard = createInviteGuard({ db: s.db, maxMembers: 1 });
    const r = await s.app.request("/share/api/invite", { method: "POST", headers: { "x-real-ip": "1.2.3.4", "content-type": "application/json" }, body: JSON.stringify({ payload: "good" }) });
    expect(r.status).toBe(429);
  });
});

async function loginCookie(app: ReturnType<typeof setup>["app"], username = "admin") {
  const login = await app.request("/share/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: `username=${username}&password=Passw0rd!`,
  });
  return login.headers.get("set-cookie")!.split(";")[0];
}

describe("profiles and friend-only lists", () => {
  it("validates bio limits, normalizes updates and escapes output", async () => {
    const { app, db, admin } = setup();
    const cookie = await loginCookie(app);
    const before = (db.prepare("SELECT bio FROM members WHERE id = ?").get(admin.id) as { bio: string }).bio;
    const tooLong = await app.request("/share/mypage/bio", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "bio=" + "a".repeat(201),
    });
    expect(tooLong.status).toBe(400);
    const threeLines = await app.request("/share/mypage/bio", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "bio=" + encodeURIComponent("a\nb\nc"),
    });
    expect(threeLines.status).toBe(400);
    expect((db.prepare("SELECT bio FROM members WHERE id = ?").get(admin.id) as { bio: string }).bio).toBe(before);
    const ok = await app.request("/share/mypage/bio", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "bio=hello",
    });
    expect(ok.status).toBe(200);
    expect((db.prepare("SELECT bio FROM members WHERE id = ?").get(admin.id) as { bio: string }).bio).toBe("hello");
    const xss = await app.request("/share/mypage/bio", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "bio=" + encodeURIComponent("<b>x</b>"),
    });
    expect(xss.status).toBe(200);
    const profile = await app.request(`/share/u/${admin.id}`, { headers: { cookie } });
    const html = await profile.text();
    expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
    expect(html).not.toContain("<b>x</b>");
    const mypage = await (await app.request("/share/mypage", { headers: { cookie } })).text();
    expect(mypage).toContain(`/share/u/${admin.id}`);
    expect(mypage).toContain('action="/share/mypage/bio"');
    expect(mypage).toContain('<textarea name="bio"');
    await app.request("/share/mypage/bio", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "bio=" + encodeURIComponent("line1\nline2"),
    });
    expect(await (await app.request("/share/mypage", { headers: { cookie } })).text()).toContain("line1\nline2</textarea>");
  });

  it("shows added tracks to the owner and hides them from non-friends until friendship is accepted", async () => {
    const { app, db, admin } = setup();
    const bob = createMember(db, { navidromeUserId: "nd-bob", username: "bob" });
    const job = createDownloadJob(db, bob.id, [{ url: "https://www.youtube.com/watch?v=bobtrack01", title: "Bob Song" }]);
    const [item] = listJobItems(db, job);
    markItemDone(db, item.id, { path: "/music/bob.m4a", title: "Bob Track", artist: "Bob Artist", album: "Bob Album", hasArt: true, hasLyrics: false });
    markJobFinished(db, job, "done");
    const adminJob = createDownloadJob(db, admin.id, [{ url: "https://www.youtube.com/watch?v=admtrack01", title: "Admin Song" }]);
    const [adminItem] = listJobItems(db, adminJob);
    markItemDone(db, adminItem.id, { path: "/music/admin.m4a", title: "Admin Track", artist: "Admin Artist", album: "Admin Album", hasArt: false, hasLyrics: false });
    markJobFinished(db, adminJob, "done");

    const cookie = await loginCookie(app);
    const own = await app.request(`/share/u/${admin.id}`, { headers: { cookie } });
    expect(own.status).toBe(200);
    const ownHtml = await own.text();
    expect(ownHtml).toContain("Admin Track");
    expect(ownHtml).toContain("追加曲一覧");

    const hidden = await app.request(`/share/u/${bob.id}`, { headers: { cookie } });
    expect(hidden.status).toBe(200);
    const hiddenHtml = await hidden.text();
    expect(hiddenHtml).toContain("フレンドのみ表示されます。");
    expect(hiddenHtml).not.toContain("Bob Track");

    expect(await app.request(`/share/u/${bob.id}`)).toHaveProperty("status", 303);
    expect(await app.request("/share/mypage/bio", { method: "POST", body: "bio=x" })).toHaveProperty("status", 303);
    expect((await app.request("/share/u/00000000-0000-0000-0000-000000000000", { headers: { cookie } })).status).toBe(404);
    softDeleteMember(db, bob.id);
    expect((await app.request(`/share/u/${bob.id}`, { headers: { cookie } })).status).toBe(404);
  });
});

describe("friend management", () => {
  it("requests, accepts, removes a friend and gates the profile list", async () => {
    const { app, db, admin } = setup();
    const bob = createMember(db, { navidromeUserId: "nd-bob", username: "bob" });
    const job = createDownloadJob(db, bob.id, [{ url: "https://www.youtube.com/watch?v=bobtrack02", title: "Bob Song" }]);
    const [item] = listJobItems(db, job);
    markItemDone(db, item.id, { path: "/music/bob.m4a", title: "Bob Track", artist: "Bob Artist", album: "Bob Album", hasArt: false, hasLyrics: false });
    markJobFinished(db, job, "done");
    const adminCookie = await loginCookie(app, "admin");
    const bobCookie = await loginCookie(app, "bob");

    const req = await app.request("/share/friends/request", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: adminCookie },
      body: "username=bob",
    });
    expect(req.status).toBe(200);
    expect(await req.text()).toContain("フレンド申請を送りました。");
    const adminPage = await (await app.request("/share/mypage", { headers: { cookie: adminCookie } })).text();
    expect(adminPage).toContain("送信中の申請");
    expect(adminPage).toContain("bob");
    const bobPage = await (await app.request("/share/mypage", { headers: { cookie: bobCookie } })).text();
    expect(bobPage).toContain("受信した申請");
    expect(bobPage).toContain('action="/share/friends/accept"');

    const accepted = await app.request("/share/friends/accept", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: bobCookie },
      body: "memberId=" + encodeURIComponent(admin.id),
    });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).toContain("フレンド申請を承認しました。");
    expect(await (await app.request("/share/mypage", { headers: { cookie: adminCookie } })).text()).toContain("フレンド一覧");
    const profile = await app.request(`/share/u/${bob.id}`, { headers: { cookie: adminCookie } });
    expect(await profile.text()).toContain("Bob Track");

    const removed = await app.request("/share/friends/remove", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: bobCookie },
      body: "memberId=" + encodeURIComponent(admin.id),
    });
    expect(removed.status).toBe(200);
    expect(await removed.text()).toContain("フレンドを解除しました。");
    const hidden = await (await app.request(`/share/u/${bob.id}`, { headers: { cookie: adminCookie } })).text();
    expect(hidden).not.toContain("Bob Track");
  });

  it("handles validation errors, reject, cancel, unauthorized and third-party actions", async () => {
    const { app, db, admin } = setup();
    const bob = createMember(db, { navidromeUserId: "nd-bob", username: "bob" });
    const carol = createMember(db, { navidromeUserId: "nd-carol", username: "carol" });
    const adminCookie = await loginCookie(app, "admin");
    const bobCookie = await loginCookie(app, "bob");
    const carolCookie = await loginCookie(app, "carol");
    const post = (path: string, cookie: string | undefined, body: string) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? { cookie } : {}) },
        body,
      });

    expect((await post("/share/friends/request", adminCookie, "username=admin")).status).toBe(400);
    expect((await post("/share/friends/request", adminCookie, "username=nobody")).status).toBe(404);
    expect((await post("/share/friends/request", adminCookie, "username=bob")).status).toBe(200);
    expect((await post("/share/friends/request", adminCookie, "username=bob")).status).toBe(409);
    const reverse = await post("/share/friends/request", bobCookie, "username=admin");
    expect(reverse.status).toBe(409);
    expect(await reverse.text()).toContain("相手から申請が届いています。");
    const thirdAccept = await post("/share/friends/accept", carolCookie, "memberId=" + admin.id);
    expect(thirdAccept.status).toBe(400);
    expect(await thirdAccept.text()).toContain("処理できない申請です。");
    expect((await post("/share/friends/reject", carolCookie, "memberId=" + admin.id)).status).toBe(400);
    expect((await post("/share/friends/request", undefined, "username=bob")).status).toBe(303);

    const rejected = await post("/share/friends/reject", bobCookie, "memberId=" + admin.id);
    expect(rejected.status).toBe(200);
    expect(await rejected.text()).toContain("フレンド申請を拒否しました。");
    expect((await post("/share/friends/request", adminCookie, "username=carol")).status).toBe(200);
    const cancelled = await post("/share/friends/cancel", adminCookie, "memberId=" + carol.id);
    expect(cancelled.status).toBe(200);
    expect(await cancelled.text()).toContain("フレンド申請を取り消しました。");
    const page = await (await app.request("/share/mypage", { headers: { cookie: adminCookie } })).text();
    expect(page).toContain("送信中の申請はありません。");
    void bob;
  });

  it("reports unhandled HTTP errors with request context", async () => {
    const { app, deps, sessions } = setup();
    vi.spyOn(sessions, "verify").mockImplementation(() => { throw new Error("boom"); });
    const res = await app.request("/share/mypage", { headers: { cookie: "mc_session=x" } });
    expect(res.status).toBe(500);
    expect(deps.reportError).toHaveBeenCalledWith(
      expect.stringContaining("/share/mypage"),
      expect.any(Error),
      expect.objectContaining({ source: "portal", method: "GET", path: "/share/mypage", status: 500 }),
    );
  });
});

describe("search and library", () => {
  it("searches artists and albums, fetches album preview, and searches own library", async () => {
    const channel = {
      fetch: vi.fn(async () => ({ title: "Artist A", channelUrl: "https://www.youtube.com/@a/videos", items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Song", uploader: "A", durationSec: 10 }], truncated: false })),
      searchArtists: vi.fn(async () => [{ id: "UC1", name: "Artist A", channelUrl: "https://www.youtube.com/channel/UC1" }]),
      searchAlbums: vi.fn(async () => [{ id: "MPREb_1", name: "Album One", browseUrl: "https://music.youtube.com/browse/MPREb_1", trackCount: 1 }]),
      fetchAlbum: vi.fn(async () => ({ title: "Album One", channelUrl: "https://music.youtube.com/browse/MPREb_1", items: [{ url: "https://www.youtube.com/watch?v=abcdefghijk", title: "Track", uploader: "Artist", durationSec: 10 }], truncated: false })),
    };
    const library = {
      albums: vi.fn(async () => [{ id: "al1", name: "My Album", artist: "My Artist", songCount: 2 }]),
      songs: vi.fn(async () => [{ id: "s1", title: "My Song", artist: "My Artist", album: "My Album" }]),
    };
    const { app } = setup({ channel, library });
    const cookie = await loginCookie(app);
    const artist = await app.request("/share/add?type=artist&q=Artist", { headers: { cookie } });
    expect(artist.status).toBe(200);
    expect(await artist.text()).toContain("Artist A");
    const album = await app.request("/share/add?type=album&q=Album", { headers: { cookie } });
    expect(await album.text()).toContain("Album One");
    const fetchArtist = await app.request("/share/add/artist", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "channel=" + encodeURIComponent("https://www.youtube.com/@artist") + "&altcha=good",
    });
    expect(fetchArtist.status).toBe(303);
    expect(fetchArtist.headers.get("location")).toMatch(/^\/share\/add\/channel\//);
    const fetchAlbum = await app.request("/share/add/album", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "albumUrl=" + encodeURIComponent("https://music.youtube.com/browse/MPREb_1") + "&altcha=good",
    });
    expect(fetchAlbum.status).toBe(303);
    const lib = await app.request("/share/library?q=Song", { headers: { cookie } });
    expect(lib.status).toBe(200);
    const html = await lib.text();
    expect(html).toContain("My Album");
    expect(html).toContain("My Song");
    expect(await (await app.request("/share")).text()).toContain('action="/share/add"');
  });

  it("lists duplicate song candidates on the library page", async () => {
    const library = {
      albums: vi.fn(async () => []),
      songs: vi.fn(async () => [
        { id: "s1", title: "Same Song", artist: "Artist", album: "Album A" },
        { id: "s2", title: " same  song! ", artist: "ARTIST", album: "Album B" },
        { id: "s3", title: "Unique", artist: "Artist", album: "Album A" },
      ]),
      deleteSong: vi.fn(async () => true),
    };
    const { app } = setup({ library });
    const cookie = await loginCookie(app);
    const res = await app.request("/share/library", { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("重複候補");
    expect(html).toContain("Album A");
    expect(html).toContain("Album B");
  });
});

describe("account settings and passkeys", () => {
  it("issues simplex link and deletes account after confirmation", async () => {
    const issueSimplexLink = vi.fn(async () => "https://simplex.chat/invite/test");
    const deleteAccount = vi.fn(async () => {});
    const { app, admin } = setup({ issueSimplexLink, deleteAccount });
    const cookie = await loginCookie(app);
    for (const path of ["/share/mypage/sftp", "/share/mypage/ssh-key", "/share/mypage/smb-password"]) {
      expect((await app.request(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "x=1" })).status).toBe(404);
    }
    const link = await app.request("/share/mypage/simplex-link", { method: "POST", headers: { cookie } });
    expect(link.status).toBe(200);
    expect(await link.text()).toContain("https://simplex.chat/invite/test");
    const badPw = await app.request("/share/mypage/delete", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "current=wrong&confirm=yes",
    });
    expect(badPw.status).toBe(401);
    expect(deleteAccount).not.toHaveBeenCalled();
    const del = await app.request("/share/mypage/delete", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "current=Passw0rd!&confirm=yes",
    });
    expect(del.status).toBe(200);
    expect(deleteAccount).toHaveBeenCalledWith(expect.objectContaining({ id: admin.id }));
  });

  it("issues passkey login options and rejects bogus verification", async () => {
    const { app } = setup();
    expect((await app.request("/share/passkey/register/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(401);
    const opt = await app.request("/share/passkey/login/options", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(opt.status).toBe(200);
    const data = await opt.json() as { challengeId: string; options: { challenge: string } };
    expect(data.challengeId).toBeTruthy();
    expect(data.options.challenge).toBeTruthy();
    const bad = await app.request("/share/passkey/login/verify", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ challengeId: data.challengeId, response: { id: "nope" } }),
    });
    expect(bad.status).toBe(401);
  });
});

describe("recovery, feedback and announcements", () => {
  it("sends a SimpleX reset link and resets password once", async () => {
    const { app, admin, nav, deps } = setup();
    const forgot = await app.request("/share/forgot", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: "username=admin",
    });
    expect(forgot.status).toBe(200);
    const msg = deps.notifyMember.mock.calls.map((x: any[]) => x[1]).join("\n");
    const token = /reset\?token=([A-Za-z0-9_-]+)/.exec(msg)?.[1];
    expect(token).toBeTruthy();
    expect(await (await app.request("/share/reset?token=" + token)).text()).toContain("新しいパスワード");
    const ok = await app.request("/share/reset", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "token=" + encodeURIComponent(token!) + "&password=newpassword1",
    });
    expect(ok.status).toBe(200);
    expect(nav.setPassword).toHaveBeenCalledWith(admin.navidromeUserId, "newpassword1");
    expect((await app.request("/share/reset?token=" + token)).status).toBe(400);
  });

  it("stores feedback and admin panel is removed", async () => {
    const notifyAdmins = vi.fn(async () => {});
    const { app, deps } = setup({ notifyAdmins });
    const cookie = await loginCookie(app);
    const fb = await app.request("/share/feedback", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "body=good+site",
    });
    expect(fb.status).toBe(200);
    expect(notifyAdmins).toHaveBeenCalledWith(expect.stringContaining("good site"));
    expect((await app.request("/share/admin", { headers: { cookie } })).status).toBe(404);
    const ann = await app.request("/share/admin/announce", {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", cookie }, body: "body=test",
    });
    expect(ann.status).toBe(404);
    expect(deps.db.prepare("SELECT COUNT(*) AS n FROM feedback").get()).toMatchObject({ n: 1 });
  });
});


describe("library data quality", () => {
  it("shows quality issues and auto-fixes metadata from the portal", async () => {
    const { app, db, admin } = setup();
    const track = createLibraryTrack(db, {
      memberId: admin.id,
      title: "Kanaria",
      artist: "【歌ってみた】KING",
      album: "YouTube Singles",
      albumArtist: "【歌ってみた】KING",
      date: "2021-10-07",
      genre: "アニメ",
      trackNo: null,
      hasArt: true,
      hasLyrics: false,
      ext: ".m4a",
      mimeType: "audio/mp4",
      objectKey: "member/1/tracks/a.m4a",
      sizeBytes: 100,
      sha256: "a".repeat(64),
    });
    const cookie = await loginCookie(app);
    const before = await app.request("/share/library/quality", { headers: { cookie } });
    expect(before.status).toBe(200);
    const beforeHtml = await before.text();
    expect(beforeHtml).toContain("データ品質チェック");
    expect(beforeHtml).toContain("曲名とアーティストが逆転");
    expect(beforeHtml).toContain("トラック番号なし");
    const fixed = await app.request("/share/library/quality/fix", {
      method: "POST",
      headers: { cookie },
    });
    expect(fixed.status).toBe(303);
    expect(fixed.headers.get("location")).toContain("fixed=1");
    expect(getLibraryTrack(db, admin.id, track.id)).toMatchObject({
      title: "KING",
      artist: "Kanaria",
      albumArtist: "Kanaria",
    });
  });

  it("edits full metadata from the song detail page", async () => {
    const dbMember = "placeholder";
    void dbMember;
    const { app, db, admin } = setup({
      library: {
        albums: vi.fn(async () => []),
        songs: vi.fn(async () => []),
        song: vi.fn(async (_memberId: string, id: string) => ({
          id, title: "Old", artist: "Artist", album: "Album", genre: "Other", lyrics: "", hasLyrics: false,
        })),
      },
    });
    const track = createLibraryTrack(db, {
      memberId: admin.id,
      title: "Old",
      artist: "Artist",
      album: "Album",
      albumArtist: "Artist",
      genre: "Other",
      ext: ".m4a",
      mimeType: "audio/mp4",
      objectKey: "member/1/tracks/b.m4a",
      sizeBytes: 100,
      sha256: "b".repeat(64),
    });
    const cookie = await loginCookie(app);
    const detail = await app.request("/share/library/song/" + track.id, { headers: { cookie } });
    expect(detail.status).toBe(200);
    expect(await detail.text()).toContain('action="/share/library/song/' + track.id + '/metadata"');
    const saved = await app.request("/share/library/song/" + track.id + "/metadata", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: new URLSearchParams({
        title: "New Title", artist: "New Artist", album: "New Album", albumArtist: "New Artist",
        date: "2024-02-03", genre: "J-Pop", trackNo: "7",
      }).toString(),
    });
    expect(saved.status).toBe(303);
    expect(getLibraryTrack(db, admin.id, track.id)).toMatchObject({
      title: "New Title", artist: "New Artist", album: "New Album", albumArtist: "New Artist",
      date: "2024-02-03", genre: "J-Pop", trackNo: 7,
    });
  });
});


describe("library playlists", () => {
  it("creates a playlist from the portal, adds a library track and streams it", async () => {
    const library = {
      albums: vi.fn(async () => []),
      songs: vi.fn(async () => []),
      song: vi.fn(async (_memberId: string, id: string) => ({
        id, title: "Playlist Song", artist: "Artist", album: "Album", genre: "J-Pop", lyrics: "", hasLyrics: false,
      })),
      stream: vi.fn(async () => new Response("audio")),
    };
    const { app, db, admin, sessions } = setup({ library });
    const track = createLibraryTrack(db, {
      memberId: admin.id,
      title: "Playlist Song", artist: "Artist", album: "Album", albumArtist: "Artist",
      genre: "J-Pop", trackNo: 1, hasArt: false, hasLyrics: false,
      ext: ".m4a", mimeType: "audio/mp4", objectKey: "member/admin/tracks/p.m4a", sizeBytes: 100, sha256: "c".repeat(64),
    });
    const cookie = await loginCookie(app);
    const created = await app.request("/share/lists/create", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "name=" + encodeURIComponent("夜のリスト"),
    });
    expect(created.status).toBe(303);
    const loc = created.headers.get("location")!;
    expect(loc).toMatch(/^\/share\/lists\//);
    const playlistId = loc.split("/").pop()!;
    const detail = await app.request("/share/lists/" + playlistId, { headers: { cookie } });
    expect(detail.status).toBe(200);
    const detailHtml = await detail.text();
    expect(detailHtml).toContain("夜のリスト");
    expect(detailHtml).toContain("Playlist Song");
    const added = await app.request("/share/lists/add-track", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie },
      body: "playlistId=" + encodeURIComponent(playlistId) + "&trackId=" + encodeURIComponent(track.id) + "&returnTo=song",
    });
    expect(added.status).toBe(303);
    expect(added.headers.get("location")).toBe("/share/library/song/" + track.id);
    const after = await (await app.request("/share/lists/" + playlistId, { headers: { cookie } })).text();
    expect(after).toContain("Playlist Song");
    expect(after).toContain("/share/library/song/" + track.id);
    expect(after).toContain("/share/library/stream/" + track.id);
    expect(after).toContain("<audio controls");
    const song = await app.request("/share/library/song/" + track.id, { headers: { cookie } });
    expect(song.status).toBe(200);
    expect(await song.text()).toContain('action="/share/lists/add-track"');
    const bob = createMember(db, { navidromeUserId: "nd-bob-pl", username: "bobpl" });
    const bobCookie = "mc_session=" + sessions.issue(bob.id);
    const forbidden = await app.request("/share/lists/add-track", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: bobCookie },
      body: "playlistId=" + encodeURIComponent(playlistId) + "&trackId=" + encodeURIComponent(track.id),
    });
    expect(forbidden.status).toBe(400);
  });
});
