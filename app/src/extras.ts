import { randomUUID } from "node:crypto";
import type { Context, Hono } from "hono";
import type { DatabaseSync } from "node:sqlite";
import type { Member } from "./members.js";
import { findByUsername, findActiveById, revokeMemberSessions } from "./members.js";
import { consumePasswordResetToken, findUsablePasswordResetToken, issuePasswordResetToken, restorePasswordResetToken } from "./invites.js";
import { listAuditLogs } from "./audit.js";

type ExtraDeps = {
  db: DatabaseSync;
  publicUrl?: string;
  setPassword(userId: string, password: string): Promise<void>;
  notifyMember?(memberId: string, text: string): Promise<void>;
  notifyAdmins?(text: string): Promise<void>;
  isAdminMember?(member: Member): boolean;
  reportError?: (scope: string, err: unknown, context?: Record<string, unknown>) => void;
  audit?: (actorMemberId: string | null, action: string, detail?: string | null) => void;
  operatorName?: string;
  operatorContact?: string;
};
type Helpers = { current(c: Context): Member | null; page(title: string, body: string): string };
const esc = (s: string) => String(s).replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" } as Record<string, string>)[ch] || ch);

export function announcementHtml(db: DatabaseSync): string {
  const row = db.prepare("SELECT body FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 1").get() as { body?: string } | undefined;
  return row?.body ? "<p class=\"msg\"><strong>お知らせ</strong>：" + esc(row.body) + "</p>" : "";
}

export function adminExtrasHtml(db: DatabaseSync): string {
  const anns = db.prepare("SELECT id, body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 5").all() as { id: string; body: string; created_at: string }[];
  const annHtml = anns.length ? "<ul>" + anns.map((a) => "<li>" + esc(a.created_at.slice(0, 16).replace("T", " ")) + " " + esc(a.body.slice(0, 120)) + " <form method=\"post\" action=\"/share/admin/announce/" + esc(a.id) + "/delete\" class=\"inline\"><button type=\"submit\">削除</button></form></li>").join("") + "</ul>" : "<p class=\"hint\">お知らせはありません。</p>";
  const fb = db.prepare("SELECT f.body, f.created_at, m.username FROM feedback f LEFT JOIN members m ON m.id = f.member_id ORDER BY f.created_at DESC LIMIT 20").all() as { body: string; created_at: string; username: string | null }[];
  const fbHtml = fb.length ? "<ul>" + fb.map((f) => "<li><strong>" + esc(f.username || "不明") + "</strong>（" + esc(f.created_at.slice(0, 16).replace("T", " ")) + "）: " + esc(f.body) + "</li>").join("") + "</ul>" : "<p class=\"hint\">フィードバックはありません。</p>";
  const audits = listAuditLogs(db, 50);
  const auditHtml = audits.length ? "<ul>" + audits.map((a) => "<li>" + esc(a.createdAt.slice(0, 19).replace("T", " ")) + " [" + esc(a.action) + "] " + esc(a.actorMemberId ?? "system") + (a.detail ? " " + esc(a.detail) : "") + "</li>").join("") + "</ul>" : "<p class=\"hint\">監査ログはありません。</p>";
  return "<h2>お知らせ</h2><form method=\"post\" action=\"/share/admin/announce\"><label>サイトに表示するお知らせ（2000文字まで）<textarea name=\"body\" rows=\"3\" maxlength=\"2000\" required></textarea></label><button type=\"submit\">お知らせを掲載</button></form>" + annHtml + "<h2>フィードバック</h2>" + fbHtml + "<h2>監査ログ</h2>" + auditHtml;
}

export function registerPortalExtras(app: Hono, deps: ExtraDeps, helpers: Helpers): void {
  const { current, page } = helpers;
  const operatorName = deps.operatorName || "Nosvel運営";
  const operatorContact = deps.operatorContact || "管理者のSimpleX連絡先";
  app.get("/share/terms", (c) => c.html(page("利用規約", `
<p>本サービス「Nosvel」は、利用者本人が適法に保有・利用できる音楽を保存し、本人のみが再生するための個人向けロッカーサービスです。運営者: ${esc(operatorName)}</p>
<h2>1. サービス内容</h2>
<p>本サービスはWebポータル、Navidromeによる本人限定再生、メタデータおよびフレンド間のリスト情報共有を提供します。音源ファイルを他の利用者へ共有する機能は提供しません。</p>
<h2>2. 利用者の責任</h2>
<p>利用者は、アップロード・保存する音源について必要な権利を有し、または権利者から適法に利用する許諾を得ていることを保証します。著作権その他の権利を侵害する音源、違法に取得した音源、第三者の権利を侵害する態様での利用を禁止します。</p>
<h2>3. 外部サービスからの取得機能</h2>
<p>本サービスにはYouTube等の外部サービスから音源を取得する補助機能があります。利用者は、当該外部サービスの利用規約、著作権法その他の法令を自ら確認し、適法かつ規約に適合する範囲でのみ利用するものとします。運営者は、当該機能の利用により生じる権利者・外部サービスとの紛争について責任を負いません。</p>
<h2>4. 禁止行為</h2>
<p>他人のアカウントへのアクセス、脆弱性の悪用、過度な負荷、権利侵害コンテンツの保存・流通、その他運営を妨害する行為を禁止します。</p>
<h2>5. 権利侵害の申立て・削除</h2>
<p>権利者からの正当な削除申立ては、${esc(operatorContact)} まで連絡してください。運営者は内容を確認し、必要に応じて対象データの削除、アカウントの停止その他の措置を行います。</p>
<h2>6. アカウント削除・サービス変更</h2>
<p>利用者はマイページからアカウントを削除できます。運営者は、規約違反、法令違反、運営上の必要がある場合に、事前の通知なく利用停止・削除・機能変更を行うことがあります。</p>
<h2>7. 免責・準拠法</h2>
<p>本サービスは現状有姿で提供され、利用者間または第三者との紛争は当該利用者が解決するものとします。本規約は日本法に準拠します。本規約の変更はサイト上で告知します。</p>
<p class="hint">制定日: 2026-12-25</p>`)));
  app.get("/share/privacy", (c) => c.html(page("プライバシーポリシー", `
<p>運営者: ${esc(operatorName)}。本ポリシーは、本サービスで取り扱う利用者情報と保護方針を示します。</p>
<h2>1. 取得する情報</h2>
<p>ユーザー名、ログイン情報、SimpleX連絡先、利用者が保存する音源・曲情報、プレイリスト・フィードバック、IPアドレス等の通信・セキュリティログを取得します。</p>
<h2>2. 利用目的</h2>
<p>アカウント管理、本人認証、音源の保存・再生、不正利用・権利侵害への対応、障害調査、サービス改善のために利用します。</p>
<h2>3. 保存期間</h2>
<p>音源およびアカウント情報は、利用者の削除または運営停止まで保存します。バックアップ、監査ログ、通信ログは運用上必要な期間保存し、その後削除または匿名化します。</p>
<h2>4. 第三者提供・委託</h2>
<p>運営者は、サービスの提供に必要な範囲でNavidrome、SimpleX、バックアップ先等の外部サービスを利用し、法令に基づく場合を除き、本人の同意なく個人情報を第三者へ提供しません。</p>
<h2>5. 安全管理</h2>
<p>アクセス制御、パスワード・パスキー認証、通信の暗号化、バックアップの暗号化、権限分離等の安全管理措置を講じます。ただし完全な安全性を保証するものではありません。</p>
<h2>6. 開示・訂正・削除・問い合わせ</h2>
<p>利用者本人からの情報の開示・訂正・削除・利用停止等の請求は、${esc(operatorContact)} まで連絡してください。本人確認後、法令に従い対応します。</p>
<h2>7. 改定</h2>
<p>本ポリシーは必要に応じて改定し、変更時はサイト上で告知します。</p>
<p class="hint">制定日: 2026-12-25</p>`)));

  app.get("/share/forgot", (c) => c.html(page("パスワード再設定", "<p>ユーザー名を入力すると、連携済みSimpleXアカウントへ再設定リンクを送ります（該当アカウントがある場合）。</p><form method=\"post\" action=\"/share/forgot\"><label>ユーザー名<input name=\"username\" autocomplete=\"username\" required></label><button type=\"submit\">再設定リンクを送る</button></form>")));
  app.post("/share/forgot", async (c) => {
    const form = await c.req.parseBody();
    const username = String(form.username ?? "").trim();
    const member = findByUsername(deps.db, username);
    const ip = (c.req.header("x-real-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0] ?? "").trim();
    if (member && member.status === "active" && deps.notifyMember) {
      try {
        const now = Date.now();
        const userKey = "user:" + member.id;
        const ipKey = "ip:" + ip;
        const check = (key: string, cooldownMs: number) => {
          const row = deps.db.prepare("SELECT last_at FROM forgot_rate_limits WHERE key = ?").get(key) as { last_at: string } | undefined;
          return !row || now - Date.parse(row.last_at) >= cooldownMs;
        };
        if (check(userKey, 5 * 60 * 1000) && check(ipKey, 60 * 1000)) {
          const set = (key: string) => deps.db.prepare("INSERT INTO forgot_rate_limits (key, last_at) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET last_at = excluded.last_at").run(key, new Date(now).toISOString());
          set(userKey); set(ipKey);
          const { token } = issuePasswordResetToken(deps.db, member.id);
          const base = (deps.publicUrl ?? "https://nosvel.example.com").replace(/\/+$/, "");
          await deps.notifyMember(member.id, "【Nosvel】パスワード再設定\n" + base + "/share/reset?token=" + encodeURIComponent(token) + "\n15分有効・1回限り").catch(() => {});
        }
      } catch (err) { deps.reportError?.("パスワード再設定発行", err, { path: "/share/forgot" }); }
    }
    return c.html(page("パスワード再設定", "<p class=\"msg\">該当するアカウントがある場合、SimpleXへ再設定リンクを送信しました。</p><p><a href=\"/share/login\">ログインへ戻る</a></p>"));
  });
  app.get("/share/reset", (c) => {
    c.header("referrer-policy", "no-referrer");
    const token = c.req.query("token") ?? "";
    const reset = token ? findUsablePasswordResetToken(deps.db, token) : null;
    if (!reset) return c.html(page("パスワード再設定", "<p class=\"msg\">再設定リンクが無効か期限切れです。</p><p><a href=\"/share/forgot\">再発行する</a></p>"), 400);
    return c.html(page("パスワード再設定", "<form method=\"post\" action=\"/share/reset\"><input type=\"hidden\" name=\"token\" value=\"" + esc(token) + "\"><label>新しいパスワード（8文字以上）<input name=\"password\" type=\"password\" autocomplete=\"new-password\" minlength=\"8\" required></label><button type=\"submit\">パスワードを再設定</button></form>"));
  });
  app.post("/share/reset", async (c) => {
    c.header("referrer-policy", "no-referrer");
    const form = await c.req.parseBody();
    const token = String(form.token ?? "");
    const password = String(form.password ?? "");
    const reset = token ? findUsablePasswordResetToken(deps.db, token) : null;
    if (!reset) return c.html(page("パスワード再設定", "<p class=\"msg\">再設定リンクが無効か期限切れです。</p>"), 400);
    if (password.length < 8) return c.html(page("パスワード再設定", "<p class=\"msg\">パスワードは8文字以上にしてください。</p>"), 400);
    const member = findActiveById(deps.db, reset.memberId);
    if (!member) return c.html(page("パスワード再設定", "<p class=\"msg\">アカウントが見つかりません。</p>"), 404);
    if (!consumePasswordResetToken(deps.db, token)) return c.html(page("パスワード再設定", "<p class=\"msg\">再設定リンクが無効か期限切れです。</p>"), 400);
    try { await deps.setPassword(member.navidromeUserId, password); } catch (err) { restorePasswordResetToken(deps.db, token); deps.reportError?.("パスワード再設定", err, { path: "/share/reset" }); return c.html(page("パスワード再設定", "<p class=\"msg\">再設定に失敗しました。</p>"), 502); }
    revokeMemberSessions(deps.db, member.id);
    deps.audit?.(member.id, "account.password_reset");
    return c.html(page("パスワード再設定", "<p class=\"msg\">パスワードを再設定しました。</p><p><a href=\"/share/login\">ログインする</a></p>"));
  });
  app.get("/share/feedback", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    return c.html(page("フィードバック", "<form method=\"post\" action=\"/share/feedback\"><label>要望・不具合・感想（2000文字まで）<textarea name=\"body\" rows=\"6\" maxlength=\"2000\" required></textarea></label><button type=\"submit\">送信</button></form>"));
  });
  app.post("/share/feedback", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const body = String(form.body ?? "").trim();
    if (!body || body.length > 2000) return c.html(page("フィードバック", "<p class=\"msg\">1〜2000文字で入力してください。</p>"), 400);
    deps.db.prepare("INSERT INTO feedback (id, member_id, body, created_at) VALUES (?, ?, ?, ?)").run(randomUUID(), member.id, body, new Date().toISOString());
    deps.audit?.(member.id, "feedback.create");
    void deps.notifyAdmins?.("【Nosvel】フィードバック（" + member.username + "）\n" + body.slice(0, 1500)).catch(() => {});
    return c.html(page("フィードバック", "<p class=\"msg\">送信しました。ありがとうございます。</p>"));
  });
  app.get("/share/announcements", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const rows = deps.db.prepare("SELECT body, created_at FROM announcements WHERE active = 1 ORDER BY created_at DESC LIMIT 20").all() as { body: string; created_at: string }[];
    return c.html(page("お知らせ", rows.length ? "<ul>" + rows.map((r) => "<li><strong>" + esc(r.created_at.slice(0, 16).replace("T", " ")) + "</strong><br>" + esc(r.body) + "</li>").join("") + "</ul>" : "<p class=\"hint\">お知らせはありません。</p>"));
  });
  app.post("/share/admin/announce", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.isAdminMember?.(member)) return c.html(page("管理画面", "<p class=\"msg\">管理者専用です。</p>"), 403);
    const form = await c.req.parseBody();
    const body = String(form.body ?? "").trim();
    if (!body || body.length > 2000) return c.html(page("管理画面", "<p class=\"msg\">1〜2000文字で入力してください。</p>"), 400);
    deps.db.prepare("INSERT INTO announcements (id, body, created_by, created_at, active) VALUES (?, ?, ?, ?, 1)").run(randomUUID(), body, member.id, new Date().toISOString());
    deps.audit?.(member.id, "admin.announce.create", body.slice(0, 100));
    return c.redirect("/share/admin", 303);
  });
  app.post("/share/admin/announce/:id/delete", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.isAdminMember?.(member)) return c.html(page("管理画面", "<p class=\"msg\">管理者専用です。</p>"), 403);
    deps.db.prepare("UPDATE announcements SET active = 0 WHERE id = ?").run(c.req.param("id"));
    deps.audit?.(member.id, "admin.announce.delete", c.req.param("id"));
    return c.redirect("/share/admin", 303);
  });
}