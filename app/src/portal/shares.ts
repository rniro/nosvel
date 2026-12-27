import type { Hono } from "hono";
import { getLibraryTrack } from "../libraryCatalog.js";
import { page, esc } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerShares(app: Hono, ctx: PortalContext): void {
  const { deps } = ctx;
  app.get("/music/share/:id", (c) => {
    const id = (c.req.param("id") ?? "").trim();
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(id)) return c.text("Not found", 404);
    return c.redirect(`/share/s/${encodeURIComponent(id)}`, 302);
  });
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
    let ids: string[] = [];
    try {
      const parsed = JSON.parse(row.item_ids);
      if (Array.isArray(parsed)) ids = parsed.filter((v): v is string => typeof v === "string");
    } catch {}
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