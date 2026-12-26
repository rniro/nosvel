import type { Hono } from "hono";
import { findActiveById, findByUsername, revokeMemberSessions, updateUsername } from "../members.js";
import { consumeLoginToken, consumeSetupToken, findUsableSetupToken, restoreSetupToken } from "../invites.js";
import { issueRecoveryCode } from "../recovery.js";
import { issuePasskeyLogin, issuePasskeyRegistration, verifyPasskeyLogin, verifyPasskeyRegistration } from "../passkeys.js";
import { page, esc } from "./html.js";
import type { PortalContext } from "./context.js";
import { allowRateLimit, clientIp } from "../rateLimit.js";

export function registerAuth(app: Hono, ctx: PortalContext): void {
  const { deps, current, reportPortalError, notifyMember } = ctx;

  app.get("/share/auth/token", (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    const token = c.req.query("token") ?? "";
    const memberId = consumeLoginToken(deps.db, token);
    const member = memberId ? findActiveById(deps.db, memberId) : null;
    if (!member) {
      return c.html(page("ログイン", `<p class="msg">ログインリンクが無効か期限切れです。<a href="/share/login">戻る</a></p>`), 401);
    }
    const session = deps.sessions.issue(member.id);
    c.header("set-cookie", `mc_session=${session}; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=604800`);
    return c.redirect("/share/mypage", 303);
  });

  app.post("/share/passkey/register/options", async (c) => {
    const member = current(c);
    if (!member) return c.json({ error: "ログインが必要です" }, 401);
    try {
      const result = await issuePasskeyRegistration(deps.db, member, deps.publicUrl);
      deps.audit?.(member.id, "passkey.register.start");
      return c.json(result);
    } catch (err) { reportPortalError(c, "パスキー登録開始", err); return c.json({ error: "登録を開始できませんでした" }, 500); }
  });

  app.post("/share/passkey/register/verify", async (c) => {
    const member = current(c);
    if (!member) return c.json({ error: "ログインが必要です" }, 401);
    const body = await c.req.json().catch(() => ({})) as { challengeId?: string; response?: unknown };
    const ok = typeof body.challengeId === "string" && body.response && await verifyPasskeyRegistration(deps.db, member.id, body.challengeId, body.response as never, deps.publicUrl);
    if (!ok) {
      deps.audit?.(member.id, "passkey.register.fail");
      return c.json({ error: "パスキー登録に失敗しました" }, 400);
    }
    deps.audit?.(member.id, "passkey.register.ok");
    return c.json({ ok: true });
  });

  app.post("/share/passkey/login/options", async (c) => {
    const ip = clientIp(c.req.raw.headers);
    if (!allowRateLimit(deps.db, "passkey-options:" + ip, 5 * 60_000)) {
      deps.audit?.(null, "passkey.login.ratelimit", ip);
      return c.json({ error: "ログイン試行が多すぎます" }, 429);
    }
    try { return c.json(await issuePasskeyLogin(deps.db, deps.publicUrl)); }
    catch (err) { reportPortalError(c, "パスキーログイン開始", err); return c.json({ error: "ログインを開始できませんでした" }, 500); }
  });

  app.post("/share/passkey/login/verify", async (c) => {
    const body = await c.req.json().catch(() => ({})) as { challengeId?: string; response?: unknown };
    const memberId = typeof body.challengeId === "string" && body.response ? await verifyPasskeyLogin(deps.db, body.challengeId, body.response as never, deps.publicUrl) : null;
    const member = memberId ? findActiveById(deps.db, memberId) : null;
    if (!member) return c.json({ error: "パスキーログインに失敗しました" }, 401);
    const token = deps.sessions.issue(member.id);
    c.header("set-cookie", `mc_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=604800`);
    notifyMember(member, `【Nosvel】Webにログインしました。\nユーザー名: ${member.username}\n日時: ${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}\n心当たりがない場合はパスワードを変更してください。`);
    return c.json({ ok: true });
  });


  app.get("/share/setup", (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    const token = c.req.query("token") ?? "";
    const setup = token ? findUsableSetupToken(deps.db, token) : null;
    if (!setup) {
      return c.html(page("参加設定", `<p class="msg">設定リンクが無効か期限切れです。<a href="/share/join">参加リンクを再発行してください</a></p>`), 400);
    }
    return c.html(page("参加設定", `
<p>ユーザー名とパスワードを設定します。</p>
<form method="post" action="/share/setup">
  <input type="hidden" name="token" value="${esc(token)}">
  <label>ユーザー名（3〜32文字の英数字・_.-）<input name="username" autocomplete="username" required></label>
  <label>パスワード（8文字以上）<input name="password" type="password" autocomplete="new-password" minlength="8" required></label>
  <button type="submit">設定する</button>
</form>`));
  });

  app.post("/share/setup", async (c) => {
    c.header("referrer-policy", "no-referrer");
    c.header("cache-control", "no-store");
    const form = await c.req.parseBody();
    const token = String(form.token ?? "");
    const setup = token ? findUsableSetupToken(deps.db, token) : null;
    if (!setup) {
      return c.html(page("参加設定", `<p class="msg">設定リンクが無効か期限切れです。<a href="/share/join">参加リンクを再発行してください</a></p>`), 400);
    }
    const member = findActiveById(deps.db, setup.memberId);
    if (!member) return c.html(page("参加設定", `<p class="msg">メンバーが見つかりません。</p>`), 404);
    const username = String(form.username ?? "").trim();
    const password = String(form.password ?? "");
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return c.html(page("参加設定", `<p class="msg">ユーザー名は3〜32文字の英数字・_.- にしてください。<a href="/share/setup?token=${esc(token)}">戻る</a></p>`), 400);
    }
    if (password.length < 8) {
      return c.html(page("参加設定", `<p class="msg">パスワードは8文字以上にしてください。<a href="/share/setup?token=${esc(token)}">戻る</a></p>`), 400);
    }
    const existing = findByUsername(deps.db, username);
    if (existing && existing.id !== member.id) {
      return c.html(page("参加設定", `<p class="msg">そのユーザー名は使用中です。<a href="/share/setup?token=${esc(token)}">戻る</a></p>`), 409);
    }
    if (!consumeSetupToken(deps.db, token)) {
      return c.html(page("参加設定", `<p class="msg">設定リンクは既に使用されています。<a href="/share/join">参加リンクを再発行してください</a></p>`), 400);
    }
    try {
      if (deps.setupAccount) {
        await deps.setupAccount(member.navidromeUserId, username, password);
      } else {
        await deps.updateUsername(member.navidromeUserId, username);
        await deps.setPassword(member.navidromeUserId, password);
      }
    } catch {
      restoreSetupToken(deps.db, token);
      return c.html(page("参加設定", `<p class="msg">アカウント設定に失敗しました。<a href="/share/setup?token=${esc(token)}">戻る</a></p>`), 502);
    }
    updateUsername(deps.db, member.id, username);
    const recoveryCode = issueRecoveryCode(deps.db, member.id);
    return c.html(page("参加設定", `
<p class="msg">設定が完了しました。ユーザー名: <strong>${esc(username)}</strong></p>
<h2>復旧コード（一度だけ表示）</h2>
<p><code>${esc(recoveryCode)}</code></p>
<p>安全な場所に保存してください。紛失時は管理者へ連絡してください。</p>
<p><a href="/share/login">ログインページへ</a></p>`));
  });

  app.get("/share/login", (c) =>
    c.html(page("ログイン", `
<form method="post" action="/share/login">
  <label>ユーザー名<input name="username" autocomplete="username" required></label>
  <label>パスワード<input name="password" type="password" autocomplete="current-password" required></label>
  <button type="submit">ログイン</button>
</form>
<p><a href="/share/forgot">パスワードを忘れた方</a></p>
<h2>Face ID / パスキー</h2>
<button type="button" id="passkey-login">Face ID / パスキーでログイン</button>
<p id="passkey-login-msg" class="msg" hidden></p>
`)),
  );

  app.post("/share/login", async (c) => {
    const form = await c.req.parseBody();
    const username = String(form.username ?? "").trim();
    const password = String(form.password ?? "");
    const member = findByUsername(deps.db, username);
    if (!member || member.status !== "active" || !(await deps.verifyPassword(member.username, password))) {
      deps.audit?.(null, "login.fail", username.slice(0, 64));
      return c.html(page("ログイン", `<p class="msg">ユーザー名かパスワードが違います。<a href="/share/login">戻る</a></p>`), 401);
    }
    const token = deps.sessions.issue(member.id);
    c.header("set-cookie", `mc_session=${token}; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=604800`);
    notifyMember(member, `【Nosvel】Webにログインしました。\nユーザー名: ${member.username}\n日時: ${new Date().toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" })}\n心当たりがない場合はパスワードを変更してください。`);
    return c.redirect("/share/mypage", 303);
  });

  app.post("/share/logout", (c) => {
    const member = current(c);
    if (member) revokeMemberSessions(deps.db, member.id);
    c.header("set-cookie", "mc_session=; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=0");
    return c.redirect("/share", 303);
  });
}
