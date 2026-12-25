# Nosvel Music Community Server

個人向けの音楽ロッカー（Music Locker）をセルフホストするための OSS サーバーです。ユーザーごとに独立したストレージと Navidrome ライブラリを持ち、Web ポータルからアップロード・検索・再生・プレイリスト管理を行えます。SimpleX Chat bot は通知専用として連携します。

## 主な機能

- ユーザーごとに独立したストレージと Navidrome ライブラリ（他ユーザーの音源にはアクセス不可）
- Web ポータル: アップロード、YouTube 検索・追加、歌詞・試聴・曲詳細、ライブラリ検索
- フレンド（メタデータのみ共有）、プレイリスト、フィードバック、お知らせ
- パスワード認証、パスキー（WebAuthn）、パスワード再設定
- SimpleX Chat による通知・参加・ログイン連携
- Navidrome の Web UI / Subsonic アプリでの再生（認証あり）
- 逆 SSH トンネルによる公開エッジ構成、ダウンロードワーカー、暗号化バックアップ例
- 利用規約・プライバシーポリシー、監査ログ、レート制限

## 構成

- **app**: Node.js 24 + TypeScript + Hono + SQLite
- **Navidrome**: 音源のスキャン・再生
- **SimpleX Chat CLI**: 通知・参加・ログイン連携
- **Python worker**: yt-dlp、beets、syncedlyrics などによる音源処理
- **edge nginx**: TLS 終端、逆プロキシ、レート制限
- **reverse SSH tunnel**: 公開エッジからプライベート VM の loopback サービスへ接続

詳細は [docs/architecture.md](docs/architecture.md)、運用例は [docs/runbook.md](docs/runbook.md) を参照してください。`infra/` の設定は参考構成であり、ホスト名・ユーザー名・ドメイン・バケット名などは環境に合わせて変更してください。

## 必要環境

- Node.js 24 以上、pnpm
- Python 3.12 以上、ffmpeg（Docker イメージでは導入済み）
- Docker / Docker Compose
- Navidrome、SimpleX Chat CLI
- 任意: nginx、OpenSSH、rclone、GPG、systemd

## クイックスタート

```bash
cd app
pnpm install --frozen-lockfile
pnpm test
pnpm build
```

`.env.example` を参考に `.env` を作成し、Docker Compose で起動します。

```bash
cp .env.example .env
# .env を編集（秘密情報はリポジトリへ入れない）
cd app && pnpm build
cd ..
docker compose -f infra/compose/docker-compose.yml up -d --build
```

## 設定

主要な環境変数は [.env.example](.env.example) にあります。

- `NAVIDROME_URL` / `NAVIDROME_ADMIN_USER` / `NAVIDROME_ADMIN_PASSWORD`
- `SESSION_SECRET` / `ALTCHA_HMAC_KEY`
- `ADMIN_MEMBER_IDS`（管理者メンバーID、カンマ区切り）
- `PUBLIC_URL` / `ENABLE_YOUTUBE_DOWNLOAD` / `DOWNLOAD_MAX_BYTES`
- `OPERATOR_NAME` / `OPERATOR_CONTACT`（規約・ポリシー表示）
- `MAX_MEMBERS`（0 で無制限）、`INVITE_COOLDOWN_MS`（0 でクールダウンなし）
- `SIMPLEX_WS_URL` / `ADMIN_SIMPLEX_CONTACTS`
- `DOWNLOAD_WORKER_URL` / `DOWNLOAD_WORKER_TOKEN`

秘密情報は Git にコミットせず、本番の `.env` は権限 600 で管理してください。

## 注意事項

- 外部サービス（YouTube 等）からの音源取得機能は、各サービスの利用規約・著作権法を確認し、適法な範囲で利用してください。利用規約・免責はポータル内の `/share/terms` に記載しています。
- 公開サービスとして運営する場合は、利用規約・プライバシーポリシー・権利侵害の削除窓口を整備し、必要に応じて法律専門家へ確認してください。
- Python 依存やベースイメージはバージョン・ダイジェストで固定しています。

## テスト

```bash
cd app
pnpm test
pnpm build
```

## ライセンス

[MIT License](LICENSE)

## コントリビューション

[CONTRIBUTING.md](CONTRIBUTING.md) を参照してください。脆弱性は [SECURITY.md](SECURITY.md) に従って報告してください。
