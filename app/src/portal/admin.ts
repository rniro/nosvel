import type { Hono } from "hono";
import { listRecentAdminAlerts } from "../adminAlerts.js";
import { adminExtrasHtml } from "../extras.js";
import { page, esc } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerAdmin(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  app.get("/share/admin", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.isAdminMember?.(member)) return c.html(page("管理画面", '<p class="msg">管理者専用です。</p>'), 403);
    const rows = deps.db.prepare("SELECT id, username, status, bio, created_at FROM members ORDER BY created_at ASC").all() as { id: string; username: string; status: string; bio: string; created_at: string }[];
    const membersHtml = rows.map((r) => {
      const contacts = (deps.db.prepare("SELECT COUNT(*) AS n FROM member_simplex_contacts WHERE member_id = ?").get(r.id) as { n: number }).n;
      const tracks = (deps.db.prepare("SELECT COUNT(*) AS n FROM added_tracks WHERE member_id = ?").get(r.id) as { n: number }).n;
      return `<tr><td>${esc(r.username)}</td><td>${r.status === "active" ? "有効" : "削除済み"}</td><td>${Number(contacts)}</td><td>${Number(tracks)}</td><td>${r.status === "active" ? `<a href="/share/u/${esc(r.id)}">プロフィール</a>` : "-"}</td></tr>`;
    }).join("");
    const alerts = listRecentAdminAlerts(deps.db, 10);
    const alertsHtml = alerts.length ? alerts.map((a) => `<li><details><summary>${esc(a.createdAt)} / ${esc(a.message.slice(0, 90))}</summary><pre>${esc(a.details ?? a.message)}</pre></details></li>`).join("") : '<li class="hint">エラー履歴はありません。</li>';
    return c.html(page("管理画面", `
<p>管理者: <strong>${esc(member.username)}</strong></p>
<h2>メンバー</h2>
<div class="table-wrap"><table border="1" cellpadding="4"><thead><tr><th>ユーザー名</th><th>状態</th><th>SimpleX連携</th><th>追加曲</th><th></th></tr></thead><tbody>${membersHtml}</tbody></table></div>
${adminExtrasHtml(deps.db)}
<h2>最近のエラー</h2>
<ul>${alertsHtml}</ul>
<h2>その他</h2>
<ul><li><a href="/share/status">サービス状態・リソース</a></li><li><a href="/share/credits">謝辞・使用OSS</a></li></ul>`));
  });
}
