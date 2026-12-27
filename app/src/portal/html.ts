export const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

export function page(title: string, body: string): string {
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light"><link rel="icon" type="image/png" href="/share/assets/icon.png"><link rel="manifest" href="/share/manifest.webmanifest"><link rel="apple-touch-icon" href="/share/assets/icon-192.png"><meta name="theme-color" content="#f5f6f2"><meta name="apple-mobile-web-app-capable" content="yes"><meta name="apple-mobile-web-app-title" content="Nosvel"><title>${title}</title><link rel="stylesheet" href="/share/assets/portal.css"></head><body><a class="skip-link" href="#main">本文へスキップ</a><header class="site-header"><nav class="site-nav" aria-label="メインメニュー"><a href="/share"><img src="/share/assets/icon.png" alt="" width="28" height="25"><strong>Nosvel</strong> <span class="badge">Beta</span></a><div class="nav-links"><a href="/share">トップ</a><a href="/share/join">新規参加</a><a href="/share/mypage">マイページ</a><a href="/share/add">曲を追加</a><a href="/share/notifications">通知</a><a href="/share/library">ライブラリ</a><a href="/share/favorites">お気に入り</a><a href="/share/lists">プレイリスト</a><a href="/share/shares">共有</a><a href="/share/podcasts">Podcast</a><a href="/share/troubleshooting">トラブル</a><a href="/share/about">案内</a></div></nav></header><main id="main"><h1>${title}</h1>${body}</main><footer><div>Nosvel Music Community Server Beta</div><div class="footer-links"><a href="/share/about">使い方・Beta案内</a><a href="/share/status">サービス状態</a><a href="/share/troubleshooting">トラブルシューティング</a><a href="/share/credits">謝辞・使用OSS</a><a href="/share/terms">利用規約</a><a href="/share/privacy">プライバシーポリシー</a></div></footer><script src="/share/assets/portal.js"></script></body></html>`;
}

export function formatBytes(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1 ? `${gb.toFixed(2)}GB` : `${Math.max(0, Math.round(bytes / 1024 ** 2))}MB`;
}

export function formatUptime(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  return d > 0 ? `${d}日${h}時間${m}分` : `${h}時間${m}分`;
}

export const formatDateTime = (iso: string) => {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
    return d.toLocaleString("ja-JP", {
      timeZone: "Asia/Tokyo",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  };
