import type { Hono } from "hono";
import { findActiveById } from "../members.js";
import { addPlaylistItem, canViewPlaylist, createPlaylist, deletePlaylist, getPlaylist, listPlaylistItems, listPlaylists, removePlaylistItem, renamePlaylist } from "../playlists.js";
import { listAddedTracks } from "../downloadJobs.js";
import { page, esc } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerPlaylists(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  app.get("/share/lists", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const lists = listPlaylists(deps.db, member.id);
    const html = lists.length ? `<ul>${lists.map((pl) => `<li><a href="/share/lists/${esc(pl.id)}">${esc(pl.name)}</a>（${pl.itemCount}曲）</li>`).join("")}</ul>` : '<p class="hint">プレイリストはまだありません。</p>';
    return c.html(page("マイプレイリスト", `
<p>ログイン中: <strong>${esc(member.username)}</strong></p>
<form method="post" action="/share/lists/create">
  <label>新しいプレイリスト名<input name="name" maxlength="60" required></label>
  <button type="submit">作成</button>
</form>
<h2>プレイリスト一覧</h2>
${html}`));
  });

  app.post("/share/lists/create", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const res = createPlaylist(deps.db, member.id, String(form.name ?? ""));
    if (!res.ok) return c.html(page("マイプレイリスト", `<p class="msg">${esc(res.reason)}</p><p><a href="/share/lists">戻る</a></p>`), 400);
    return c.redirect(`/share/lists/${res.id}`, 303);
  });

  app.get("/share/lists/:id", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const pl = getPlaylist(deps.db, c.req.param("id"));
    if (!pl) return c.html(page("プレイリスト", '<p class="msg">プレイリストが見つかりません。</p>'), 404);
    if (!canViewPlaylist(deps.db, member.id, pl)) return c.html(page("プレイリスト", '<p class="msg">このプレイリストは本人とフレンドだけに公開されています。</p>'), 403);
    const owner = findActiveById(deps.db, pl.memberId);
    const items = listPlaylistItems(deps.db, pl.id);
    const own = pl.memberId === member.id;
    const itemsHtml = items.length ? `<ul>${items.map((it) => `<li><strong>${esc(it.artist)} - ${esc(it.title)}</strong> / ${esc(it.album)}${own ? ` <form method="post" action="/share/lists/${esc(pl.id)}/remove" class="inline"><input type="hidden" name="itemId" value="${esc(it.id)}"><button type="submit">外す</button></form>` : ""}</li>`).join("")}</ul>` : '<p class="hint">曲はまだありません。</p>';
    const tracks = own ? listAddedTracks(deps.db, member.id) : [];
    const addHtml = own ? `<h2>曲を追加</h2>${tracks.length ? `<form method="post" action="/share/lists/${esc(pl.id)}/add"><label>追加する曲を選択<select name="trackId" required>${tracks.map((t) => `<option value="${esc(t.id)}">${esc(t.artist)} - ${esc(t.title)}</option>`).join("")}</select></label><button type="submit">追加</button></form>` : '<p class="hint">追加できる曲がありません。</p>'}` : "";
    const ownerHtml = own ? `<h2>編集</h2><form method="post" action="/share/lists/${esc(pl.id)}/rename"><label>名前<input name="name" value="${esc(pl.name)}" maxlength="60" required></label><button type="submit">名前変更</button></form><form method="post" action="/share/lists/${esc(pl.id)}/delete"><button type="submit">プレイリストを削除</button></form>` : "";
    return c.html(page(pl.name, `
<p><a href="/share/lists">マイプレイリスト</a>${own ? "" : ` ｜ <a href="/share/u/${esc(pl.memberId)}">${esc(owner?.username ?? "プロフィール")}</a>`}</p>
<p>作成者: <strong>${esc(owner?.username ?? "不明")}</strong></p>
<h2>曲（${items.length}曲）</h2>
${itemsHtml}
${addHtml}
${ownerHtml}`));
  });

  app.post("/share/lists/:id/rename", async (c) => {
    const member = current(c); if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!renamePlaylist(deps.db, member.id, c.req.param("id"), String(form.name ?? ""))) return c.html(page("プレイリスト", '<p class="msg">名前を変更できませんでした。</p>'), 400);
    return c.redirect(`/share/lists/${c.req.param("id")}`, 303);
  });

  app.post("/share/lists/:id/delete", (c) => {
    const member = current(c); if (!member) return c.redirect("/share/login", 303);
    deletePlaylist(deps.db, member.id, c.req.param("id"));
    return c.redirect("/share/lists", 303);
  });

  app.post("/share/lists/:id/add", async (c) => {
    const member = current(c); if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    addPlaylistItem(deps.db, member.id, c.req.param("id"), String(form.trackId ?? ""));
    return c.redirect(`/share/lists/${c.req.param("id")}`, 303);
  });

  app.post("/share/lists/:id/remove", async (c) => {
    const member = current(c); if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    removePlaylistItem(deps.db, member.id, c.req.param("id"), String(form.itemId ?? ""));
    return c.redirect(`/share/lists/${c.req.param("id")}`, 303);
  });
}
