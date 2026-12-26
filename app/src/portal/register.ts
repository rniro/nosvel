import type { Hono } from "hono";
import { findUsablePortalInviteById } from "../invites.js";
import { page, esc } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerWebRegistration(app: Hono, ctx: PortalContext): void {
  const { deps, verifyAltchaOnce } = ctx;

  const renderForm = (invite: string, msg = "") => page("Web参加登録", `
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<p>参加登録にはWeb通知の有効化が必要です。登録時に通知の許可を求めます。通知はオフにできません。</p>
<form method="post" action="/share/register" id="register-form">
  <input type="hidden" name="invite" value="${esc(invite)}">
  <input type="hidden" name="pushSubscription" id="push-subscription" value="">
  <label>ユーザー名（3〜32文字の英数字・_.-）<input name="username" autocomplete="username" required></label>
  <label>パスワード（8文字以上）<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">通知を有効にして登録</button>
  <p id="push-msg" class="msg" hidden></p>
</form>
<script type="module" src="/share/assets/altcha.js"></script>`);

  app.get("/share/register", (c) => {
    const invite = c.req.query("invite") ?? "";
    if (!deps.webRegistration || !findUsablePortalInviteById(deps.db, invite)) {
      return c.html(page("Web参加登録", '<p class="msg">参加リンクが無効か期限切れです。<a href="/share/join">新しく発行してください</a></p>'), 400);
    }
    return c.html(renderForm(invite));
  });

  app.post("/share/register", async (c) => {
    const form = await c.req.parseBody();
    const invite = String(form.invite ?? "");
    const username = String(form.username ?? "").trim();
    const password = String(form.password ?? "");
    if (!deps.webRegistration) {
      return c.html(page("Web参加登録", '<p class="msg">登録は現在利用できません。</p>'), 503);
    }
    if (!(await verifyAltchaOnce(form.altcha))) {
      return c.html(renderForm(invite, "確認（CAPTCHA）を完了してください。"), 400);
    }
    let subscription: unknown = null;
    try {
      subscription = JSON.parse(String(form.pushSubscription ?? ""));
    } catch {
      subscription = null;
    }
    const result = await deps.webRegistration({ inviteId: invite, username, password, pushSubscription: subscription });
    if (!result.ok) return c.html(renderForm(invite, result.message), result.status);
    const session = deps.sessions.issue(result.memberId);
    c.header("set-cookie", `mc_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=604800`);
    return c.html(page("Web参加登録完了", `
<p class="msg">登録が完了しました。</p>
<h2>復旧コード（一度だけ表示）</h2>
<p><code>${esc(result.recoveryCode)}</code></p>
<p>安全な場所に保存してください。紛失時は管理者へ連絡してください。</p>
<p><a href="/share/mypage">マイページへ</a></p>`));
  });
}