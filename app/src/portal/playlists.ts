import type { Hono } from "hono";
import { findActiveById } from "../members.js";
import { addPlaylistItem, canViewPlaylist, createPlaylist, deletePlaylist, deletePlaylistCover, getPlaylist, getPlaylistCover, listPlaylistItems, listPlaylists, movePlaylistItem, playlistHasCover, removePlaylistItem, renamePlaylist, setPlaylistCover } from "../playlists.js";
import { getLibraryTrack, listLibraryTracks } from "../libraryCatalog.js";
import { listAddedTracks } from "../downloadJobs.js";
import { page, esc } from "./html.js";
import { authed, type PortalContext } from "./context.js";

export function registerPlaylists(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  app.get("/share/lists", authed(current, (c, member) => {
    const lists = listPlaylists(deps.db, member.id);
    const html = lists.length ? `<ul>${lists.map((pl) => `<li>${playlistHasCover(deps.db, pl.id) ? `<img src="/share/lists/${esc(pl.id)}/cover" alt="" width="40" height="40" loading="lazy"> ` : ""}<a href="/share/lists/${esc(pl.id)}">${esc(pl.name)}</a>（${pl.itemCount}曲）</li>`).join("")}</ul>` : '<p class="hint">プレイリストはまだありません。</p>';
    return c.html(page("マイプレイリスト", `
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/library">ライブラリ</a></p>
<form method="post" action="/share/lists/create">
  <label>新しいプレイリスト名<input name="name" maxlength="60" required></label>
  <button type="submit">作成</button>
</form>
<h2>プレイリスト一覧</h2>
${html}`));
  }));

  app.post("/share/lists/create", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    const res = createPlaylist(deps.db, member.id, String(form.name ?? ""));
    if (!res.ok) return c.html(page("マイプレイリスト", `<p class="msg">${esc(res.reason)}</p><p><a href="/share/lists">戻る</a></p>`), 400);
    return c.redirect(`/share/lists/${res.id}`, 303);
  }));

  app.post("/share/lists/add-track", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    const playlistId = String(form.playlistId ?? "").trim();
    const trackId = String(form.trackId ?? "").trim();
    const backToSong = String(form.returnTo ?? "") === "song" && trackId;
    if (!playlistId || !trackId || !addPlaylistItem(deps.db, member.id, playlistId, trackId)) {
      return c.html(page("プレイリスト", '<p class="msg">プレイリストに追加できませんでした。</p>'), 400);
    }
    return c.redirect(backToSong ? `/share/library/song/${encodeURIComponent(trackId)}` : "/share/library", 303);
  }));

  app.get("/share/lists/:id", authed(current, (c, member) => {
    const pl = getPlaylist(deps.db, c.req.param("id")!);
    if (!pl) return c.html(page("プレイリスト", '<p class="msg">プレイリストが見つかりません。</p>'), 404);
    if (!canViewPlaylist(deps.db, member.id, pl)) return c.html(page("プレイリスト", '<p class="msg">このプレイリストは本人とフレンドだけに公開されています。</p>'), 403);
    const owner = findActiveById(deps.db, pl.memberId);
    const items = listPlaylistItems(deps.db, pl.id);
    const own = pl.memberId === member.id;
    const hasCover = playlistHasCover(deps.db, pl.id);
    const coverHtml = hasCover ? `<p><img src="/share/lists/${esc(pl.id)}/cover" alt="プレイリストカバー" width="120" height="120"></p>` : "";
    const coverForm = own ? `<h2>カバー画像</h2>
<form method="post" action="/share/lists/${esc(pl.id)}/cover" enctype="multipart/form-data">
  <label>PNG/JPEG/WebP（2MBまで）<input type="file" name="cover" accept="image/png,image/jpeg,image/webp" required></label>
  <button type="submit">カバーを設定</button>
</form>${hasCover ? `<form method="post" action="/share/lists/${esc(pl.id)}/cover/delete" class="inline"><button type="submit">カバーを削除</button></form>` : ""}` : "";
    const itemsHtml = items.length ? `<ul class="playlist-items">${items.map((it, index) => {
      const libraryTrack = own ? getLibraryTrack(deps.db, member.id, it.trackId) : null;
      const title = libraryTrack ? `<a href="/share/library/song/${esc(it.trackId)}">${esc(it.title)}</a>` : esc(it.title);
      const token = libraryTrack && deps.issueStreamToken ? "?token=" + encodeURIComponent(deps.issueStreamToken(member.id, it.trackId)) : "";
      const audio = libraryTrack ? ` <audio controls preload="none" data-track-id="${esc(it.trackId)}" src="/share/library/stream/${esc(it.trackId)}${token}"></audio>` : "";
      const move = own ? `${index > 0 ? `<form method="post" action="/share/lists/${esc(pl.id)}/move" class="inline"><input type="hidden" name="itemId" value="${esc(it.id)}"><input type="hidden" name="direction" value="up"><button type="submit">上へ</button></form>` : ""}${index < items.length - 1 ? `<form method="post" action="/share/lists/${esc(pl.id)}/move" class="inline"><input type="hidden" name="itemId" value="${esc(it.id)}"><input type="hidden" name="direction" value="down"><button type="submit">下へ</button></form>` : ""}` : "";
      const remove = own ? ` <form method="post" action="/share/lists/${esc(pl.id)}/remove" class="inline"><input type="hidden" name="itemId" value="${esc(it.id)}"><button type="submit">外す</button></form>` : "";
      return `<li><strong>${esc(it.artist)} - ${title}</strong> / ${esc(it.album)}${audio}${move}${remove}</li>`;
    }).join("")}</ul>` : '<p class="hint">曲はまだありません。</p>';
    const libraryTracks = own ? listLibraryTracks(deps.db, member.id) : [];
    const seen = new Set(libraryTracks.map((t) => t.id));
    const legacy = own ? listAddedTracks(deps.db, member.id, 500).filter((t) => !seen.has(t.id)) : [];
    const choices = [...libraryTracks, ...legacy];
    const addHtml = own ? `<h2>曲を追加</h2>${choices.length ? `<form method="post" action="/share/lists/${esc(pl.id)}/add"><label>追加する曲を選択<select name="trackId" required>${choices.map((t) => `<option value="${esc(t.id)}">${esc(t.artist)} - ${esc(t.title)}</option>`).join("")}</select></label><button type="submit">追加</button></form>` : '<p class="hint">追加できる曲がありません。</p>'}` : "";
    const ownerHtml = own ? `<h2>編集</h2><form method="post" action="/share/lists/${esc(pl.id)}/rename"><label>名前<input name="name" value="${esc(pl.name)}" maxlength="60" required></label><button type="submit">名前変更</button></form><form method="post" action="/share/lists/${esc(pl.id)}/delete"><button type="submit">プレイリストを削除</button></form>` : "";
    return c.html(page(pl.name, `
<p><a href="/share/lists">マイプレイリスト</a>${own ? " ｜ <a href=\"/share/library\">ライブラリ</a>" : ` ｜ <a href="/share/u/${esc(pl.memberId)}">${esc(owner?.username ?? "プロフィール")}</a>`}</p>
<p>作成者: <strong>${esc(owner?.username ?? "不明")}</strong></p>
${coverHtml}
${coverForm}
<h2>曲（${items.length}曲）</h2>
${itemsHtml}
${addHtml}
${ownerHtml}`));
  }));

  app.post("/share/lists/:id/move", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    const itemId = String(form.itemId ?? "").trim();
    const direction = String(form.direction ?? "") === "up" ? "up" : "down";
    if (!itemId || !movePlaylistItem(deps.db, member.id, c.req.param("id")!, itemId, direction)) {
      return c.html(page("プレイリスト", '<p class="msg">曲を移動できませんでした。</p>'), 400);
    }
    return c.redirect(`/share/lists/${c.req.param("id")!}`, 303);
  }));

  app.get("/share/lists/:id/cover", authed(current, async (c, member) => {
    const pl = getPlaylist(deps.db, c.req.param("id")!);
    if (!pl || !canViewPlaylist(deps.db, member.id, pl)) return c.text("Not found", 404);
    const cover = getPlaylistCover(deps.db, pl.memberId, pl.id);
    if (!cover) return c.text("Not found", 404);
    return new Response(new Uint8Array(cover.data), { headers: { "content-type": cover.mime, "cache-control": "private, max-age=300" } });
  }));

  app.post("/share/lists/:id/cover", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const pl = getPlaylist(deps.db, id);
    if (!pl || pl.memberId !== member.id) return c.html(page("プレイリスト", '<p class="msg">プレイリストが見つかりませんでした。</p>'), 404);
    const form = await c.req.parseBody();
    const file = form.cover;
    if (!(file instanceof File)) return c.html(page("プレイリスト", '<p class="msg">画像ファイルを選択してください。</p>'), 400);
    if (file.size <= 0 || file.size > 2 * 1024 * 1024) return c.html(page("プレイリスト", '<p class="msg">画像は2MB以下にしてください。</p>'), 400);
    const data = new Uint8Array(await file.arrayBuffer());
    const isPng = data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
    const isJpg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    const isWebp = data.length > 12 && String.fromCharCode(...data.slice(0, 4)) === "RIFF" && String.fromCharCode(...data.slice(8, 12)) === "WEBP";
    const mime = isPng ? "image/png" : isJpg ? "image/jpeg" : isWebp ? "image/webp" : "";
    if (!mime) return c.html(page("プレイリスト", '<p class="msg">PNG/JPEG/WebP画像を選択してください。</p>'), 400);
    if (!setPlaylistCover(deps.db, member.id, id, mime, data)) return c.html(page("プレイリスト", '<p class="msg">カバーを保存できませんでした。</p>'), 400);
    deps.audit?.(member.id, "playlist.cover", id);
    return c.redirect(`/share/lists/${id}`, 303);
  }));

  app.post("/share/lists/:id/cover/delete", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    deletePlaylistCover(deps.db, member.id, id);
    deps.audit?.(member.id, "playlist.cover_delete", id);
    return c.redirect(`/share/lists/${id}`, 303);
  }));

  app.post("/share/lists/:id/rename", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    if (!renamePlaylist(deps.db, member.id, c.req.param("id")!, String(form.name ?? ""))) return c.html(page("プレイリスト", '<p class="msg">名前を変更できませんでした。</p>'), 400);
    return c.redirect(`/share/lists/${c.req.param("id")!}`, 303);
  }));

  app.post("/share/lists/:id/delete", authed(current, (c, member) => {
    deletePlaylist(deps.db, member.id, c.req.param("id")!);
    return c.redirect("/share/lists", 303);
  }));

  app.post("/share/lists/:id/add", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    addPlaylistItem(deps.db, member.id, c.req.param("id")!, String(form.trackId ?? ""));
    return c.redirect(`/share/lists/${c.req.param("id")!}`, 303);
  }));

  app.post("/share/lists/:id/remove", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    removePlaylistItem(deps.db, member.id, c.req.param("id")!, String(form.itemId ?? ""));
    return c.redirect(`/share/lists/${c.req.param("id")!}`, 303);
  }));
}
