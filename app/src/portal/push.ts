import type { Hono } from "hono";
import { page, esc, formatDateTime } from "./html.js";
import { listMemberNotifications, markMemberNotificationsRead } from "../notifications.js";
import { authed, type PortalContext } from "./context.js";

export function registerPush(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  app.get("/share/api/push/public-key", (c) => {
    if (!deps.push) return c.json({ error: "Web通知は設定されていません" }, 503);
    return c.json({ publicKey: deps.push.publicKey });
  });

  app.post("/share/api/push/subscribe", async (c) => {
    const member = current(c);
    if (!member) return c.json({ error: "ログインが必要です" }, 401);
    if (!deps.push) return c.json({ error: "Web通知は設定されていません" }, 503);
    const body = await c.req.json().catch(() => ({})) as { subscription?: unknown };
    try {
      const subscription = deps.push.saveSubscription(member.id, body.subscription);
      deps.audit?.(member.id, "push.subscribe", subscription.endpoint.slice(0, 200));
      return c.json({ ok: true });
    } catch {
      return c.json({ error: "通知の購読を登録できませんでした" }, 400);
    }
  });

  app.get("/share/notifications", authed(current, (c, member) => {
    const items = listMemberNotifications(deps.db, member.id);
    markMemberNotificationsRead(deps.db, member.id);
    const list = items.length
      ? `<ul>${items.map((n) => `<li><strong>${esc(n.title)}</strong> <span class="hint">${esc(formatDateTime(n.createdAt))}</span><br><pre>${esc(n.body)}</pre></li>`).join("")}</ul>`
      : '<p class="hint">通知はありません。</p>';
    return c.html(page("通知", list));
  }));

  app.get("/share/push-required", authed(current, (c, member) => {
    if (deps.push?.hasSubscription(member.id)) return c.redirect("/share/mypage", 303);
    return c.html(page("通知の有効化", `
<p class="msg">このサービスを利用するには、Webブラウザの通知を有効にする必要があります。</p>
<p>下のボタンを押して通知を許可してください。通知はオフにできません。</p>
<button type="button" id="enable-push">Web通知を有効にする</button>
<p id="push-msg" class="msg" hidden></p>
<p class="hint">通知を拒否・解除した場合、アップロード・ダウンロード・ライブラリなどは利用できません。ログアウトは可能です。</p>
<p class="hint">Firefox FocusやプライベートウィンドウではWeb通知を利用できない場合があります。通常のChrome/Firefox/Safari（iPhoneはホーム画面に追加したPWA）で開いてください。</p>
`));
  }));
}