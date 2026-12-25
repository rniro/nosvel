import type { Hono } from "hono";
import { statfsSync } from "node:fs";
import { cpus, freemem, loadavg, totalmem, uptime } from "node:os";
import QRCode from "qrcode";
import { announcementHtml } from "../extras.js";
import { createShortLink, findShortLink } from "../invites.js";
import { isLang } from "../i18n.js";
import { page, esc, formatBytes, formatUptime } from "./html.js";
import type { PortalContext } from "./context.js";

export function registerPages(app: Hono, ctx: PortalContext): void {
  const { deps, verifyAltchaOnce } = ctx;

  app.get("/share/lang/:code", (c) => {
    const code = c.req.param("code");
    if (!isLang(code)) return c.redirect("/share", 303);
    const rawNext = c.req.query("next") ?? "/share";
    const next = /^\/share(?:[\/?#]|$)/.test(rawNext) && !/[\r\n\0\\]/.test(rawNext) ? rawNext : "/share";
    c.header("set-cookie", `mc_lang=${code}; Path=/share; Max-Age=31536000; SameSite=Lax; Secure`);
    return c.redirect(next, 303);
  });

  app.get("/share/status", (c) => {
    const count = (deps.db.prepare("SELECT COUNT(*) AS n FROM members WHERE status = 'active'").get() as { n: number }).n;
    let diskTotal = 0;
    let diskFree = 0;
    try {
      const st = statfsSync("/music");
      diskTotal = Number(st.blocks) * Number(st.bsize);
      diskFree = Number(st.bavail) * Number(st.bsize);
    } catch {
      // filesystem stats unavailable
    }
    const totalMem = totalmem();
    const freeMem = freemem();
    const loads = loadavg();
    const cpuCount = cpus().length;
    const up = uptime();
    return c.html(page("サービス状態", `
<p>アプリ: 正常</p>
<h2>残りリソース</h2>
<ul>
<li>メンバー数: ${Number(count)}</li>
<li>ストレージ: 空き ${formatBytes(diskFree)} / 合計 ${formatBytes(diskTotal)}</li>
<li>メモリ: 空き ${formatBytes(freeMem)} / 合計 ${formatBytes(totalMem)}</li>
<li>CPU 負荷: ${loads.map((n) => n.toFixed(2)).join(" / ")}（${cpuCount} コア）</li>
<li>稼働時間: ${formatUptime(up)}</li>
</ul>`));
  });

  app.get("/share/health", (c) => {
    const row = deps.db.prepare("SELECT COUNT(*) AS n FROM members WHERE status = 'active'").get() as { n: number };
    return c.json({ ok: true, members: Number(row.n) });
  });

  app.get("/share", (c) =>
    c.html(page("Nosvel Music Community Server", `
<p class="msg"><strong>Nosvel Beta 公開中</strong>：基本機能は本番と同じように運用しています。機能改善を続けています。</p>
<p>メンバー限定の音楽コミュニティ「Nosvel」です。カタログは全員で共有し、音源は各自の領域で管理します。</p>
<p>曲の検索・追加、試聴、ライブラリ検索、プロフィール、フレンド限定のリスト共有をWebで利用できます。</p>
<h2>まずはここから</h2>
<ul>
<li><a href="/share/about">Nosvel Betaの使い方・説明を読む</a></li>
<li>曲を探す: 下の検索で「曲 / アーティスト / アルバム」を選んで検索</li>
<li>自分の曲を探す: <a href="/share/library">ライブラリ検索</a></li>
<li>プロフィール・フレンド: <a href="/share/mypage">マイページ</a>から設定</li>
</ul>
${announcementHtml(deps.db)}
<h2>検索</h2>
<form method="get" action="/share/add">
  <label>曲・アーティスト・アルバムを検索<select name="type"><option value="song">曲</option><option value="artist">アーティスト</option><option value="album">アルバム</option></select><input name="q" required></label>
  <button type="submit">検索</button>
</form>
<p><a href="/share/library">ライブラリを検索</a></p>
<h2>使い方</h2>
<ul>
<li>曲の追加: Web の<a href="/share/add">曲を追加ページ</a>から行います</li>
<li><img src="/share/assets/simplex-chat.png" alt="" width="24" height="32"> SimpleX Bot: 通知・ログインリンク専用（操作はWebで）</li>
</ul>
<h2>参加</h2>
<p>参加リンクは <a href="/share/join">新規参加ページ</a> から発行できます。</p>
<h2>適法性・権利について</h2>
<p>本サービスは個人向けの音楽ロッカーとして運営しており、音源の公開・再配布・販売を目的としません。</p>
<p>音源の著作権その他の権利は各権利者に帰属します。参加者は、自分が適法に利用できる音源のみを追加してください。</p>
<p>権利者から削除の申し出があった場合は、確認後すみやかに削除します。連絡は SimpleX Chat で管理者までお願いします。</p>
<p><a href="/share/status">サービス状態・残りリソース</a></p>`)),
  );

  app.get("/share/about", (c) =>
    c.html(page("Nosvel Beta 案内", `
<p class="msg"><strong>Nosvel Beta</strong> として公開しています。基本機能は本番と同じように扱っていますが、改善・調整を継続しています。</p>
<h2>Nosvelでできること</h2>
<ul>
<li>曲・アーティスト・アルバムの検索と一括追加</li>
<li>検索結果や一覧での小型プレーヤー試聴</li>
<li>追加済みの自分のライブラリ検索</li>
<li>プロフィール（ひとこと）とフレンド申請</li>
<li>フレンド限定の追加曲一覧共有</li>
<li>Webでの音楽再生、音源のアップロード</li>
</ul>
<h2>曲を追加する</h2>
<ol>
<li>トップまたは<a href="/share/add">曲を追加ページ</a>で「曲 / アーティスト / アルバム」を選んで検索します。</li>
<li>曲の「試聴」で小型プレーヤーを再生して確認します。</li>
<li>1曲だけなら「この曲だけ追加」、複数ならチェックを付けて一括追加します。</li>
<li>アーティストやアルバムから追加する場合は候補を選び、一覧から「先頭20曲」「先頭50曲」「すべて選択」などで選択して追加します。</li>
<li>確認（CAPTCHA）を完了すると追加を受け付けます。完了はSimpleXへ通知されます。</li>
</ol>
<h2>ライブラリ検索</h2>
<p><a href="/share/library">ライブラリ検索</a>では、自分のライブラリにある曲を曲名・アーティスト・アルバムで検索できます。再生は曲詳細ページのプレーヤーから行えます。</p>
<h2>プロフィールとフレンド</h2>
<p>マイページでひとことを編集できます。ユーザー名でフレンド申請し、承認されるとお互いのプロフィールで追加曲一覧を閲覧できます。解除すると即座に非表示になります。</p>
<h2>SimpleX Chat Bot</h2>
<p>Botは<strong>通知専用</strong>です。新規登録、ログイン用リンク、曲追加完了、パスワードやユーザー名変更、エラー通知を送ります。メッセージを送っても返信はありません。操作はWebで行ってください。</p>
<h2>Beta版について</h2>
<ul>
<li>基本機能は通常運用と同じですが、UIや制限を随時調整します。</li>
<li>不具合や分からないことは、管理SimpleX連絡先または<a href="/share/troubleshooting">トラブルシューティング</a>を確認してください。</li>
<li>サービス状態は<a href="/share/status">サービス状態</a>で確認できます。</li>
<li>音源の権利と利用ルールは<a href="/share/credits">謝辞・適法性</a>を確認してください。</li>
</ul>
<h2>注意事項</h2>
<ul>
<li>追加できる動画はYouTubeの音楽関連URLのみです。非公開・削除済み・容量超過の動画は追加できません。</li>
<li>アーティスト一括はYouTube公式チャンネルの動画が対象で、全楽曲を保証しません。</li>
<li>アルバム一括はYouTube Musicのアルバム収録曲が対象です。</li>
<li>各メンバーの音源は割り当て容量の範囲で管理されます。</li>
</ul>`)),
  );

  app.get("/share/troubleshooting", (c) =>
    c.html(page("トラブルシューティング", `
<p>よくある問題と対処方法です。解決しない場合は SimpleX Chat で管理者へ連絡してください。</p>
<h2>ログインできない</h2>
<ul>
<li>ユーザー名とパスワードは Navidrome と同じです。ユーザー名はマイページで変更できます。</li>
<li>パスワードを忘れた場合は管理者へ連絡してください。</li>
</ul>
<h2>参加リンクが無効・期限切れ</h2>
<ul>
<li>参加リンクの有効期限は10分、1回限りです。新規参加ページから再発行してください。</li>
</ul>
<h2>曲が Navidrome に表示されない</h2>
<ul>
<li>曲の追加後は自動でスキャンされますが、反映まで時間がかかる場合があります。Navidrome は1時間ごとにもスキャンします。</li>
<li>Web の「追加できなかった曲」に失敗理由が表示されていないか確認してください。</li>
</ul>
<h2>容量不足・曲を削除したい</h2>
<ul>
<li>容量や曲の削除は管理者へ連絡してください。</li>
</ul>
<h2>YouTube の追加に失敗する</h2>
<ul>
<li>非公開・削除済み・地域制限の動画は追加できません。</li>
<li>Web の追加は単一動画とチャンネル（動画タブ）に対応しています。Shorts・ライブ・プレイリストは対象外です。</li>
<li>チャンネル一覧は最大1000曲まで取得します。確認画面で必要な曲だけ選んでください。</li>
</ul>
<h2>ジャケットや歌詞がない</h2>
<ul>
<li>ジャケット・同期歌詞は取得できる場合のみ自動で埋め込みます。見つからない場合は手動で追加できません。</li>
<li>歌詞は同名の <code>.lrc</code> ファイルとして保存されます。</li>
</ul>
<h2>SimpleX の通知が来ない</h2>
<ul>
<li>Bot をブロックしていないか確認してください。送信に失敗した通知は自動再送されます。</li>
<li>SimpleX Chat の接続状態を確認してください。Botは通知専用のため、メッセージへの返信はありません。</li>
</ul>
`)),
  );

  app.get("/share/join", (c) =>
    c.html(page("新規参加", `
<p><img src="/share/assets/simplex-chat.png" alt="" width="40" height="53"> 確認（CAPTCHA）を完了すると、SimpleX の参加リンクが発行されます。有効期限は 10 分・1 回限りです。</p>
<form id="join">
  <altcha-widget challenge="/share/api/altcha"></altcha-widget>
  <button type="submit">参加リンクを発行</button>
</form>
<p id="out" class="msg" hidden></p>
<section id="result" hidden>
  <h2>参加リンク</h2>
  <p><a id="link" href="#"></a></p>
  <p><button type="button" id="copy">リンクをコピー</button></p>
  <h3>短縮リンク（任意）</h3>
  <p><a id="shortLink" href="#"></a></p>
  <p><button type="button" id="copyShort">短縮リンクをコピー</button></p>
  <div id="qr"></div>
  <p class="hint">SimpleX Chat で開いてください。リンクは 10 分間有効で、1 回だけ使えます。短縮リンクを開くと SimpleX のリンクに転送されます。</p>
  <h2><img src="/share/assets/simplex-chat.png" alt="" width="32" height="42"> SimpleX Chat をまだ入れていない方</h2>
  <ul>
    <li><a href="https://apps.apple.com/app/simplex-chat/id1605771084" rel="noopener noreferrer">iPhone / iPad（App Store）</a></li>
    <li><a href="https://play.google.com/store/apps/details?id=chat.simplex.app" rel="noopener noreferrer">Android（Google Play）</a></li>
    <li><a href="https://f-droid.org/packages/chat.simplex.app/" rel="noopener noreferrer">Android（F-Droid）</a></li>
    <li><a href="https://simplex.chat/downloads/" rel="noopener noreferrer">PC（Windows / macOS / Linux）とその他</a></li>
  </ul>
</section>
<script type="module" src="/share/assets/altcha.js"></script>
`)),
  );


  app.get("/share/api/altcha", async (c) => c.json(await deps.altcha.challenge()));

  app.post("/share/api/invite", async (c) => {
    const ip = (c.req.header("x-real-ip") ?? c.req.header("x-forwarded-for")?.split(",")[0] ?? "").trim();
    const body = (await c.req.json().catch(() => ({}))) as { payload?: string };
    if (!(await verifyAltchaOnce(body.payload))) return c.json({ error: "確認に失敗しました。もう一度お試しください" }, 400);
    const g = deps.guard.check(ip);
    if (!g.ok) return c.json({ error: g.reason }, 429);
    if (!deps.issueInvite) return c.json({ error: "参加リンクの発行は現在準備中です" }, 503);
    let link: string | null;
    try {
      link = await deps.issueInvite(ip);
    } catch {
      link = null;
    }
    if (!link) return c.json({ error: "参加リンクを発行できませんでした" }, 502);
    let qr = "";
    try {
      qr = await QRCode.toString(link, { type: "svg", margin: 1, width: 260, errorCorrectionLevel: "L" });
    } catch {
      qr = "";
    }
    const short = createShortLink(deps.db, link);
    const shortLink = `${deps.publicUrl ?? ""}/share/i/${short.id}`;
    return c.json({ link, shortLink, qr });
  });

  app.get("/share/credits", (c) =>
    c.html(page("謝辞・使用OSS", `
<p>このサービスは次のオープンソースソフトウェアを使って運営しています。各ソフトウェアの著作権は各作者に帰属します。</p>
<h2>適法性・権利について</h2>
<p>本サービスは個人向けの音楽ロッカーとして運営しており、音源の公開・再配布・販売を目的としません。</p>
<p>音源の著作権その他の権利は各権利者に帰属します。参加者は、自分が適法に利用できる音源のみを追加してください。</p>
<p>権利者から削除の申し出があった場合は、確認後すみやかに削除します。連絡は SimpleX Chat で管理者までお願いします。</p>
<h2>音楽・配信</h2>
<ul>
<li><a href="https://www.navidrome.org/" rel="noopener noreferrer">Navidrome</a> — GPL-3.0</li>
<li><a href="https://simplex.chat/" rel="noopener noreferrer">SimpleX Chat</a> — AGPL-3.0</li>
<li><a href="https://github.com/yt-dlp/yt-dlp" rel="noopener noreferrer">yt-dlp</a> — Unlicense</li>
<li><a href="https://beets.io/" rel="noopener noreferrer">beets</a> — MIT</li>
<li><a href="https://pypi.org/project/syncedlyrics/" rel="noopener noreferrer">syncedlyrics</a> — MIT</li>
<li><a href="https://mutagen.readthedocs.io/" rel="noopener noreferrer">mutagen</a> — GPL-2.0-or-later</li>
<li><a href="https://python-pillow.org/" rel="noopener noreferrer">Pillow</a> — MIT-CMU</li>
<li><a href="https://ffmpeg.org/" rel="noopener noreferrer">FFmpeg</a> — LGPL-2.1-or-later / GPL（ビルド構成による）</li>
</ul>
<h2>Web・アプリ</h2>
<ul>
<li><a href="https://hono.dev/" rel="noopener noreferrer">Hono</a> / @hono/node-server — MIT</li>
<li><a href="https://altcha.org/" rel="noopener noreferrer">ALTCHA</a>（altcha / altcha-lib） — MIT</li>
<li><a href="https://github.com/soldair/node-qrcode" rel="noopener noreferrer">node-qrcode</a> — MIT</li>
<li><a href="https://github.com/websockets/ws" rel="noopener noreferrer">ws</a> — MIT</li>
<li><a href="https://nodejs.org/" rel="noopener noreferrer">Node.js</a> — MIT</li>
<li><a href="https://sqlite.org/" rel="noopener noreferrer">SQLite</a> — Public Domain</li>
</ul>
<h2>インフラ・データ</h2>
<ul>
<li><a href="https://nginx.org/" rel="noopener noreferrer">nginx</a> — BSD-2-Clause</li>
<li><a href="https://www.docker.com/" rel="noopener noreferrer">Docker / Docker Compose</a> — Apache-2.0</li>
<li><a href="https://www.openssh.com/" rel="noopener noreferrer">OpenSSH</a> — BSD</li>
<li><a href="https://www.typescriptlang.org/" rel="noopener noreferrer">TypeScript</a> — Apache-2.0</li>
<li><a href="https://vitest.dev/" rel="noopener noreferrer">Vitest</a> — MIT</li>
<li><a href="https://tsx.is/" rel="noopener noreferrer">tsx</a> — MIT</li>
<li><a href="https://db-ip.com/" rel="noopener noreferrer">DB-IP Lite</a>（IP Geolocation by DB-IP） — CC BY 4.0</li>
</ul>`)),
  );

  app.get("/share/i/:id", (c) => {
    const target = findShortLink(deps.db, c.req.param("id"));
    if (!target) {
      return c.html(page("参加リンク", `<p class="msg">参加リンクが無効か期限切れです。<a href="/share/join">新しく発行してください</a></p>`), 404);
    }
    return c.redirect(target, 302);
  });
}
