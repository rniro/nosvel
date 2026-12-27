import type { Hono } from "hono";
import { page, esc, formatDateTime } from "./html.js";
import { authed, type PortalContext } from "./context.js";
import { downloadPodcastEpisode, refreshPodcastChannels, syncPodcastFeed, type PodcastChannelRow, type PodcastEpisodeRow } from "../podcastStore.js";

function durationLabel(sec: number | null): string {
  if (sec === null || !Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.round(sec);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function registerPodcasts(app: Hono, ctx: PortalContext): void {
  const { deps, current } = ctx;

  const renderPage = (memberId: string, username: string, msg = "") => {
    const channels = deps.db.prepare(
      "SELECT id, member_id, url, title, description, image_url, status, error_message, created_at, updated_at FROM podcast_channels WHERE member_id = ? ORDER BY created_at DESC",
    ).all(memberId) as PodcastChannelRow[];
    const channelHtml = channels.length ? channels.map((channel) => {
      const episodes = deps.db.prepare(
        "SELECT id, channel_id, guid, title, description, enclosure_url, published_at, duration_sec, status, stream_id, created_at, updated_at FROM podcast_episodes WHERE channel_id = ? ORDER BY COALESCE(published_at, created_at) DESC, rowid DESC LIMIT 200",
      ).all(channel.id) as PodcastEpisodeRow[];
      const episodesHtml = episodes.length ? `<ul class="jobs">${episodes.map((ep) => {
        const token = ep.stream_id && deps.issueStreamToken ? "?token=" + encodeURIComponent(deps.issueStreamToken(memberId, ep.stream_id)) : "";
        const audio = ep.stream_id ? ` <audio controls preload="none" data-track-id="${esc(ep.stream_id)}" src="/share/library/stream/${esc(ep.stream_id)}${token}"></audio>` : "";
        const actions = ep.stream_id
          ? `<form method="post" action="/share/podcasts/episode/${esc(ep.id)}/delete" class="inline"><button type="submit">音源を削除</button></form>`
          : `<form method="post" action="/share/podcasts/episode/${esc(ep.id)}/download" class="inline"><button type="submit">再生用に取り込む</button></form>`;
        const meta = [ep.published_at ? formatDateTime(ep.published_at) : "", durationLabel(ep.duration_sec), ep.status].filter(Boolean).join(" ・ ");
        return `<li><strong>${esc(ep.title)}</strong> <span class="hint">${esc(meta)}</span>${audio} <span class="hint">${esc(ep.enclosure_url)}</span> ${actions}</li>`;
      }).join("")}</ul>` : '<p class="hint">エピソードはありません。</p>';
      return `<section><h2>${esc(channel.title)}</h2>
<p class="hint">${esc(channel.url)} ｜ 状態: ${esc(channel.status)}${channel.error_message ? ` ｜ ${esc(channel.error_message)}` : ""}</p>
${channel.description ? `<p>${esc(channel.description)}</p>` : ""}
<form method="post" action="/share/podcasts/${esc(channel.id)}/delete" class="inline"><button type="submit">フィードを削除</button></form>
${episodesHtml}</section>`;
    }).join("") : '<p class="hint">Podcastフィードはまだありません。</p>';
    return page("Podcast", `
<p>ログイン中: <strong>${esc(username)}</strong> ｜ <a href="/share/library">ライブラリ</a> ｜ <a href="/share/favorites">お気に入り</a></p>
${msg ? `<p class="msg">${esc(msg)}</p>` : ""}
<form method="post" action="/share/podcasts/add">
  <label>RSS / Atom フィード URL<input name="url" type="url" maxlength="2048" required></label>
  <button type="submit">フィードを追加</button>
</form>
<form method="post" action="/share/podcasts/refresh"><button type="submit">全フィードを更新</button></form>
${channelHtml}`);
  };

  app.get("/share/podcasts", authed(current, (c, member) => {
    const error = c.req.query("error");
    const notice = c.req.query("added") === "1" ? "Podcastフィードを追加しました。" : c.req.query("refreshed") === "1" ? "Podcastフィードを更新しました。" : "";
    return c.html(renderPage(member.id, member.username, error ? `エラー: ${error.slice(0, 240)}` : notice));
  }));

  app.post("/share/podcasts/add", authed(current, async (c, member) => {
    const form = await c.req.parseBody();
    const url = String(form.url ?? "").trim();
    if (!url || url.length > 2048) return c.redirect("/share/podcasts?error=" + encodeURIComponent("URLが不正です"), 303);
    try {
      const result = await syncPodcastFeed(deps.db, member.id, url);
      deps.audit?.(member.id, "podcast.add", result.channelId);
      return c.redirect("/share/podcasts?added=1", 303);
    } catch (err) {
      return c.redirect("/share/podcasts?error=" + encodeURIComponent(err instanceof Error ? err.message.slice(0, 200) : "フィードを追加できませんでした"), 303);
    }
  }));

  app.post("/share/podcasts/refresh", authed(current, async (c, member) => {
    await refreshPodcastChannels(deps.db, member.id);
    deps.audit?.(member.id, "podcast.refresh", null);
    return c.redirect("/share/podcasts?refreshed=1", 303);
  }));

  app.post("/share/podcasts/:id/delete", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const row = deps.db.prepare("SELECT id FROM podcast_channels WHERE id = ? AND member_id = ?").get(id, member.id) as { id: string } | undefined;
    if (!row) return c.html(renderPage(member.id, member.username, "フィードが見つかりませんでした。"), 404);
    const episodes = deps.db.prepare("SELECT stream_id FROM podcast_episodes WHERE channel_id = ?").all(id) as { stream_id: string | null }[];
    for (const ep of episodes) {
      if (ep.stream_id && deps.deleteTrack) await deps.deleteTrack(member.id, ep.stream_id).catch(() => {});
    }
    deps.db.prepare("DELETE FROM podcast_episodes WHERE channel_id = ?").run(id);
    deps.db.prepare("DELETE FROM podcast_channels WHERE id = ? AND member_id = ?").run(id, member.id);
    deps.audit?.(member.id, "podcast.delete", id);
    return c.redirect("/share/podcasts", 303);
  }));

  app.post("/share/podcasts/episode/:id/download", authed(current, async (c, member) => {
    const result = await downloadPodcastEpisode(deps.db, member.id, c.req.param("id")!, deps.ingestPodcast);
    if (!result.ok) return c.redirect("/share/podcasts?error=" + encodeURIComponent(result.error.slice(0, 200)), 303);
    deps.audit?.(member.id, "podcast.download", result.trackId);
    return c.redirect("/share/podcasts", 303);
  }));

  app.post("/share/podcasts/episode/:id/delete", authed(current, async (c, member) => {
    const id = c.req.param("id")!;
    const row = deps.db.prepare(
      "SELECT e.id, e.stream_id FROM podcast_episodes e JOIN podcast_channels c ON c.id = e.channel_id WHERE e.id = ? AND c.member_id = ?",
    ).get(id, member.id) as { id: string; stream_id: string | null } | undefined;
    if (!row) return c.html(renderPage(member.id, member.username, "エピソードが見つかりませんでした。"), 404);
    if (row.stream_id && deps.deleteTrack) await deps.deleteTrack(member.id, row.stream_id).catch(() => {});
    deps.db.prepare("UPDATE podcast_episodes SET stream_id = NULL, status = 'new', updated_at = ? WHERE id = ?").run(new Date().toISOString(), id);
    deps.audit?.(member.id, "podcast.episode_delete", id);
    return c.redirect("/share/podcasts", 303);
  }));
}