import type { Hono } from "hono";
import { page, esc } from "./html.js";
import { authed, type PortalContext, type PortalDeps } from "./context.js";
import { findActiveById } from "../members.js";
import { listPlaylists } from "../playlists.js";
import {
  getLibraryTrack,
  listLibraryTracks,
  updateLibraryTrackGenre,
  updateLibraryTrackMetadata,
} from "../libraryCatalog.js";
import {
  QUALITY_ISSUE_LABELS,
  analyzeLibraryQuality,
  fixTrackMetadata,
} from "../libraryQuality.js";
import {
  matchesSearch,
  normalizeLibrarySort,
  searchTokens,
  sortLibraryAlbums,
  sortLibrarySongs,
} from "../librarySearch.js";
import { loadState } from "./subsonic.js";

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
    const catalogTrack = getLibraryTrack(deps.db, member.id, song.id);
    const streamSrc = "/share/library/stream/" + esc(song.id) + (deps.issueStreamToken ? "?token=" + encodeURIComponent(deps.issueStreamToken(member.id, song.id)) : "");
    const state = loadState(deps.db, member.id);
    const starred = state.stars.has(song.id);
    const rating = state.ratings.get(song.id) ?? 0;
    const playCount = state.plays.get(song.id)?.count ?? 0;
    const interactionHtml = `<h2>お気に入り・評価</h2>
<p>${starred ? "★ お気に入り" : "☆ お気に入り未登録"} ｜ 評価: ${rating > 0 ? `${rating} / 5` : "未評価"} ｜ 再生回数: ${playCount}</p>
<form method="post" action="/share/library/song/${esc(song.id)}/star" class="inline"><input type="hidden" name="action" value="${starred ? "unstar" : "star"}"><button type="submit">${starred ? "お気に入りから外す" : "お気に入りに追加"}</button></form>
<form method="post" action="/share/library/song/${esc(song.id)}/rating" class="inline"><label>評価<select name="rating"><option value="0"${rating === 0 ? " selected" : ""}>未評価</option>${[1,2,3,4,5].map((n) => `<option value="${n}"${rating === n ? " selected" : ""}>${n}</option>`).join("")}</select></label><button type="submit">保存</button></form>`;
    const playlists = listPlaylists(deps.db, member.id);
    const playlistForm = playlists.length
      ? `<h2>プレイリスト</h2><form method="post" action="/share/lists/add-track"><input type="hidden" name="trackId" value="${esc(song.id)}"><input type="hidden" name="returnTo" value="song"><label>追加先<select name="playlistId" required>${playlists.map((pl) => `<option value="${esc(pl.id)}">${esc(pl.name)}</option>`).join("")}</select></label><button type="submit">追加</button></form>`
      : '<h2>プレイリスト</h2><p class="hint">プレイリストがありません。<a href="/share/lists">作成する</a></p>';
    const metadataForm = catalogTrack ? `
<h2>メタデータ</h2>
<form method="post" action="/share/library/song/${esc(song.id)}/metadata">
  <label>曲名<input name="title" value="${esc(catalogTrack.title)}" maxlength="200" required></label>
  <label>アーティスト<input name="artist" value="${esc(catalogTrack.artist)}" maxlength="200" required></label>
  <label>アルバム<input name="album" value="${esc(catalogTrack.album)}" maxlength="200"></label>
  <label>アルバムアーティスト<input name="albumArtist" value="${esc(catalogTrack.albumArtist)}" maxlength="200"></label>
  <label>日付<input name="date" value="${esc(catalogTrack.date)}" maxlength="32" placeholder="YYYY-MM-DD"></label>
  <label>ジャンル<input name="genre" value="${esc(catalogTrack.genre)}" maxlength="50" required></label>
  <label>トラック番号<input name="trackNo" type="number" min="1" max="999" value="${catalogTrack.trackNo ?? ""}"></label>
  <button type="submit">保存</button>
</form>` : `
<h2>ジャンル</h2>
<form method="post" action="/share/library/song/${esc(song.id)}/genre">
  <label>ジャンル<input name="genre" value="${esc(song.genre ?? "")}" maxlength="50" required></label>
  <button type="submit">保存</button>
</form>`;
    return c.html(page("曲の詳細", `
<p><a href="/share/library">ライブラリへ戻る</a> ｜ <a href="/share/library/quality">データ品質チェック</a></p>
<h2>${esc(song.title)}</h2>
<p>${esc(song.artist)} / ${esc(song.album)}</p>
<audio controls preload="metadata" data-track-id="${esc(song.id)}" src="${streamSrc}"></audio>
${interactionHtml}
${playlistForm}
${metadataForm}
<h2>歌詞</h2>
${song.hasLyrics ? `<pre>${esc(song.lyrics)}</pre>` : '<p class="hint">歌詞ファイルはありません。</p>'}`));
  }));

  app.post("/share/library/song/:id/metadata", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const form = await c.req.parseBody();
    const title = String(form.title ?? "").trim();
    const artist = String(form.artist ?? "").trim();
    const album = String(form.album ?? "").trim();
    const albumArtist = String(form.albumArtist ?? "").trim();
    const date = String(form.date ?? "").trim();
    const genre = String(form.genre ?? "").trim();
    const trackRaw = String(form.trackNo ?? "").trim();
    if (!title || title.length > 200 || !artist || artist.length > 200) {
      return c.html(page("曲の詳細", '<p class="msg">曲名とアーティストは1〜200文字で入力してください。</p>'), 400);
    }
    if (album.length > 200 || albumArtist.length > 200 || date.length > 32 || genre.length > 50) {
      return c.html(page("曲の詳細", '<p class="msg">入力値が長すぎます。</p>'), 400);
    }
    let trackNo: number | null = null;
    if (trackRaw) {
      const parsed = Number(trackRaw);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 999) {
        return c.html(page("曲の詳細", '<p class="msg">トラック番号は1〜999で入力してください。</p>'), 400);
      }
      trackNo = parsed;
    }
    if (!updateLibraryTrackMetadata(deps.db, member.id, id, {
      title, artist, album, albumArtist, date, genre, trackNo,
    })) {
      return c.html(page("曲の詳細", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    }
    deps.audit?.(member.id, "library.metadata", id);
    return c.redirect(`/share/library/song/${encodeURIComponent(id)}`, 303);
  }));

  app.post("/share/library/song/:id/star", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    if (!getLibraryTrack(deps.db, member.id, id)) return c.html(page("曲の詳細", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    const form = await c.req.parseBody();
    const action = String(form.action ?? "star");
    if (action === "unstar") {
      deps.db.prepare("DELETE FROM subsonic_stars WHERE member_id = ? AND item_id = ?").run(member.id, id);
    } else {
      deps.db.prepare(
        "INSERT INTO subsonic_stars (member_id, item_id, starred_at) VALUES (?, ?, ?) ON CONFLICT(member_id, item_id) DO UPDATE SET starred_at = excluded.starred_at",
      ).run(member.id, id, new Date().toISOString());
    }
    deps.audit?.(member.id, action === "unstar" ? "library.unstar" : "library.star", id);
    return c.redirect(`/share/library/song/${encodeURIComponent(id)}`, 303);
  }));

  app.post("/share/library/song/:id/rating", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    if (!getLibraryTrack(deps.db, member.id, id)) return c.html(page("曲の詳細", '<p class="msg">曲が見つかりませんでした。</p>'), 404);
    const form = await c.req.parseBody();
    const rating = Number(form.rating);
    if (!Number.isInteger(rating) || rating < 0 || rating > 5) return c.html(page("曲の詳細", '<p class="msg">評価は0〜5で指定してください。</p>'), 400);
    if (rating === 0) deps.db.prepare("DELETE FROM subsonic_ratings WHERE member_id = ? AND item_id = ?").run(member.id, id);
    else deps.db.prepare(
      "INSERT INTO subsonic_ratings (member_id, item_id, rating, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(member_id, item_id) DO UPDATE SET rating = excluded.rating, updated_at = excluded.updated_at",
    ).run(member.id, id, rating, new Date().toISOString());
    deps.audit?.(member.id, "library.rating", `${id}:${rating}`);
    return c.redirect(`/share/library/song/${encodeURIComponent(id)}`, 303);
  }));

  app.post("/share/library/song/:id/play", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    if (!getLibraryTrack(deps.db, member.id, id)) return c.json({ ok: false }, 404);
    deps.db.prepare("INSERT INTO subsonic_play_history (member_id, track_id, played_at) VALUES (?, ?, ?)").run(member.id, id, new Date().toISOString());
    return c.json({ ok: true });
  }));

  app.get("/share/favorites", authed(current, async (c, member) => {
    const tracks = listLibraryTracks(deps.db, member.id);
    const state = loadState(deps.db, member.id);
    const starred = tracks.filter((t) => state.stars.has(t.id)).sort((a, b) => String(state.stars.get(b.id)).localeCompare(String(state.stars.get(a.id))));
    const rated = tracks.filter((t) => (state.ratings.get(t.id) ?? 0) > 0).sort((a, b) => (state.ratings.get(b.id) ?? 0) - (state.ratings.get(a.id) ?? 0));
    const history = deps.db.prepare(
      `SELECT h.track_id, h.played_at, t.title, t.artist, t.album
         FROM subsonic_play_history h JOIN library_tracks t ON t.id = h.track_id
        WHERE h.member_id = ? AND t.member_id = ? AND t.deleted_at IS NULL
        ORDER BY h.played_at DESC, h.id DESC LIMIT 50`,
    ).all(member.id, member.id) as { track_id: string; played_at: string; title: string; artist: string; album: string }[];
    const trackItem = (t: { id: string; title: string; artist: string; album: string }, extra = "") =>
      `<li><a href="/share/library/song/${esc(t.id)}">${esc(t.artist)} — ${esc(t.title)}</a> / ${esc(t.album)}${extra}</li>`;
    const starredHtml = starred.length ? `<ul>${starred.map((t) => trackItem(t)).join("")}</ul>` : '<p class="hint">お気に入りはまだありません。</p>';
    const ratedHtml = rated.length ? `<ul>${rated.map((t) => trackItem(t, ` <span class="hint">評価 ${state.ratings.get(t.id)} / 5</span>`)).join("")}</ul>` : '<p class="hint">評価した曲はまだありません。</p>';
    const historyHtml = history.length ? `<ul>${history.map((h) => `<li><a href="/share/library/song/${esc(h.track_id)}">${esc(h.artist)} — ${esc(h.title)}</a> / ${esc(h.album)} <span class="hint">${esc(new Date(h.played_at).toLocaleString("ja-JP", { timeZone: "Asia/Tokyo" }))}</span></li>`).join("")}</ul>` : '<p class="hint">再生履歴はまだありません。</p>';
    return c.html(page("お気に入り・再生履歴", `
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/library">ライブラリ</a> ｜ <a href="/share/lists">プレイリスト</a></p>
<h2>お気に入り（${starred.length}曲）</h2>
${starredHtml}
<h2>評価した曲（${rated.length}曲）</h2>
${ratedHtml}
<h2>最近の再生（最新${history.length}件）</h2>
${historyHtml}`));
  }));

  app.get("/share/library/quality", authed(current, async (c, member) => {
    const tracks = listLibraryTracks(deps.db, member.id);
    const report = analyzeLibraryQuality(tracks);
    const fixed = c.req.query("fixed");
    const notice = fixed !== undefined ? `<p class="msg">${esc(fixed)}曲のメタデータを自動修整しました。</p>` : "";
    const countHtml = tracks.length
      ? `<ul>${Object.entries(report.counts).filter(([, n]) => n > 0).map(([code, n]) => `<li>${esc(QUALITY_ISSUE_LABELS[code as keyof typeof QUALITY_ISSUE_LABELS])}: ${n}件</li>`).join("")}</ul>`
      : '<p class="hint">対象の曲がありません。</p>';
    const fixable = report.tracks.filter((r) => r.issues.some((issue) => issue.autoFixable));
    const issueTracks = report.tracks.filter((r) => r.issues.length > 0);
    const trackList = issueTracks.length
      ? `<ul>${issueTracks.map((r) => `<li><a href="/share/library/song/${esc(r.track.id)}">${esc(r.track.artist)} — ${esc(r.track.title)}</a> <span class="hint">${r.issues.map((issue) => esc(issue.label)).join(" / ")}</span></li>`).join("")}</ul>`
      : '<p class="hint">問題は見つかりませんでした。</p>';
    return c.html(page("データ品質", `
<p><a href="/share/library">ライブラリへ戻る</a></p>
${notice}
<h2>データ品質チェック</h2>
<p>対象: ${tracks.length}曲 ／ 検出: ${report.totalIssues}件</p>
<h2>項目別</h2>
${countHtml}
<h2>自動修整</h2>
<p class="hint">対象: 曲名とアーティストの逆転、共演者表記の整理、アルバムアーティスト不一致（${fixable.length}曲）。</p>
<form method="post" action="/share/library/quality/fix"><button type="submit">自動修整を実行</button></form>
<h2>問題のある曲</h2>
<p class="hint">曲名リンクから個別に編集できます。</p>
${trackList}`));
  }));

  app.post("/share/library/quality/fix", authed(current, async (c, member) => {
    const tracks = listLibraryTracks(deps.db, member.id);
    let changed = 0;
    for (const track of tracks) {
      const fixed = fixTrackMetadata(track);
      if (
        fixed.title !== track.title || fixed.artist !== track.artist || fixed.album !== track.album
        || fixed.albumArtist !== track.albumArtist || fixed.date !== track.date
        || fixed.genre !== track.genre || fixed.trackNo !== track.trackNo
      ) {
        if (updateLibraryTrackMetadata(deps.db, member.id, track.id, fixed)) changed++;
      }
    }
    deps.audit?.(member.id, "library.quality_fix", String(changed));
    return c.redirect(`/share/library/quality?fixed=${changed}`, 303);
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
    const tokens = searchTokens(q);
    const sortRaw = c.req.query("sort") ?? "default";
    const sort = normalizeLibrarySort(sortRaw);
    const pageRaw = Number(c.req.query("page") ?? "1");
    const pageNumber = Number.isInteger(pageRaw) && pageRaw > 0 ? pageRaw : 1;
    const PAGE_SIZE = 50;
    const deletedNotice = c.req.query("deleted") === "1" ? '<p class="msg">曲を削除しました。</p>' : "";
    let albums: { id: string; name: string; artist: string; songCount?: number }[] = [];
    let songs: { id: string; title: string; artist: string; album: string; albumArtist?: string; date?: string; genre?: string; addedAt?: string }[] = [];
    if (deps.library) {
      try {
        const res = await Promise.all([deps.library.albums(member.id), deps.library.songs(member.id)]);
        albums = res[0]; songs = res[1];
      } catch (err) {
        reportPortalError(c, "ライブラリ取得", err);
        return c.html(page("ライブラリ", '<p class="msg">ライブラリの取得に失敗しました。</p>'), 502);
      }
    }
    const fa = sortLibraryAlbums(albums.filter((a) => matchesSearch([a.name, a.artist], tokens)), sort);
    const fs = sortLibrarySongs(songs.filter((s) => matchesSearch([s.title, s.artist, s.album, s.albumArtist, s.date, s.genre], tokens)), sort);
    const songTotalPages = Math.max(1, Math.ceil(fs.length / PAGE_SIZE));
    const albumTotalPages = Math.max(1, Math.ceil(fa.length / PAGE_SIZE));
    const totalPages = Math.max(songTotalPages, albumTotalPages);
    const pageNumberSafe = Math.min(pageNumber, totalPages);
    const songPage = fs.slice((pageNumberSafe - 1) * PAGE_SIZE, pageNumberSafe * PAGE_SIZE);
    const albumPage = fa.slice((pageNumberSafe - 1) * PAGE_SIZE, pageNumberSafe * PAGE_SIZE);
    const pageHref = (p: number) => `/share/library?q=${encodeURIComponent(q)}&sort=${encodeURIComponent(sort === "default" ? "" : sort)}&page=${p}`;
    const songPager = totalPages > 1 ? `<p class="bulk-actions">${pageNumberSafe > 1 ? `<a href="${esc(pageHref(pageNumberSafe - 1))}">前のページ</a>` : ""}<span class="hint">${pageNumberSafe} / ${totalPages}</span>${pageNumberSafe < totalPages ? `<a href="${esc(pageHref(pageNumberSafe + 1))}">次のページ</a>` : ""}</p>` : "";
    const artistMap = new Map<string, number>();
    for (const a of albums) if (matchesSearch([a.artist, a.name], tokens)) artistMap.set(a.artist, (artistMap.get(a.artist) ?? 0) + 1);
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
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/add">曲を追加</a> ｜ <a href="/share/favorites">お気に入り・履歴</a> ｜ <a href="/share/library/quality">データ品質チェック</a></p>
<form method="get" action="/share/library">
  <label>曲・アーティスト・アルバムを検索（スペース区切りで複数条件）<input name="q" value="${esc(q)}"></label>
  <label>並び順<select name="sort">
    <option value=""${sort === "default" ? " selected" : ""}>標準</option>
    <option value="title"${sort === "title" ? " selected" : ""}>曲名</option>
    <option value="artist"${sort === "artist" ? " selected" : ""}>アーティスト</option>
    <option value="album"${sort === "album" ? " selected" : ""}>アルバム</option>
    <option value="newest"${sort === "newest" ? " selected" : ""}>追加日が新しい順</option>
  </select></label>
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
