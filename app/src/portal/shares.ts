import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { getLibraryTrack, listLibraryTracks } from "../libraryCatalog.js";
import { page, esc, formatDateTime } from "./html.js";
import { authed, type PortalContext } from "./context.js";

type ShareRow = {
  id: string; member_id: string; description: string; item_ids: string;
  expires_at: string | null; created_at: string; updated_at: string;
  last_visited_at: string | null; visit_count: number; username: string;
};

function parseIds(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

export function registerShares(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  app.get("/music/share/:id", (c) => {
    const id = (c.req.param("id") ?? "").trim();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return c.text("Not found", 404);
    return c.redirect(`/share/s/${encodeURIComponent(id)}`, 302);
  });

  app.get("/share/shares", authed(current, (c, member) => {
    const rows = deps.db.prepare(
      `SELECT s.id, s.member_id, s.description, s.item_ids, s.expires_at, s.created_at, s.updated_at,
              s.last_visited_at, s.visit_count
         FROM subsonic_shares s WHERE s.member_id = ? ORDER BY s.created_at DESC`,
    ).all(member.id) as Omit<ShareRow, "username">[];
    const tracks = listLibraryTracks(deps.db, member.id);
    const created = c.req.query("created") === "1";
    const updated = c.req.query("updated") === "1";
    const notice = created ? '<p class="msg">共有リストを作成しました。</p>' : updated ? '<p class="msg">共有リストを更新しました。</p>' : "";
    const shareHtml = rows.length ? `<ul>${rows.map((row) => {
      const ids = parseIds(row.item_ids);
      const names = ids.map((id) => getLibraryTrack(deps.db, member.id, id)).filter(Boolean).map((t) => `${t!.artist} - ${t!.title}`);
      const expired = Boolean(row.expires_at && Date.parse(row.expires_at) < Date.now());
      return `<li>
<strong><a href="/share/s/${esc(row.id)}">${esc(row.description || "共有リスト")}</a></strong>
<span class="hint">${ids.length}曲 ｜ 閲覧 ${Number(row.visit_count)}回 ｜ 作成 ${esc(formatDateTime(row.created_at))}${row.expires_at ? ` ｜ 期限 ${esc(formatDateTime(row.expires_at))}${expired ? "（期限切れ）" : ""}` : ""}</span>
<p class="hint">${esc(names.join(" / ") || "曲はありません")}</p>
<form method="post" action="/share/shares/${esc(row.id)}/update">
  <label>説明<input name="description" value="${esc(row.description)}" maxlength="200"></label>
  <label>有効期限<select name="expiresIn"><option value="keep">変更しない</option><option value="0">無期限</option><option value="1">1日</option><option value="7">7日</option><option value="30">30日</option></select></label>
  <button type="submit">更新</button>
</form>
<form method="post" action="/share/shares/${esc(row.id)}/delete" class="inline"><button type="submit">削除</button></form>
</li>`;
    }).join("")}</ul>` : '<p class="hint">共有リストはまだありません。</p>';
    const createHtml = tracks.length ? `<form method="post" action="/share/shares/create">
  <label>説明<input name="description" maxlength="200" placeholder="共有リストの説明"></label>
  <label>共有する曲（複数選択）<select name="trackId" multiple size="${Math.min(10, Math.max(2, tracks.length))}" required>${tracks.map((t) => `<option value="${esc(t.id)}">${esc(t.artist)} - ${esc(t.title)}</option>`).join("")}</select></label>
  <label>有効期限<select name="expiresIn"><option value="0">無期限</option><option value="1">1日</option><option value="7">7日</option><option value="30">30日</option></select></label>
  <button type="submit">共有リストを作成</button>
</form>` : '<p class="hint">共有できる曲がありません。</p>';
    return c.html(page("共有リスト", `
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/library">ライブラリ</a> ｜ <a href="/share/lists">プレイリスト</a></p>
${notice}
<h2>新規共有</h2>
<p class="hint">音源は共有せず、曲のメタデータとリンクだけを共有します。</p>
${createHtml}
<h2>作成済みの共有リスト</h2>
${shareHtml}`));
  }));

  const parseExpiry = (value: string, current: string | null): string | null => {
    if (value === "keep") return current;
    const days = Number(value);
    if (!Number.isFinite(days) || days <= 0) return null;
    return new Date(Date.now() + Math.min(3650, Math.floor(days)) * 86_400_000).toISOString();
  };

  const firstString = (value: unknown): string =>
    Array.isArray(value) ? firstString(value[0]) : typeof value === "string" ? value : "";

  app.post("/share/shares/create", authed(current, async (c, member) => {
    const form = await c.req.parseBody({ all: true });
    const rawTracks = form.trackId;
    const values = (Array.isArray(rawTracks) ? rawTracks : rawTracks ? [rawTracks] : [])
      .filter((v): v is string => typeof v === "string");
    const ids = [...new Set(values.filter((id) => Boolean(getLibraryTrack(deps.db, member.id, id))))];
    if (!ids.length) return c.html(page("共有リスト", '<p class="msg">共有する曲を選択してください。</p><p><a href="/share/shares">戻る</a></p>'), 400);
    const description = firstString(form.description).trim().slice(0, 200);
    const expiresAt = parseExpiry(firstString(form.expiresIn) || "0", null);
    const id = randomUUID();
    const now = new Date().toISOString();
    deps.db.prepare(
      "INSERT INTO subsonic_shares (id, member_id, description, item_ids, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run(id, member.id, description, JSON.stringify(ids), expiresAt, now, now);
    deps.audit?.(member.id, "share.create", id);
    return c.redirect("/share/shares?created=1", 303);
  }));

  app.post("/share/shares/:id/update", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const row = deps.db.prepare("SELECT id, expires_at FROM subsonic_shares WHERE id = ? AND member_id = ?").get(id, member.id) as { id: string; expires_at: string | null } | undefined;
    if (!row) return c.html(page("共有リスト", '<p class="msg">共有リストが見つかりませんでした。</p>'), 404);
    const form = await c.req.parseBody();
    const description = String(form.description ?? "").trim().slice(0, 200);
    const expiresAt = parseExpiry(String(form.expiresIn ?? "keep"), row.expires_at);
    deps.db.prepare("UPDATE subsonic_shares SET description = ?, expires_at = ?, updated_at = ? WHERE id = ? AND member_id = ?")
      .run(description, expiresAt, new Date().toISOString(), id, member.id);
    deps.audit?.(member.id, "share.update", id);
    return c.redirect("/share/shares?updated=1", 303);
  }));

  app.post("/share/shares/:id/delete", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    deps.db.prepare("DELETE FROM subsonic_shares WHERE id = ? AND member_id = ?").run(id, member.id);
    deps.audit?.(member.id, "share.delete", id);
    return c.redirect("/share/shares", 303);
  }));

  app.get("/share/s/:id", (c) => {
    const id = c.req.param("id") ?? "";
    const row = deps.db.prepare(
      `SELECT s.id, s.member_id, s.description, s.item_ids, s.expires_at, s.visit_count,
              m.username
         FROM subsonic_shares s JOIN members m ON m.id = s.member_id
        WHERE s.id = ? AND m.status = 'active'`,
    ).get(id) as { id: string; member_id: string; description: string; item_ids: string; expires_at: string | null; visit_count: number; username: string } | undefined;
    if (!row) return c.html(page("共有リスト", '<p class="msg">共有リストが見つかりません。</p>'), 404);
    if (row.expires_at && Date.parse(row.expires_at) < Date.now()) {
      return c.html(page("共有リスト", '<p class="msg">共有リストの有効期限が切れています。</p>'), 404);
    }
    const ids = parseIds(row.item_ids);
    deps.db.prepare(
      "UPDATE subsonic_shares SET visit_count = visit_count + 1, last_visited_at = ? WHERE id = ?",
    ).run(new Date().toISOString(), id);
    const tracks = ids
      .map((trackId) => getLibraryTrack(deps.db, row.member_id, trackId))
      .filter((t): t is NonNullable<typeof t> => Boolean(t));
    const list = tracks.length
      ? `<ol>${tracks.map((t) => `<li><strong>${esc(t.title)}</strong> — ${esc(t.artist)} / ${esc(t.album)}</li>`).join("")}</ol>`
      : '<p class="hint">曲はありません。</p>';
    return c.html(page("共有リスト", `
<p class="hint">共有者: ${esc(row.username)}</p>
${row.description ? `<p>${esc(row.description)}</p>` : ""}
<p class="hint">メタデータ共有のみです。音源は共有されません。</p>
${list}
<p><a href="/share">Nosvelトップへ</a></p>`));
  });
}