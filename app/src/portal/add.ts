import type { Hono } from "hono";
import type { Member } from "../members.js";
import { formatTime, type Candidate } from "../downloads.js";
import { isYoutubeVideoUrl, normalizeYoutubeChannelInput, CHANNEL_FETCH_LIMIT, type ChannelFetchResult } from "../ytdlp.js";
import {
  createChannelPreview,
  deleteChannelPreview,
  getChannelPreview,
  type ChannelPreview,
} from "../channelPreviews.js";
import {
  countActiveJobs,
  countPendingItems,
  MAX_PENDING_ITEMS_PER_MEMBER,
  cancelJob,
  dismissFailedItem,
  findRetryItem,
  listActiveJobs,
  listAddedTracks,
  listFailedItems,
  listJobItems,
  type JobItemInput,
} from "../downloadJobs.js";
import { page, esc, formatDateTime } from "./html.js";
import { listUploadJobs } from "../uploadJobs.js";
import { MAX_ACTIVE_JOBS, MAX_URL_LENGTH, type PortalContext } from "./context.js";

export function registerAdd(app: Hono, ctx: PortalContext): void {
  const { deps, current, reportPortalError, notifyMember, verifyAltchaOnce } = ctx;
  const verifyCaptcha = (payload: unknown): Promise<boolean> => verifyAltchaOnce(payload);

  const videoIdOf = (c: Candidate): string | null => {
    if (c.videoId && /^[A-Za-z0-9_-]{11}$/.test(c.videoId)) return c.videoId;
    try {
      const id = new URL(c.url).searchParams.get("v");
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    } catch {
      return null;
    }
  };

  const excerpt = (text: string, max = 140) => {
    const one = text.replace(/\s+/g, " ").trim();
    return one.length > max ? one.slice(0, max) + "…" : one;
  };

  const candidateHtml = (c: Candidate, index: number) => {
    const id = videoIdOf(c);
    const thumb = c.thumbnail && /^https?:\/\//i.test(c.thumbnail)
      ? c.thumbnail
      : id
        ? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
        : null;
    const meta = [
      esc(c.uploader),
      c.channelVerified ? '<span class="badge">認証済み</span>' : "",
      esc(formatTime(c.durationSec)),
      typeof c.viewCount === "number" ? `${esc(c.viewCount.toLocaleString("en-US"))}回` : "",
      c.releaseDate ? `公開日: ${esc(c.releaseDate)}` : "",
    ].filter(Boolean).join(" ・ ");
    const href = /^https?:\/\//i.test(c.url) ? c.url : null;
    const link = href ? `<p class="cand-actions"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">YouTube で開く</a></p>` : "";
    const thumbHtml = thumb
      ? `<img src="${esc(thumb)}" alt="" width="168" height="94" loading="lazy">`
      : "";
    const preview = id
      ? `<p class="cand-actions"><button type="button" class="preview-btn" data-video-id="${esc(id)}">試聴</button></p><div class="mini-preview" hidden></div>`
      : "";
    const pick = esc(JSON.stringify({ url: c.url, uploader: c.uploader, title: c.title }));
    const desc = c.description ? `<span class="desc">${esc(excerpt(c.description))}</span>` : "";
    const inputId = `pick-${index}`;
    const single = href ? `<p class="cand-actions"><button type="button" class="add-single" data-url="${esc(href)}" data-uploader="${esc(c.uploader)}">この曲だけ追加</button></p>` : "";
    return `<li class="cand"><input type="checkbox" id="${inputId}" name="pick" value="${pick}" checked><label class="cand-body" for="${inputId}">${thumbHtml}<span class="cand-main"><span class="cand-title">${esc(c.title)}</span><br><span class="cand-meta">${meta}</span>${desc}</span></label>${link}${single}${preview}</li>`;
  };

  const statusLabel = (status: string) =>
    status === "queued" ? "待機中" : status === "running" ? "処理中" : status === "done" ? "完了" : status === "failed" ? "失敗" : status;


  const renderAdd = (member: Member, body = "", autoRefresh = false) => {
    const activeJobs = listActiveJobs(deps.db, member.id);
    const uploadJobs = listUploadJobs(deps.db, member.id, 10);
    const uploadJobsHtml = uploadJobs.length
      ? `<h2>最近のアップロード</h2><ul class="jobs">${uploadJobs.map((j) => `<li>${esc(j.filename)} — ${esc(statusLabel(j.status))}${j.error ? `: ${esc(j.error.slice(0, 200))}` : ""}</li>`).join("")}</ul>`
      : "";
    const activeHtml = activeJobs.length
      ? `<h2>処理中のジョブ</h2><p><a href="/share/add">状態を更新</a></p>${activeJobs.map((job) => {
          const items = listJobItems(deps.db, job.id);
          const shown = items.slice(0, 50);
          const more = items.length > shown.length ? `<p class="hint">…ほか ${items.length - shown.length} 曲</p>` : "";
          const cancel = (job.status === "queued" || job.status === "running") ? `<form method="post" action="/share/add/cancel" class="inline"><input type="hidden" name="jobId" value="${esc(job.id)}"><button type="submit">キャンセル</button></form>` : "";
          return `<p class="hint">受付: ${esc(formatDateTime(job.createdAt))} ｜ ${esc(statusLabel(job.status))} ${cancel}</p><ul class="jobs">${shown.map((i) => `<li>${esc(i.candidateTitle)} — ${esc(statusLabel(i.status))}${i.error ? `: ${esc(i.error)}` : ""}</li>`).join("")}</ul>${more}`;
        }).join("")}`
      : "";
    const failedItems = listFailedItems(deps.db, member.id);
    const failedHtml = failedItems.length
      ? `<h2>追加できなかった曲</h2>${failedItems.length > 1 ? `<form method="post" action="/share/add/retry-all" class="inline"><button type="submit">失敗した曲をすべて再試行</button></form>` : ""}<ul class="jobs">${failedItems.map((f) => `<li>${esc(f.candidateTitle)} — ${esc(f.error ?? "不明なエラー")}<form method="post" action="/share/add/retry" class="inline"><input type="hidden" name="itemId" value="${esc(f.id)}"><button type="submit">再追加</button></form><form method="post" action="/share/add/dismiss" class="inline"><input type="hidden" name="itemId" value="${esc(f.id)}"><button type="submit">消す</button></form></li>`).join("")}</ul>`
      : "";
    const history = listAddedTracks(deps.db, member.id);
    const historyHtml = `<h2>追加曲一覧</h2>${history.length
      ? `<p class="hint">新しい順（最新${history.length}件）</p><ul class="history">${history.map((t) => `<li><strong>${esc(t.artist)} - ${esc(t.title)}</strong> / ${esc(t.album)}（ジャケット: ${t.hasArt ? "あり" : "なし"}、歌詞: ${t.hasLyrics ? "あり" : "なし"}） <span class="hint">${esc(formatDateTime(t.addedAt))}</span> ${/^https?:\/\//i.test(t.url) ? `<a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">元動画</a>` : ""}</li>`).join("")}</ul>`
      : '<p class="hint">まだ追加した曲はありません。</p>'}`;
    const refresh = "";
    void autoRefresh;
    return page("曲を追加", `
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/mypage">マイページ</a> ｜ <a href="/share/library">ライブラリ</a></p>
<form method="get" action="/share/add">
  <label>曲を検索（曲・アーティスト・アルバム）<select name="type"><option value="song">曲</option><option value="artist">アーティスト</option><option value="album">アルバム</option></select><input name="q" placeholder="曲名・アーティスト名・アルバム名" required></label>
  <button type="submit">検索</button>
</form>
<details class="add-advanced" open>
<summary>手元の音源ファイルをアップロード</summary>
<form id="upload-form">
  <label>音源ファイル（mp3 / m4a / flac / ogg / opus / wav / aac、最大100MB）<input type="file" id="upload-file" accept=".mp3,.m4a,.flac,.ogg,.opus,.wav,.aac,audio/*" required></label>
  <button type="submit">アップロード</button>
  <p id="upload-msg" class="msg" hidden></p>
</form>
</details>
<details class="add-advanced">
<summary>URLから直接追加</summary>
<form method="post" action="/share/add/url">
  <label>動画 URL<input name="url" type="url" placeholder="https://www.youtube.com/watch?v=..." required></label>
  <button type="submit">追加</button>
</form>
</details>
<details class="add-advanced">
<summary>チャンネルからまとめて追加</summary>
<p class="hint">YouTube チャンネルの URL または @ハンドルを入力すると、先に動画一覧を表示します。確認後にまとめて追加します（Shorts・ライブは対象外）。</p>
<form method="post" action="/share/add/channel-search">
  <label>チャンネル名で検索<input name="channelQuery" required></label>
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">チャンネルを検索</button>
</form>
<form method="post" action="/share/add/channel">
  <label>チャンネル URL / @ハンドル<input name="channel" placeholder="https://www.youtube.com/@..." required></label>
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">一覧を取得</button>
</form>
</details>
<details class="add-advanced">
<summary>アーティストから一括追加</summary>
<form method="post" action="/share/add/artist-search">
  <label>アーティスト名で検索<input name="artistQuery" required></label>
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">アーティストを検索</button>
</form>
</details>
<details class="add-advanced">
<summary>アルバムから一括追加</summary>
<form method="post" action="/share/add/album-search">
  <label>アルバム名で検索<input name="albumQuery" required></label>
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">アルバムを検索</button>
</form>
</details>
${body}
${uploadJobsHtml}
${activeHtml}
${failedHtml}
${historyHtml}
${refresh}
<script type="module" src="/share/assets/altcha.js"></script>`);
  };

  const parseYoutubeUrl = (raw: string): string | null => {
    const url = raw.trim();
    if (!url || url.length > MAX_URL_LENGTH) return null;
    return isYoutubeVideoUrl(url) ? url : null;
  };

  const parsePicked = (raw: unknown): JobItemInput[] | null => {
    const values = Array.isArray(raw) ? raw : typeof raw === "string" && raw ? [raw] : [];
    if (values.length < 1 || values.length > 20) return null;
    const items: JobItemInput[] = [];
    for (const value of values) {
      if (typeof value !== "string") return null;
      let data: unknown;
      try {
        data = JSON.parse(value);
      } catch {
        return null;
      }
      if (!data || typeof data !== "object") return null;
      const rec = data as Record<string, unknown>;
      const url = parseYoutubeUrl(typeof rec.url === "string" ? rec.url : "");
      if (!url) return null;
      const uploader = typeof rec.uploader === "string" ? rec.uploader.trim().slice(0, 200) : "";
      const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 300) : "";
      const item: JobItemInput = { url };
      if (uploader) item.uploader = uploader;
      if (title) item.title = title;
      items.push(item);
    }
    return items;
  };

  const hasCapacity = async (memberId: string): Promise<boolean> => {
    if (!deps.download) return true;
    try {
      return (await deps.download.remainingBytes(memberId)) > 0;
    } catch {
      return true;
    }
  };

  const hasQueueCapacity = (memberId: string, count: number): boolean =>
    count <= MAX_PENDING_ITEMS_PER_MEMBER && countPendingItems(deps.db, memberId) + count <= MAX_PENDING_ITEMS_PER_MEMBER;

  const renderChannelPreview = (member: Member, preview: ChannelPreview, msg = "", pageNumber = 0) => {
    const totalSec = preview.items.reduce((sum, c) => sum + Math.max(0, c.durationSec || 0), 0);
    const hours = Math.floor(totalSec / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const totalLabel = hours > 0 ? `${hours}時間${minutes}分` : `${minutes}分`;
    const pageSize = 100;
    const start = Math.max(0, pageNumber) * pageSize;
    const rows = preview.items.slice(start, start + pageSize).map((c, i) => {
      const index = start + i;
      const inputId = `channel-pick-${index}`;
      const thumb = c.thumbnail && /^https?:\/\//i.test(c.thumbnail)
        ? c.thumbnail
        : c.videoId
          ? `https://i.ytimg.com/vi/${c.videoId}/hqdefault.jpg`
          : null;
      const thumbHtml = thumb
        ? `<img src="${esc(thumb)}" alt="" width="168" height="94" loading="lazy">`
        : "";
      const meta = [
        esc(c.uploader),
        esc(formatTime(c.durationSec)),
        typeof c.viewCount === "number" ? `${esc(c.viewCount.toLocaleString("en-US"))}回` : "",
        c.releaseDate ? `公開日: ${esc(c.releaseDate)}` : "",
      ].filter(Boolean).join(" ・ ");
      const href = /^https?:\/\//i.test(c.url) ? c.url : null;
      const link = href
        ? `<p class="cand-actions"><a href="${esc(href)}" target="_blank" rel="noopener noreferrer">YouTube で開く</a></p>`
        : "";
      const single = href ? `<p class="cand-actions"><button type="button" class="add-single" data-url="${esc(href)}" data-uploader="${esc(c.uploader)}">この曲だけ追加</button></p>` : "";
      const preview = c.videoId ? `<p class="cand-actions"><button type="button" class="preview-btn" data-video-id="${esc(c.videoId)}">試聴</button></p><div class="mini-preview" hidden></div>` : "";
      return `<li class="cand"><input type="checkbox" id="${inputId}" name="pick" value="${index}"><label class="cand-body" for="${inputId}">${thumbHtml}<span class="cand-main"><span class="cand-title">${esc(c.title)}</span><br><span class="cand-meta">${meta}</span></span></label>${link}${single}${preview}</li>`;
    }).join("");
    return page("チャンネルの確認", `
<p>ログイン中: <strong>${esc(member.username)}</strong> ｜ <a href="/share/add">曲を追加へ戻る</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<h2>${esc(preview.channelTitle)}</h2>
<p class="hint">動画 ${preview.items.length} 件・合計 ${totalLabel} ／ <a href="${esc(preview.channelUrl)}" target="_blank" rel="noopener noreferrer">チャンネルを開く</a></p>
${preview.truncated ? `<p class="msg">安全上限（${CHANNEL_FETCH_LIMIT}件）に達したため、先頭の動画のみ表示しています。</p>` : ""}
<form method="post" action="/share/add/channel/${esc(preview.id)}/confirm" id="channel-form">
<ul class="candidates">${rows}</ul>
${start + pageSize < preview.items.length ? `<p class="bulk-actions"><a href="/share/add/channel/${esc(preview.id)}?page=${pageNumber + 1}">次の100曲を見る</a></p>` : ""}
${pageNumber > 0 ? `<p class="bulk-actions"><a href="/share/add/channel/${esc(preview.id)}?page=${pageNumber - 1}">前の100曲</a></p>` : ""}
<p class="bulk-actions"><button type="button" id="select-first-20">先頭20曲を選択</button><button type="button" id="select-first-50">先頭50曲を選択</button><button type="button" id="select-all">すべて選択</button><button type="button" id="clear-all">選択解除</button><span id="selected-count" class="hint"></span></p>
<altcha-widget challenge="/share/api/altcha"></altcha-widget>
<button type="submit" id="bulk-submit">選択した曲を追加</button>
</form>
<script type="module" src="/share/assets/altcha.js"></script>
`);
  };

  const fetchChannelPreview = async (
    member: Member,
    raw: string,
  ): Promise<{ ok: true; id: string } | { ok: false; status: 400 | 404 | 502 | 503; message: string }> => {
    const normalized = normalizeYoutubeChannelInput(raw);
    if (!normalized) {
      return { ok: false, status: 400, message: "チャンネル URL または @ハンドルを入力してください。" };
    }
    if (!deps.channel) {
      return { ok: false, status: 503, message: "チャンネル一覧の取得は現在利用できません。" };
    }
    let result: ChannelFetchResult;
    try {
      result = await deps.channel.fetch(normalized);
    } catch (err) {
      deps.reportError?.("チャンネル一覧取得", err);
      const detail = err instanceof Error ? err.message : "取得に失敗しました";
      return { ok: false, status: 502, message: `チャンネル一覧の取得に失敗しました: ${detail.slice(0, 200)}` };
    }
    if (!result.items.length) {
      return { ok: false, status: 404, message: "チャンネルに追加できる動画が見つかりませんでした。" };
    }
    const id = createChannelPreview(deps.db, member.id, {
      title: result.title || "YouTube Channel",
      channelUrl: result.channelUrl || normalized,
      items: result.items,
      truncated: result.truncated,
    });
    return { ok: true, id };
  };

  const renderSearchResults = async (member: Member, typeRaw: string, rawQuery: string) => {
    const query = rawQuery.trim();
    if (!query) return '<p class="msg">検索ワードを入力してください。</p>';
    if (typeRaw === "artist") {
      if (!deps.channel?.searchArtists) return '<p class="msg">アーティスト検索は現在利用できません。</p>';
      let artists: { id: string; name: string; channelUrl: string }[] = [];
      try { artists = await deps.channel.searchArtists(query); } catch (err) { deps.reportError?.("アーティスト検索", err); return '<p class="msg">アーティスト検索に失敗しました。</p>'; }
      if (!artists.length) return '<p class="msg">アーティストが見つかりませんでした。</p>';
      return `<h2>アーティスト検索結果: ${esc(query)}</h2><ul class="candidates">${artists.map((a) => `<li class="cand"><form method="post" action="/share/add/artist"><input type="hidden" name="channel" value="${esc(a.channelUrl)}"><span class="cand-main cand-title">${esc(a.name)}</span><altcha-widget challenge="/share/api/altcha"></altcha-widget><button type="submit">動画一覧を取得</button></form></li>`).join("")}</ul><script type="module" src="/share/assets/altcha.js"></script>`;
    }
    if (typeRaw === "album") {
      if (!deps.channel?.searchAlbums) return '<p class="msg">アルバム検索は現在利用できません。</p>';
      let albums: { id: string; name: string; browseUrl: string; trackCount?: number }[] = [];
      try { albums = await deps.channel.searchAlbums(query); } catch (err) { deps.reportError?.("アルバム検索", err); return '<p class="msg">アルバム検索に失敗しました。</p>'; }
      if (!albums.length) return '<p class="msg">アルバムが見つかりませんでした。</p>';
      return `<h2>アルバム検索結果: ${esc(query)}</h2><ul class="candidates">${albums.map((a) => `<li class="cand"><form method="post" action="/share/add/album"><input type="hidden" name="albumUrl" value="${esc(a.browseUrl)}"><span class="cand-main cand-title">${esc(a.name)}${a.trackCount ? `（${a.trackCount}曲）` : ""}</span><altcha-widget challenge="/share/api/altcha"></altcha-widget><button type="submit">収録曲を取得</button></form></li>`).join("")}</ul><script type="module" src="/share/assets/altcha.js"></script>`;
    }
    if (!deps.download) return '<p class="msg">曲の検索は現在利用できません。</p>';
    let cands: Candidate[] = [];
    try { cands = await deps.download.search(query); } catch (err) { deps.reportError?.("曲検索", err); return '<p class="msg">検索に失敗しました。</p>'; }
    if (!cands.length) return '<p class="msg">候補が見つかりませんでした。</p>';
    return `<h2>検索結果: ${esc(query)}</h2><form method="post" action="/share/add/batch" id="batch-form"><ul class="candidates">${cands.map((c, i) => candidateHtml(c, i)).join("")}</ul><p class="bulk-actions"><button type="button" id="select-all">すべて選択</button><button type="button" id="clear-all">選択解除</button><span id="selected-count" class="hint">0 曲選択</span></p><button type="submit" id="bulk-submit" disabled>選択した曲をまとめて追加</button></form>`;
  };

  app.get("/share/add", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const accepted = c.req.query("accepted");
    const notice = accepted === "batch"
      ? "まとめて追加を受け付けました。完了すると SimpleX に通知します。"
      : accepted === "single"
        ? "追加を受け付けました。完了すると SimpleX に通知します。"
        : accepted === "retry"
          ? "再追加を受け付けました。完了すると SimpleX に通知します。"
          : accepted === "channel"
            ? "チャンネルの動画をまとめて受け付けました。完了すると SimpleX に通知します。"
            : "";
    let body = c.req.query("uploaded") ? '<p class="msg">音源ファイルをアップロードしました。</p>' : notice ? `<p class="msg">${esc(notice)}</p>` : "";
    const query = c.req.query("q");
    if (query) body += await renderSearchResults(member, c.req.query("type") ?? "song", query);
    return c.html(renderAdd(member, body, true));
  });

  app.post("/share/add/artist-search", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) return c.html(renderAdd(member, '<p class="msg">確認（CAPTCHA）を完了してください。</p>'), 400);
    const body = await renderSearchResults(member, "artist", String(form.artistQuery ?? ""));
    return c.html(renderAdd(member, body));
  });

  app.post("/share/add/album-search", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) return c.html(renderAdd(member, '<p class="msg">確認（CAPTCHA）を完了してください。</p>'), 400);
    const body = await renderSearchResults(member, "album", String(form.albumQuery ?? ""));
    return c.html(renderAdd(member, body));
  });

  app.post("/share/add/artist", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) return c.html(renderAdd(member, '<p class="msg">確認（CAPTCHA）を完了してください。</p>'), 400);
    const preview = await fetchChannelPreview(member, String(form.channel ?? "").trim());
    if (!preview.ok) return c.html(renderAdd(member, `<p class="msg">${esc(preview.message)}</p>`), preview.status);
    return c.redirect(`/share/add/channel/${preview.id}`, 303);
  });

  app.post("/share/add/album", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) return c.html(renderAdd(member, '<p class="msg">確認（CAPTCHA）を完了してください。</p>'), 400);
    const albumUrl = String(form.albumUrl ?? "").trim();
    if (!deps.channel?.fetchAlbum) return c.html(renderAdd(member, '<p class="msg">アルバム取得は現在利用できません。</p>'), 503);
    let result: ChannelFetchResult;
    try { result = await deps.channel.fetchAlbum(albumUrl); } catch (err) { deps.reportError?.("アルバム取得", err); return c.html(renderAdd(member, '<p class="msg">アルバムの取得に失敗しました。</p>'), 502); }
    if (!result.items.length) return c.html(renderAdd(member, '<p class="msg">アルバムに追加できる曲が見つかりませんでした。</p>'), 404);
    const id = createChannelPreview(deps.db, member.id, { title: result.title || "Album", channelUrl: result.channelUrl || albumUrl, items: result.items, truncated: result.truncated });
    return c.redirect(`/share/add/channel/${id}`, 303);
  });

  app.post("/share/add/search", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const query = String(form.query ?? "").trim();
    if (!query) return c.html(renderAdd(member, `<p class="msg">検索ワードを入力してください。</p>`), 400);
    if (!deps.download) return c.html(renderAdd(member, `<p class="msg">曲の検索は現在利用できません。</p>`), 503);
    let cands: Candidate[];
    try {
      cands = await deps.download.search(query);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "検索に失敗しました";
      return c.html(renderAdd(member, `<p class="msg">${esc(msg)}</p>`), 502);
    }
    if (!cands.length) return c.html(renderAdd(member, `<p class="msg">候補が見つかりませんでした。</p>`));
    const results = `<h2>検索結果: ${esc(query)}</h2>
<form method="post" action="/share/add/batch" id="batch-form">
<ul class="candidates">${cands.map((c, i) => candidateHtml(c, i)).join("")}</ul>
<p class="bulk-actions"><button type="button" id="select-all">すべて選択</button><button type="button" id="clear-all">選択解除</button><span id="selected-count" class="hint">0 曲選択</span></p>
<button type="submit" id="bulk-submit" disabled>選択した曲をまとめて追加</button>
</form>
`;
    return c.html(renderAdd(member, results));
  });

  app.post("/share/add/batch", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody({ all: true });
    const items = parsePicked(form.pick);
    if (!items) return c.html(renderAdd(member, `<p class="msg">追加する曲を1〜20件選択してください。</p>`), 400);
    if (!deps.enqueueDownload) return c.html(renderAdd(member, `<p class="msg">曲の追加は現在利用できません。</p>`), 503);
    if (countActiveJobs(deps.db, member.id) >= MAX_ACTIVE_JOBS) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちのジョブが上限（${MAX_ACTIVE_JOBS}件）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!hasQueueCapacity(member.id, items.length)) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちの曲数が上限（${MAX_PENDING_ITEMS_PER_MEMBER}曲）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!(await hasCapacity(member.id))) {
      return c.html(renderAdd(member, `<p class="msg">容量の上限に達しました。不要な曲を削除してから再度お試しください。</p>`), 409);
    }
    try {
      await deps.enqueueDownload(member.id, items);
    } catch {
      return c.html(renderAdd(member, `<p class="msg">追加の受付に失敗しました。</p>`), 502);
    }
    notifyMember(member, `【Nosvel】曲の追加を受け付けました（${items.length}曲）。完了後に通知します。`);
    return c.redirect("/share/add?accepted=batch", 303);
  });

  app.post("/share/add/channel-search", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) {
      return c.html(renderAdd(member, `<p class="msg">確認（CAPTCHA）を完了してください。</p>`), 400);
    }
    const query = String(form.channelQuery ?? "").trim();
    if (!query) return c.html(renderAdd(member, `<p class="msg">チャンネル名を入力してください。</p>`), 400);
    if (!deps.download) return c.html(renderAdd(member, `<p class="msg">曲の検索は現在利用できません。</p>`), 503);
    let cands: Candidate[];
    try {
      cands = await deps.download.search(query);
    } catch (err) {
      reportPortalError(c, "チャンネル検索", err);
      const msg = err instanceof Error ? err.message : "検索に失敗しました";
      return c.html(renderAdd(member, `<p class="msg">${esc(msg)}</p>`), 502);
    }
    const grouped = new Map<string, { name: string; url: string; verified: boolean; count: number }>();
    for (const candidate of cands) {
      const rawChannel = candidate.channelUrl ?? (candidate.channelId ? `https://www.youtube.com/channel/${candidate.channelId}` : "");
      const normalized = rawChannel ? normalizeYoutubeChannelInput(rawChannel) : null;
      if (!normalized) continue;
      const key = normalized.replace(/\/videos$/, "");
      const current = grouped.get(key);
      if (current) current.count++;
      else grouped.set(key, { name: candidate.uploader || key, url: normalized, verified: Boolean(candidate.channelVerified), count: 1 });
    }
    const channels = [...grouped.values()].sort((a, b) => b.count - a.count);
    if (!channels.length) {
      return c.html(renderAdd(member, `<p class="msg">チャンネルが見つかりませんでした。</p>`));
    }
    const rows = channels.map((ch) => `<li class="cand"><label class="cand-body"><input type="radio" name="channel" value="${esc(ch.url)}" required><span class="cand-main"><span class="cand-title">${esc(ch.name)}</span>${ch.verified ? ' <span class="badge">認証済み</span>' : ""}<br><span class="cand-meta">該当動画 ${ch.count} 件</span></span></label></li>`).join("");
    const body = `<h2>チャンネル検索結果: ${esc(query)}</h2>
<form method="post" action="/share/add/channel" id="channel-select-form">
<ul class="candidates">${rows}</ul>
<altcha-widget challenge="/share/api/altcha"></altcha-widget>
<button type="submit">このチャンネルの動画一覧を取得</button>
</form>`;
    return c.html(renderAdd(member, body));
  });

  app.post("/share/add/channel", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    if (!(await verifyCaptcha(form.altcha))) {
      return c.html(renderAdd(member, `<p class="msg">確認（CAPTCHA）を完了してください。</p>`), 400);
    }
    const raw = String(form.channel ?? "").trim();
    const preview = await fetchChannelPreview(member, raw);
    if (!preview.ok) return c.html(renderAdd(member, `<p class="msg">${esc(preview.message)}</p>`), preview.status);
    return c.redirect(`/share/add/channel/${preview.id}`, 303);
  });

  app.get("/share/add/channel/:id", (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const preview = getChannelPreview(deps.db, c.req.param("id"), member.id);
    if (!preview) {
      return c.html(renderAdd(member, `<p class="msg">確認画面の有効期限が切れました。もう一度チャンネル一覧を取得してください。</p>`), 404);
    }
    const page = Math.max(0, Number(c.req.query("page") ?? 0) || 0);
    return c.html(renderChannelPreview(member, preview, "", page));
  });

  app.post("/share/add/channel/:id/confirm", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const preview = getChannelPreview(deps.db, c.req.param("id"), member.id);
    if (!preview) {
      return c.html(renderAdd(member, `<p class="msg">確認画面の有効期限が切れました。もう一度チャンネル一覧を取得してください。</p>`), 404);
    }
    const form = await c.req.parseBody({ all: true });
    if (!(await verifyCaptcha(form.altcha))) {
      return c.html(renderChannelPreview(member, preview, "確認（CAPTCHA）を完了してください。"), 400);
    }
    const rawPicks = form.pick;
    const values = Array.isArray(rawPicks) ? rawPicks : typeof rawPicks === "string" && rawPicks ? [rawPicks] : [];
    if (!values.length) return c.html(renderChannelPreview(member, preview, "追加する曲を1曲以上選択してください。"), 400);
    if (values.length > MAX_PENDING_ITEMS_PER_MEMBER) {
      return c.html(renderChannelPreview(member, preview, `一度に選択できる曲は${MAX_PENDING_ITEMS_PER_MEMBER}曲までです。`), 400);
    }
    const indexes: number[] = [];
    for (const value of values) {
      if (typeof value !== "string" || !/^\d+$/.test(value)) {
        return c.html(renderChannelPreview(member, preview, "選択内容が不正です。"), 400);
      }
      const index = Number(value);
      if (!Number.isInteger(index) || index < 0 || index >= preview.items.length) {
        return c.html(renderChannelPreview(member, preview, "選択内容が不正です。"), 400);
      }
      indexes.push(index);
    }
    const unique = [...new Set(indexes)].sort((a, b) => a - b);
    const items: JobItemInput[] = [];
    for (const index of unique) {
      const c0 = preview.items[index];
      if (!c0 || !isYoutubeVideoUrl(c0.url)) {
        return c.html(renderChannelPreview(member, preview, "選択した動画の URL が不正です。"), 400);
      }
      const item: JobItemInput = { url: c0.url };
      if (c0.uploader) item.uploader = c0.uploader.slice(0, 200);
      if (c0.title) item.title = c0.title.slice(0, 300);
      items.push(item);
    }
    if (!deps.enqueueDownload) return c.html(renderAdd(member, `<p class="msg">曲の追加は現在利用できません。</p>`), 503);
    if (countActiveJobs(deps.db, member.id) >= MAX_ACTIVE_JOBS) {
      return c.html(renderChannelPreview(member, preview, `処理待ちのジョブが上限（${MAX_ACTIVE_JOBS}件）に達しています。完了後に再度お試しください。`), 429);
    }
    if (!hasQueueCapacity(member.id, items.length)) {
      return c.html(renderChannelPreview(member, preview, `処理待ちの曲数が上限（${MAX_PENDING_ITEMS_PER_MEMBER}曲）に達しています。完了後に再度お試しください。`), 429);
    }
    if (!(await hasCapacity(member.id))) {
      return c.html(renderChannelPreview(member, preview, "容量の上限に達しました。不要な曲を削除してから再度お試しください。"), 409);
    }
    try {
      await deps.enqueueDownload(member.id, items);
    } catch {
      return c.html(renderAdd(member, `<p class="msg">追加の受付に失敗しました。</p>`), 502);
    }
    deleteChannelPreview(deps.db, preview.id, member.id);
    notifyMember(member, `【Nosvel】チャンネルから${items.length}曲の追加を受け付けました。完了後に通知します。`);
    return c.redirect("/share/add?accepted=channel", 303);
  });

  app.post("/share/add/url", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const rawUrl = String(form.url ?? "").trim();
    if (!isYoutubeVideoUrl(rawUrl) && normalizeYoutubeChannelInput(rawUrl)) {
      return c.html(renderAdd(member, `<p class="msg">チャンネル URL は「チャンネルからまとめて追加」欄に入力してください。</p>`), 400);
    }
    const url = parseYoutubeUrl(rawUrl);
    if (!url) return c.html(renderAdd(member, `<p class="msg">URL が不正です（YouTube の動画 URL を指定してください。チャンネル・プレイリストは非対応です）。</p>`), 400);
    const uploader = String(form.uploader ?? "").trim().slice(0, 200);
    if (!deps.enqueueDownload) return c.html(renderAdd(member, `<p class="msg">曲の追加は現在利用できません。</p>`), 503);
    if (countActiveJobs(deps.db, member.id) >= MAX_ACTIVE_JOBS) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちのジョブが上限（${MAX_ACTIVE_JOBS}件）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!hasQueueCapacity(member.id, 1)) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちの曲数が上限（${MAX_PENDING_ITEMS_PER_MEMBER}曲）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!(await hasCapacity(member.id))) {
      return c.html(renderAdd(member, `<p class="msg">容量の上限に達しました。不要な曲を削除してから再度お試しください。</p>`), 409);
    }
    const item: JobItemInput = { url };
    if (uploader) item.uploader = uploader;
    try {
      await deps.enqueueDownload(member.id, [item]);
    } catch {
      return c.html(renderAdd(member, `<p class="msg">追加の受付に失敗しました。</p>`), 502);
    }
    notifyMember(member, "【Nosvel】曲の追加を受け付けました（1曲）。完了後に通知します。");
    return c.redirect("/share/add?accepted=single", 303);
  });

  app.post("/share/add/cancel", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const jobId = String(form.jobId ?? "").trim();
    const result = jobId ? cancelJob(deps.db, member.id, jobId) : null;
    if (!result) return c.html(renderAdd(member, `<p class="msg">待機中のジョブをキャンセルできませんでした。</p>`), 409);
    deps.audit?.(member.id, "download.cancel", jobId + " " + result);
    if (result === "running") {
      return c.html(renderAdd(member, `<p class="msg">キャンセルを受け付けました。実行中の曲は完了後に停止します。</p>`));
    }
    return c.html(renderAdd(member, `<p class="msg">待機中のジョブをキャンセルしました。</p>`));
  });

  app.post("/share/add/retry", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const itemId = String(form.itemId ?? "").trim();
    if (!itemId) return c.html(renderAdd(member, `<p class="msg">再追加する曲が指定されていません。</p>`), 400);
    if (!deps.enqueueDownload) return c.html(renderAdd(member, `<p class="msg">曲の追加は現在利用できません。</p>`), 503);
    const item = findRetryItem(deps.db, member.id, itemId);
    if (!item) return c.html(renderAdd(member, `<p class="msg">再追加する曲が見つかりませんでした。</p>`), 404);
    if (countActiveJobs(deps.db, member.id) >= MAX_ACTIVE_JOBS) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちのジョブが上限（${MAX_ACTIVE_JOBS}件）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!hasQueueCapacity(member.id, 1)) {
      return c.html(renderAdd(member, `<p class="msg">処理待ちの曲数が上限（${MAX_PENDING_ITEMS_PER_MEMBER}曲）に達しています。完了後に再度お試しください。</p>`), 429);
    }
    if (!(await hasCapacity(member.id))) {
      return c.html(renderAdd(member, `<p class="msg">容量の上限に達しました。不要な曲を削除してから再度お試しください。</p>`), 409);
    }
    try {
      await deps.enqueueDownload(member.id, [item]);
    } catch {
      return c.html(renderAdd(member, `<p class="msg">再追加の受付に失敗しました。</p>`), 502);
    }
    dismissFailedItem(deps.db, member.id, itemId);
    notifyMember(member, "【Nosvel】失敗した曲の再追加を受け付けました。完了後に通知します。");
    return c.redirect("/share/add?accepted=retry", 303);
  });

  app.post("/share/add/dismiss", async (c) => {
    const member = current(c);
    if (!member) return c.redirect("/share/login", 303);
    const form = await c.req.parseBody();
    const itemId = String(form.itemId ?? "").trim();
    if (!itemId || !dismissFailedItem(deps.db, member.id, itemId)) {
      return c.html(renderAdd(member, `<p class="msg">対象の失敗した曲が見つかりませんでした。</p>`), 404);
    }
    return c.redirect("/share/add", 303);
  });
}
