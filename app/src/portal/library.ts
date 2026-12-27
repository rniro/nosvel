import type { Hono } from "hono";
import { page, esc } from "./html.js";
import { authed, type PortalContext, type PortalDeps } from "./context.js";
import { findActiveById } from "../members.js";
import { updateLibraryTrackGenre } from "../libraryCatalog.js";

export function registerLibrary(app: Hono, ctx: PortalContext): void {
  const { deps, current, reportPortalError, notifyMember } = ctx;

  app.post("/share/upload", authed(current, async (c, member) => {
    if (!deps.uploadStream) return c.text("アップロードは現在利用できません", 503);
    const rawName = c.req.header("x-file-name");
    if (!rawName) return c.text("Bad Request", 400);
    let name: string;
    try { name = decodeURIComponent(rawName); } catch { return c.text("Bad Request", 400); }
    const ext = (name.match(/\.[^.]+$/) ?? [""])[0].toLowerCase();
    if (![".mp3", ".m4a", ".flac", ".ogg", ".opus", ".wav", ".aac"].includes(ext)) return c.text("対応していないファイル形式です", 400);
    const declared = Number(c.req.header("content-length") ?? 0);
    if (!Number.isFinite(declared) || declared <= 0 || declared > 100 * 1024 * 1024) return c.text("ファイルサイズは1B以上100MB以下にしてください", 413);
    if (!c.req.raw.body) return c.text("Bad Request", 400);
    try {
      await deps.uploadStream(member.id, name, c.req.raw.body, declared);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      if (/quota/i.test(msg)) return c.text("残り容量が不足しています", 409);
      if (/invalid media/i.test(msg)) return c.text("対応していないファイル形式です", 400);
      deps.audit?.(member.id, "upload.fail", name);
      reportPortalError(c, "音源アップロード", err);
      return c.text("アップロードに失敗しました", 502);
    }
    notifyMember(member, "【Nosvel】音源ファイルをアップロードしました: " + name);
    return c.redirect("/share/add?uploaded=1", 303);
  }));

  app.get("/share/library/cover/:id", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    if (!deps.coverArt || !deps.library?.song) return c.text("Not found", 404);
    const song = await deps.library.song(member.id, id).catch(() => null);
    if (!song) return c.text("Not found", 404);
    const art = await deps.coverArt(member.id, id).catch(() => null);
    if (!art) return c.text("Not found", 404);
    return new Response(new Uint8Array(art.data), {
      headers: { "content-type": art.mime, "cache-control": "private, max-age=86400" },
    });
  }));

  app.get("/share/library/song/:id", authed(current, async (c, member) => {
    if (!deps.library?.song) return c.html(page("曲の詳細", '<p class="msg">曲の詳細は利用できません。</p>'), 503);
    let song: Awaited<ReturnType<NonNullable<NonNullable<PortalDeps["library"]>["song"]>>> = null;
    try { song = await deps.library.song(member.id, c.req.param("id")!); }
    catch (err) { reportPortalError(c, "曲詳細", err); return c.html(page("曲の詳細", '<p class="msg">曲の取得に失敗しました。</p>'), 502); }
    if (!song) return c.html(page("曲の詳細", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    const streamSrc = "/share/library/stream/" + esc(song.id) + (deps.issueStreamToken ? "?token=" + encodeURIComponent(deps.issueStreamToken(member.id, song.id)) : "");
    return c.html(page("曲の詳細", `
<p><a href="/share/library">ライブラリへ戻る</a></p>
<h2>${esc(song.title)}</h2>
<p>${esc(song.artist)} / ${esc(song.album)}</p>
<audio controls preload="metadata" src="${streamSrc}"></audio>
<h2>ジャンル</h2>
<form method="post" action="/share/library/song/${esc(song.id)}/genre">
  <label>ジャンル<input name="genre" value="${esc(song.genre ?? "")}" maxlength="50" required></label>
  <button type="submit">保存</button>
</form>
<h2>歌詞</h2>
${song.hasLyrics ? `<pre>${esc(song.lyrics)}</pre>` : '<p class="hint">歌詞ファイルはありません。</p>'}`));
  }));

  app.post("/share/library/song/:id/genre", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const form = await c.req.parseBody();
    const raw = String(form.genre ?? "").trim();
    if (raw.length < 1 || raw.length > 50) {
      return c.html(page("曲の詳細", '<p class="msg">ジャンルは1〜50文字で入力してください。</p>'), 400);
    }
    if (!updateLibraryTrackGenre(deps.db, member.id, id, raw)) {
      return c.html(page("曲の詳細", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    }
    deps.audit?.(member.id, "library.genre", `${id}:${raw.slice(0, 50)}`);
    return c.redirect(`/share/library/song/${encodeURIComponent(id)}`, 303);
  }));

  app.get("/share/library/stream/:id", async (c) => {
    const token = c.req.query("token") ?? "";
    let member = current(c);
    if (token && deps.verifyStreamToken) {
      const verified = deps.verifyStreamToken(token);
      if (!verified || verified.songId !== c.req.param("id")) return c.text("Forbidden", 403);
      member = findActiveById(deps.db, verified.memberId);
    }
    if (!member) return c.redirect("/share/login", 303);
    if (!deps.library?.stream) return c.text("Not found", 404);
    let upstream: Response | null = null;
    try { upstream = await deps.library.stream(member.id, c.req.param("id"), c.req.header("range")); } catch (err) { reportPortalError(c, "音源ストリーム", err); return c.text("Error", 502); }
    if (!upstream) return c.text("Not found", 404);
    if (!upstream.ok && upstream.status !== 206) return c.text("Stream error", upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502);
    const headers = new Headers();
    for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "cache-control"]) {
      const v = upstream.headers.get(h);
      if (v) headers.set(h, v);
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  });

  app.get("/share/library", authed(current, async (c, member) => {
    const q = (c.req.query("q") ?? "").trim();
    const pageRaw = Number(c.req.query("page") ?? "1");
    const pageNumber = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
    const PAGE_SIZE = 50;
    const deletedNotice = c.req.query("deleted") === "1" ? '<p class="msg">曲を削除しました。</p>' : "";
    let albums: { id: string; name: string; artist: string; songCount?: number }[] = [];
    let songs: { id: string; title: string; artist: string; album: string }[] = [];
    if (deps.library) {
      try {
        const res = await Promise.all([deps.library.albums(member.id), deps.library.songs(member.id)]);
        albums = res[0]; songs = res[1];
      } catch (err) {
        reportPortalError(c, "ライブラリ取得", err);
        return c.html(page("ライブラリ", '<p class="msg">ライブラリの取得に失敗しました。</p>'), 502);
      }
    }
    const needle = q.toLowerCase();
    const hit = (v: string) => !needle || v.toLowerCase().includes(needle);
    const fa = albums.filter((a) => hit(a.name) || hit(a.artist));
    const fs = songs.filter((s) => hit(s.title) || hit(s.artist) || hit(s.album));
    const songTotalPages = Math.max(1, Math.ceil(fs.length / PAGE_SIZE));
    const albumTotalPages = Math.max(1, Math.ceil(fa.length / PAGE_SIZE));
    const totalPages = Math.max(songTotalPages, albumTotalPages);
    const pageNumberSafe = Math.min(pageNumber, totalPages);
    const songPage = fs.slice((pageNumberSafe - 1) * PAGE_SIZE, pageNumberSafe * PAGE_SIZE);
    const albumPage = fa.slice((pageNumberSafe - 1) * PAGE_SIZE, pageNumberSafe * PAGE_SIZE);
    const pageHref = (p: number) => `/share/library?q=${encodeURIComponent(q)}&page=${p}`;
    const songPager = totalPages > 1 ? `<p class="bulk-actions">${pageNumberSafe > 1 ? `<a href="${esc(pageHref(pageNumberSafe - 1))}">前のページ</a>` : ""}<span class="hint">${pageNumberSafe} / ${totalPages}</span>${pageNumberSafe < totalPages ? `<a href="${esc(pageHref(pageNumberSafe + 1))}">次のページ</a>` : ""}</p>` : "";
    const artistMap = new Map<string, number>();
    for (const a of albums) if (hit(a.artist)) artistMap.set(a.artist, (artistMap.get(a.artist) ?? 0) + 1);
    const artists = [...artistMap.entries()].map(([name, n]) => `<li>${esc(name)}（${n}アルバム）</li>`).join("");
    const albumHtml = fa.length ? `<ul>${albumPage.map((a) => `<li>${esc(a.artist)} — ${esc(a.name)}${a.songCount ? `（${a.songCount}曲）` : ""}</li>`).join("")}</ul>` : '<p class="hint">該当するアルバムはありません。</p>';
    const songHtml = fs.length ? `<p class="hint">${fs.length} 曲</p><ul>${songPage.map((s) => `<li><img src="/share/library/cover/${esc(s.id)}" alt="" width="40" height="40" loading="lazy"> ${esc(s.artist)} — <a href="/share/library/song/${esc(s.id)}">${esc(s.title)}</a> / ${esc(s.album)} <form method="post" action="/share/library/delete" class="inline"><input type="hidden" name="songId" value="${esc(s.id)}"><button type="submit">削除</button></form></li>`).join("")}</ul>${songPager}` : '<p class="hint">該当する曲はありません。</p>';
    const normTrack = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    const dupMap = new Map<string, typeof songs>();
    for (const s of songs) {
      const key = normTrack(s.title) + "\u0000" + normTrack(s.artist);
      if (!key.startsWith("\u0000") && normTrack(s.title)) dupMap.set(key, [...(dupMap.get(key) ?? []), s]);
    }
    const dupGroups = [...dupMap.values()].filter((g) => g.length > 1);
    const dupHtml = dupGroups.length
      ? `<h2>重複候補</h2><p class="hint">曲名とアーティストが同じ曲が複数あります。不要な曲だけ削除してください。</p><form method="post" action="/share/library/dedupe" class="inline"><button type="submit">重複候補を整理（各組1曲残す）</button></form>${dupGroups.map((g) => `<section><h3>${esc(g[0].title)} — ${esc(g[0].artist)}</h3><ul>${g.map((s) => `<li>${esc(s.album)} <form method="post" action="/share/library/delete" class="inline"><input type="hidden" name="songId" value="${esc(s.id)}"><button type="submit">削除</button></form></li>`).join("")}</ul></section>`).join("")}`
      : "";
    return c.html(page("ライブラリ検索", `
${deletedNotice}
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/add">曲を追加</a></p>
<form method="get" action="/share/library">
  <label>曲・アーティスト・アルバムを検索<input name="q" value="${esc(q)}"></label>
  <button type="submit">検索</button>
</form>
<h2>アーティスト</h2>
${artists ? `<ul>${artists}</ul>` : '<p class="hint">該当するアーティストはいません。</p>'}
<h2>アルバム</h2>
${albumHtml}
<h2>曲</h2>
${songHtml}
${dupHtml}`));
  }));

  app.post("/share/library/dedupe", authed(current, async (c, member) => {
    if (!deps.library?.deleteSong) return c.html(page("ライブラリ検索", '<p class="msg">曲を削除できませんでした。</p>'), 503);
    let songs: { id: string; title: string; artist: string; album: string }[] = [];
    try { songs = await deps.library.songs(member.id); }
    catch (err) { reportPortalError(c, "重複整理", err); return c.html(page("ライブラリ検索", '<p class="msg">ライブラリの取得に失敗しました。</p>'), 502); }
    const norm = (v: string) => v.normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, "");
    const groups = new Map<string, typeof songs>();
    for (const s of songs) {
      const key = norm(s.title) + "\u0000" + norm(s.artist);
      if (!key.startsWith("\u0000") && norm(s.title)) groups.set(key, [...(groups.get(key) ?? []), s]);
    }
    let deleted = 0;
    for (const group of groups.values()) {
      for (const s of group.slice(1)) {
        try { if (await deps.library.deleteSong(member.id, s.id)) deleted++; } catch (err) { reportPortalError(c, "重複曲削除", err); }
      }
    }
    deps.audit?.(member.id, "library.dedupe", String(deleted));
    return c.html(page("ライブラリ検索", `<p class="msg">重複候補を整理しました。</p><p><a href="/share/library">ライブラリへ戻る</a></p>`));
  }));

  app.post("/share/library/delete", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    const songId = String(form.songId ?? "").trim();
    if (!songId || !deps.library?.deleteSong) return c.html(page("ライブラリ検索", '<p class="msg">曲を削除できませんでした。</p>'), 400);
    try {
      const ok = await deps.library.deleteSong(member.id, songId);
      if (!ok) return c.html(page("ライブラリ検索", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    } catch (err) {
      reportPortalError(c, "曲削除", err);
      return c.html(page("ライブラリ検索", '<p class="msg">曲の削除に失敗しました。</p>'), 502);
    }
    deps.audit?.(member.id, "library.delete", songId);
    return c.redirect("/share/library?deleted=1", 303);
  }));
}
