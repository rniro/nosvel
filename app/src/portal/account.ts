import type { Hono } from "hono";
import type { Member } from "../members.js";
import {
  deleteMemberAccount,
  findByUsername,
  findActiveById,
  listSimplexContacts,
  revokeMemberSessions,
  updateBio,
  updateUsername,
} from "../members.js";
import {
  acceptFriend,
  areFriends,
  cancelFriendRequest,
  listFriends,
  listIncomingRequests,
  listOutgoingRequests,
  rejectFriend,
  removeFriend,
  requestFriend,
} from "../friends.js";
import { countPasskeys, deletePasskey, listPasskeys } from "../passkeys.js";
import { deletePlaylist, listPlaylists } from "../playlists.js";
import { listAddedTracks } from "../downloadJobs.js";
import { page, esc, formatDateTime } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerAccount(app: Hono, ctx: PortalContext): void {
  const { deps, current, reportPortalError, notifyMember } = ctx;

  const renderMypage = (member: Member, msg = "") => page("マイページ", `
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<p>現在のユーザー名: <strong>${esc(member.username)}</strong> ｜ <a href="/share/add">曲を追加</a> ｜ <a href="/share/lists">プレイリスト</a> ｜ <a href="/share/feedback">フィードバック</a> ｜ <a href="/share/u/${esc(member.id)}">自分のプロフィール</a>${deps.isAdminMember?.(member) ? ' ｜ <a href="/share/admin">管理画面</a>' : ""}</p>
<h2>プロフィール</h2>
<p><img src="/share/avatar/${esc(member.id)}" alt="" width="64" height="64" class="avatar-img"></p>
<form method="post" action="/share/mypage/avatar" enctype="multipart/form-data">
  <label>プロフィール画像（PNG/JPEG/WebP・2MBまで）<input type="file" name="avatar" accept="image/png,image/jpeg,image/webp" required></label>
  <button type="submit">画像を更新</button>
</form>
<form method="post" action="/share/mypage/bio">
  <label>ひとこと<textarea name="bio" rows="2" maxlength="200">${esc(member.bio)}</textarea></label>
  <button type="submit">更新</button>
</form>
<h2>フレンド</h2>
<form method="post" action="/share/friends/request">
  <label>ユーザー名でフレンド申請<input name="username" required></label>
  <button type="submit">申請する</button>
</form>
<h3>受信した申請</h3>
${listIncomingRequests(deps.db, member.id).length ? `<ul>${listIncomingRequests(deps.db, member.id).map((r) => `<li><a href="/share/u/${esc(r.id)}">${esc(r.username)}</a> <form method="post" action="/share/friends/accept" class="inline"><input type="hidden" name="memberId" value="${esc(r.id)}"><button type="submit">承認</button></form> <form method="post" action="/share/friends/reject" class="inline"><input type="hidden" name="memberId" value="${esc(r.id)}"><button type="submit">拒否</button></form></li>`).join("")}</ul>` : '<p class="hint">受信した申請はありません。</p>'}
<h3>送信中の申請</h3>
${listOutgoingRequests(deps.db, member.id).length ? `<ul>${listOutgoingRequests(deps.db, member.id).map((r) => `<li><a href="/share/u/${esc(r.id)}">${esc(r.username)}</a> <form method="post" action="/share/friends/cancel" class="inline"><input type="hidden" name="memberId" value="${esc(r.id)}"><button type="submit">キャンセル</button></form></li>`).join("")}</ul>` : '<p class="hint">送信中の申請はありません。</p>'}
<h3>フレンド一覧</h3>
${listFriends(deps.db, member.id).length ? `<ul>${listFriends(deps.db, member.id).map((f) => `<li><a href="/share/u/${esc(f.id)}">${esc(f.username)}</a> <form method="post" action="/share/friends/remove" class="inline"><input type="hidden" name="memberId" value="${esc(f.id)}"><button type="submit">解除</button></form></li>`).join("")}</ul>` : '<p class="hint">フレンドはいません。</p>'}
<form method="post" action="/share/mypage/username">
  <label>新しいユーザー名<input name="username" value="${esc(member.username)}" required></label>
  <button type="submit">変更</button>
</form>
<form method="post" action="/share/mypage/password">
  <label>現在のパスワード<input name="current" type="password" autocomplete="current-password" required></label>
  <label>新しいパスワード（8文字以上）<input name="next" type="password" autocomplete="new-password" minlength="8" required></label>
  <button type="submit">パスワード変更</button>
</form>
<h2>SimpleX Chat 連携</h2>
<p>連携中: <strong>${listSimplexContacts(deps.db, member.id).length}件</strong></p>
<form method="post" action="/share/mypage/simplex-link"><button type="submit">SimpleXアカウントを追加連携</button></form>
<h2>Face ID / パスキー</h2>
<p>登録済み: <strong>${countPasskeys(deps.db, member.id)}件</strong></p>
${listPasskeys(deps.db, member.id).length ? `<ul>${listPasskeys(deps.db, member.id).map((pk) => `<li>${esc(pk.createdAt.slice(0, 16).replace("T", " "))} <form method="post" action="/share/mypage/passkey/${esc(pk.id)}/delete" class="inline"><button type="submit">削除</button></form></li>`).join("")}</ul>` : ""}
<button type="button" id="passkey-register">Face ID / パスキーを登録</button>
<p id="passkey-register-msg" class="msg" hidden></p>
<h2>アカウント削除</h2>
<form method="post" action="/share/mypage/delete">
  <label>確認のため現在のパスワード<input name="current" type="password" autocomplete="current-password" required></label>
  <label><input type="checkbox" name="confirm" value="yes" required> アカウントと音源・ライブラリを削除することを確認しました</label>
  <button type="submit">アカウントを削除</button>
</form>
<form method="post" action="/share/logout"><button type="submit">ログアウト</button></form>
`);

  app.get("/share/mypage", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    return c.html(renderMypage(member));
  });

  app.post("/share/mypage/bio", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const bio = String(form.bio ?? "").replace(/\r\n?/g, "\n").trim();
    if (bio.length > 200 || bio.split("\n").length > 2) {
      return c.html(renderMypage(member, "ひとことは2行以内・200文字以内で入力してください。"), 400);
    }
    updateBio(deps.db, member.id, bio);
    return c.html(renderMypage({ ...member, bio }, "ひとことを更新しました。"));
  });

  app.get("/share/u/:id", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const target = findActiveById(deps.db, c.req.param("id"));
    if (!target) return c.html(page("プロフィール", '<p class="msg">メンバーが見つかりません。</p>'), 404);
    const visible = target.id === member.id || areFriends(deps.db, member.id, target.id);
    const bioHtml = esc(target.bio).replace(/\n/g, "<br>");
    let listHtml = '<p class="msg">フレンドのみ表示されます。</p>';
    if (visible) {
      const tracks = listAddedTracks(deps.db, target.id);
      const pls = listPlaylists(deps.db, target.id);
      const plHtml = pls.length ? `<h3>プレイリスト</h3><ul>${pls.map((pl) => `<li><a href="/share/lists/${esc(pl.id)}">${esc(pl.name)}</a>（${pl.itemCount}曲）</li>`).join("")}</ul>` : "";
      listHtml = `<p class="hint">この一覧は本人とフレンドだけが閲覧できます。</p>${tracks.length
        ? `<ul class="history">${tracks.map((t) => `<li><strong>${esc(t.artist)} - ${esc(t.title)}</strong> / ${esc(t.album)} <span class="hint">${esc(formatDateTime(t.addedAt))}</span></li>`).join("")}</ul>`
        : '<p class="hint">まだ追加した曲はありません。</p>'}${plHtml}`;
    }
    return c.html(page("プロフィール", `
<h2>${esc(target.username)}</h2>
<p><img src="/share/avatar/${esc(target.id)}" alt="" width="64" height="64" class="avatar-img"></p>
<p class="desc">${bioHtml}</p>
<h3>追加曲一覧</h3>
${listHtml}`));
  });

  app.post("/share/friends/request", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const username = String(form.username ?? "").trim();
    const result = requestFriend(deps.db, member.id, username);
    if (result.ok) return c.html(renderMypage(member, "フレンド申請を送りました。"));
    if (result.reason === "self") return c.html(renderMypage(member, "自分自身には申請できません。"), 400);
    if (result.reason === "not_found") return c.html(renderMypage(member, "ユーザーが見つかりません。"), 404);
    if (result.reason === "already_friends") return c.html(renderMypage(member, "すでにフレンドです。"), 409);
    if (result.reason === "already_requested") return c.html(renderMypage(member, "すでに申請済みです。"), 409);
    return c.html(renderMypage(member, "相手から申請が届いています。"), 409);
  });

  app.post("/share/friends/accept", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const otherId = String(form.memberId ?? "").trim();
    if (!otherId || !acceptFriend(deps.db, member.id, otherId)) return c.html(renderMypage(member, "処理できない申請です。"), 400);
    return c.html(renderMypage(member, "フレンド申請を承認しました。"));
  });

  app.post("/share/friends/reject", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const otherId = String(form.memberId ?? "").trim();
    if (!otherId || !rejectFriend(deps.db, member.id, otherId)) return c.html(renderMypage(member, "処理できない申請です。"), 400);
    return c.html(renderMypage(member, "フレンド申請を拒否しました。"));
  });

  app.post("/share/friends/cancel", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const otherId = String(form.memberId ?? "").trim();
    if (!otherId || !cancelFriendRequest(deps.db, member.id, otherId)) return c.html(renderMypage(member, "処理できない申請です。"), 400);
    return c.html(renderMypage(member, "フレンド申請を取り消しました。"));
  });

  app.post("/share/friends/remove", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const otherId = String(form.memberId ?? "").trim();
    if (!otherId || !removeFriend(deps.db, member.id, otherId)) return c.html(renderMypage(member, "処理できない申請です。"), 400);
    return c.html(renderMypage(member, "フレンドを解除しました。"));
  });

  app.post("/share/mypage/avatar", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.avatar) return c.html(renderMypage(member, "画像設定は現在利用できません"), 503);
    const form = await c.req.parseBody();
    const file = form.avatar;
    if (!(file instanceof File)) return c.html(renderMypage(member, "画像ファイルを選択してください"), 400);
    if (file.size <= 0 || file.size > 2 * 1024 * 1024) return c.html(renderMypage(member, "画像は2MB以下にしてください"), 400);
    const data = new Uint8Array(await file.arrayBuffer());
    const isPng = data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47;
    const isJpg = data.length > 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff;
    const isWebp = data.length > 12 && String.fromCharCode(...data.slice(0,4)) === "RIFF" && String.fromCharCode(...data.slice(8,12)) === "WEBP";
    const mime = isPng ? "image/png" : isJpg ? "image/jpeg" : isWebp ? "image/webp" : "";
    if (!mime) return c.html(renderMypage(member, "PNG/JPEG/WebP画像を選択してください"), 400);
    try { await deps.avatar.set(member.id, mime, data); }
    catch (err) { reportPortalError(c, "プロフィール画像更新", err); return c.html(renderMypage(member, "画像の保存に失敗しました"), 502); }
    return c.redirect("/share/mypage", 303);
  });

  app.get("/share/avatar/:id", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.avatar) return c.text("Not found", 404);
    const target = findActiveById(deps.db, c.req.param("id"));
    if (!target) return c.text("Not found", 404);
    const img = await deps.avatar.get(target.id);
    if (!img) return c.text("Not found", 404);
    return new Response(new Uint8Array(img.data), { headers: { "content-type": img.mime, "cache-control": "private, max-age=60" } });
  });

  app.post("/share/mypage/passkey/:id/delete", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    deletePasskey(deps.db, member.id, c.req.param("id"));
    return c.redirect("/share/mypage", 303);
  });

  app.post("/share/mypage/simplex-link", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.issueSimplexLink) return c.html(page("SimpleX連携", '<p class="msg">SimpleX連携は現在利用できません。</p>'), 503);
    try {
      const link = await deps.issueSimplexLink(member.id);
      return c.html(page("SimpleXアカウント追加連携", `<p>このリンクを別のSimpleXアカウントで開くと、現在のNosvelアカウントに連携されます（10分有効・1回限り）。</p><p><a href="${esc(link)}">${esc(link)}</a></p><p><a href="/share/mypage">マイページへ戻る</a></p>`));
    } catch (err) {
      reportPortalError(c, "SimpleX連携リンク発行", err);
      return c.html(page("SimpleX連携", '<p class="msg">連携リンクの発行に失敗しました。</p>'), 502);
    }
  });

  app.post("/share/mypage/delete", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (String(form.confirm ?? "") !== "yes") return c.html(renderMypage(member, "削除を確認してください"), 400);
    if (!(await deps.verifyPassword(member.username, String(form.current ?? "")))) return c.html(renderMypage(member, "現在のパスワードが違います"), 401);
    try {
      if (deps.deleteAccount) await deps.deleteAccount(member);
      else deleteMemberAccount(deps.db, member.id);
    } catch (err) {
      reportPortalError(c, "アカウント削除", err);
      return c.html(renderMypage(member, "アカウント削除に失敗しました"), 502);
    }
    deps.audit?.(member.id, "account.delete", member.username);
    c.header("set-cookie", "mc_session=; HttpOnly; Secure; SameSite=Lax; Path=/share; Max-Age=0");
    return c.html(page("アカウント削除", '<p class="msg">アカウントを削除しました。</p><p><a href="/share">トップへ</a></p>'));
  });

  app.post("/share/mypage/username", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const username = String(form.username ?? "").trim();
    if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
      return c.html(renderMypage(member, "ユーザー名は3〜32文字の英数字・_.- にしてください。"), 400);
    }
    const existing = findByUsername(deps.db, username);
    if (existing && existing.id !== member.id) {
      return c.html(renderMypage(member, "そのユーザー名は使用中です。"), 409);
    }
    try {
      if (username !== member.username) await deps.updateUsername(member.navidromeUserId, username);
    } catch {
      return c.html(renderMypage(member, "Navidrome 側の名前変更に失敗しました。"), 502);
    }
    updateUsername(deps.db, member.id, username);
    deps.audit?.(member.id, "account.username", member.username + " -> " + username);
    notifyMember(member, `【Nosvel】ユーザー名を変更しました: ${member.username} → ${username}`);
    return c.redirect("/share/mypage", 303);
  });

  app.post("/share/mypage/password", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const currentPw = String(form.current ?? "");
    const next = String(form.next ?? "");
    if (next.length < 8) return c.html(renderMypage(member, "新しいパスワードは8文字以上にしてください。"), 400);
    if (!(await deps.verifyPassword(member.username, currentPw))) {
      return c.html(renderMypage(member, "現在のパスワードが違います。"), 401);
    }
    await deps.setPassword(member.navidromeUserId, next);
    revokeMemberSessions(deps.db, member.id);
    deps.audit?.(member.id, "account.password");
    notifyMember(member, "【Nosvel】パスワードを変更しました。心当たりがない場合は至急確認してください。");
    return c.html(renderMypage(member, "パスワードを変更しました。再ログインしてください。"));
  });
}
