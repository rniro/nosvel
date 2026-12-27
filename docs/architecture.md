# アーキテクチャ概要

## 目的と全体像

Nosvel は自己ホスト型の個人向け音楽コミュニティである。メンバーは音楽メタデータ、プレイリスト、フレンド情報を Web ポータルで共有するが、音源ファイルはメンバー間で直接共有しない。

- 公開ポータル: `https://nosvel.example.com`
- Navidrome: `https://nosvel.example.com/music`（認証用。音源カタログはB2正本へ移行済みで空）
- 主導線: Web ポータル
- 音源ストリーム: 認証済みセッションと5分有効の署名トークン
- 管理画面: なし。運用操作はSSH、SQLite、CLIで行う
- UI: 日本語のみ

公開ポータルは edge 上の Docker Compose で運用する。公開エッジの nginx が TLS を終端し、127.0.0.1:8081 の app と 127.0.0.1:4533 の Navidrome（認証用）に直接転送する。

## コンポーネント

### Compose サービス

| サービス | 役割 |
|---|---|
| `music-community-app-1` | Hono/Node.js ポータル、API、認証、ジョブ、B2音源・キャッシュ配信 |
| `music-community-processor-1` | アップロード音源の検査・beets処理・ファイル保存 |
| `music-community-navidrome-1` | 認証アカウント基盤（`/music`は認証付きだが曲カタログは空） |
| `music-community-simplex-1` | SimpleX 連携と通知 |

Compose 定義は `infra/compose/docker-compose.yml` にある。app と processor は軽量化した同一イメージ `music-community-app:latest` を共用する。

- app は uid 1012:gid 1003、非 root、`no-new-privileges`
- processor は uid 1013:gid 1003、非 root、読み取り専用 rootfs、`no-new-privileges`
- Navidrome は `/srv/music` を読み取り専用でマウント（旧ライブラリ互換。現在カタログなし）
- processor は `/uploads` を読み取り専用、`/processed` を読み書き可、`/music` は旧構成互換で読み書き可、`/tmp/work` を tmpfsでマウント
- app は `/processed` をprocessorと共有する
- processor のポートは公開しない

### app

`app/src/index.ts` は `application.ts` を読み込む起動エントリで、`app/src/application.ts` が Composition Root として依存関係、DB、Navidrome、SimpleX、ダウンロード・アップロードワーカー、ポータルを配線する。

- `app/src/portal.ts`: Honoルーティング、Origin/CSRF検査、CSP
- `app/src/portal/`: 公開ページ、認証、アカウント、曲追加、ライブラリ、プレイリスト、静的アセット
- `app/src/schema.ts`: SQLiteスキーマと起動時移行
- `app/src/downloadJobs.ts`: ダウンロードジョブ、失敗曲再試行、通知
- `app/src/uploadJobs.ts`: アップロードジョブ
- `app/src/memberUploads.ts`: 会員向けアップロード保存、ストリーミング検証、失敗時フォールバック保存
- `app/src/memberMedia.ts`: 会員メディアのルート・ライブラリ・曲検索・容量計算
- `app/src/memberLibrary.ts`: 旧Navidrome会員ライブラリのアルバム・曲・歌詞・ストリーム・削除
- `app/src/cloudLibrary.ts`: B2正本のライブラリ、LRUキャッシュRange配信、処理済み音源と退避ファイルのB2取り込み、会員データ削除
- `app/src/objectStorage.ts`: B2 S3 APIクライアント、AES-256-GCM暗号化、SHA-256検証
- `app/src/libraryCatalog.ts`: `library_tracks` と `track_cache` のメタデータ・所有権・容量計算
- `app/src/trackCache.ts`: ローカルLRUキャッシュ、同時取得の重複防止、容量超過退避
- `app/src/memberAccount.ts`: 会員アカウント削除とアバター保存
- `app/src/memberRegistration.ts`: 新規会員登録とストレージ割当の配線
- `app/src/navidromeScan.ts`: Navidromeスキャンと再試行管理
- `app/src/notifications.ts`: メンバー向け通知保存、Web Push送信、任意のSimpleX通知
- `app/src/mediaWorkers.ts`: ダウンロード・アップロードワーカーの依存配線
- `app/src/lifecycle.ts`: 管理者アラート、プロセス例外処理、バックグラウンド起動順序
- `app/src/bootstrap.ts`: 設定・DB・NaviDrome・SimpleX・アラート・GeoIPの起動基盤
- `app/src/simplex/runtime.ts`: Botコンテキスト生成、SimpleXメッセージ処理、再接続・Bot設定
- `app/src/queue.ts`: 共通直列キュー
- `app/src/portal/deps.ts`: ポータル依存境界の型定義
- `app/src/portal/wiring.ts`: ポータル向け依存アダプタの生成
- `app/src/portal/push.ts`: Web Push公開鍵、購読登録、通知必須ゲート、通知一覧
- `app/src/portal/register.ts`: Web参加登録フォーム
- `app/src/portal/subsonic.ts`: Subsonic互換API（Navic等のクライアント向け）。認証はNavidromeのSubsonic pingへ委譲し、曲データとストリームはB2正本・キャッシュから返す
- `app/src/podcasts.ts`: Podcast RSS取得・解析、SSRF対策付きHTTP取得
- `app/src/webPush.ts`: VAPID設定、購読管理、Web Push送信、失効購読削除
- `app/src/webRegistration.ts`: Web参加登録（Navidrome作成、容量割当、通知購読必須）
- `app/src/pipeline.ts`: 音源処理と processor連携
- `app/src/mediaProcessor.ts`: processor HTTPクライアント
- `app/src/streamToken.ts`: 5分有効のストリーム署名トークン
- `app/src/navidrome.ts`: Navidrome Admin/Subsonic連携

### processor

`app/scripts/processor_server.py` がHTTPサーバーとして起動する。app は `MEDIA_PROCESSOR_URL=http://processor:8090` でアップロード処理を依頼する。

- `app/scripts/process.py`: ffprobe、beets、mutagen、ffmpeg、ジャケット、歌詞処理
- `app/config/beets.yaml`: beets設定
- アップロード上限は100MB
- マジックバイトと `ffprobe`で検証
- 処理失敗時は元ファイル保存のフォールバックを使う場合がある

### データ

- app DB: `/data/app.db`
- アバター: app DBディレクトリ配下の `avatars`
- ステージング: `/data/uploads`
- 音源: B2オブジェクト（正本）。`/srv/music/member/<uuid>/music` は旧ローカルファイル削除済み（空ディレクトリのみ）。`library_tracks` には日付・ジャンル・曲番号・ディスク番号・ビットレート・サンプルレート・チャンネル数を保持する
- 処理済み共有ディレクトリ: `/processed`（ホストは `./data/app/processed`）
- キャッシュ: `MUSIC_CACHE_DIR`（既定 `/data/cache`、既定容量700MB）
- B2正本メタデータ: app DBの `library_tracks`（`object_key` / `size_bytes` / `sha256` / 論理削除）と `track_cache`
- 音源のB2保存形式: `NSV1` + IV + GCMタグ + AES-256-GCM暗号文。取得時にSHA-256検証
- Navidrome設定とDB: Compose配下の `data/navidrome`（認証ユーザーのみ。`media_file`は0件）

## 通知と参加登録

- 参加はWeb參加登録リンク（招待コード・単回・期限付き）を主経路とする
- 登録時とログイン後にWeb Push購読を必須とし、未購読の会員は主要機能を利用できない
- Web PushのVAPID秘密鍵は環境変数で管理し、Gitに保存しない
- 通知はアプリ内通知センターへ必ず保存し、Web Push送信に失敗しても記録を残す
- SimpleX連携は登録後マイページから任意で設定する

## 音源処理

ダウンロードとアップロードは共通の直列キューモデルを使う。ダウンロードは全メンバー共通のキューで、実行中の曲が完了してから残りを停止するキャンセル方式を採用する。

- YouTube取得は yt-dlp worker経由
- YouTube取得は `ENABLE_YOUTUBE_DOWNLOAD=0`で無効化可能
- ダウンロード処理は現状appコンテナ側で行う
- アップロード処理は processorへ分離済み
- B2正本モードでは processor の出力先を `PROCESSOR_OUTPUT_ROOT=/processed` にし、appがB2へ暗号化アップロードして `library_tracks` を作成する。失敗時は元のステージ済みファイルをB2へ退避保存する
- B2正本モードは本番で稼働中（2026-12-26切替）。B2の6変数が未設定の場合のみ従来のNavidrome・ローカル正本で動作する
- beetsは主アーティスト単位でアルバムをまとめる
- beetsのメタデータ補完はMusicBrainz・AcoustID指紋(chroma)・fromfilename・fetchart/embedartを使用する
- バージョン違いはアルバム名・グループに反映する
- アートワークは beets→iTunes→YouTubeサムネイルの順でfallback
- メタデータ補完にiTunes Search APIを使用

## 認証と共有

- セッションは署名付きCookieとCSRF相当のOrigin/Fetch-Site検査で保護
- HTMLレスポンスには厳格なCSPを付与
- パスキー、パスワード、パスワード再設定を提供
- Navidrome管理APIで認証ユーザーを作成・更新する
- 音源の検索・再生はapp DBとB2キャッシュから行い、Navidromeの音楽カタログは使わない
- プレイリストとフレンドはapp DBに保存
- `/share/library`はメンバーのライブラリだけを検索
- 曲ストリームURLは短命の署名トークンで保護
- Navic等のSubsonicクライアントは `/music/rest/*` を利用する。`u/t/s`（または`p`）をNavidromeの `/rest/ping` で検証し、`library_tracks` をメンバーIDで絞って返す。`stream` はB2キャッシュのRange配信を使う
- Subsonic互換APIはアルバム一覧・アルバム・曲・アーティスト・検索・ジャンル・歌詞（LRC同期タイムスタンプ対応）・ストリーム・カバーアート・プレイリスト・星評価・評価・再生履歴・ブックマーク・再生キュー・再生位置・ラジオ局・共有リンク（メタデータのみ）・パスワード変更・トランスコード配信に対応する。既存のNavidrome接続タイプのNavic向けに `/music/api/album`・`/music/api/song`・`/music/api/artist`・`/music/api/genre`・`/music/api/playlist` のネイティブAPI互換も提供し、認証トークンはNavidromeの `/api/user/<uid>` で検証する。カバーアートはB2キャッシュからffmpegで埋め込み画像を抽出しメモリにキャッシュする。星評価は`subsonic_stars`、評価は`subsonic_ratings`、再生履歴は`subsonic_play_history`に会員ごとに保存する

Navidromeの管理者アカウントは認証管理用。一般メンバーの音源アクセスはapp側の`memberId`検査とB2オブジェクトキーで分離する。Navidromeの通常ユーザーは本人の旧ライブラリにだけ割り当てられているが、現在そのカタログは空。

## 公開エッジとネットワーク

edge がアプリ実行・公開側の nginx リバースプロキシ・TLS終端を担当する。app と Navidrome はホストの loopback のみで待ち受ける。

- 外部公開の主経路はポータル。Navidrome `/music` は認証付きで残るが曲カタログは空
- app と Navidrome は edge の loopback から公開エッジへ転送
- Navidromeは認証付きで `/music` を提供するが、曲カタログは空。`/music/rest/` はnginxからappへ転送する
- processorはcomposeネットワーク内だけで待ち受ける
- SMB/SFTPや直接ファイル共有の公開経路は存在しない

## セキュリティと運用境界

- 移行前後で秘密情報をGitやドキュメントに保存しない
- CSPと静的アセット配信を維持し、インラインスクリプトを追加しない
- 管理操作はSSH、DB、CLIで行う
- 本番変更時はテスト、バックアップ、単独デプロイ、ヘルス確認を行う
- app、インフラ、processorの同時ビルドは行わない
- DB変更や破壊的削除は明示的な確認とバックアップを前提にする
- 音源ファイルはバックアップ対象外
- B2バックアップはDB中心で運用する

## コンポーネントとライセンス

- アプリのソースコード（app、infra、processorスクリプト）はMITで公開する
- 実行イメージはDebian bookwormのNode.jsイメージにDebian提供のFFmpeg 5.1.9、Pythonパッケージ、pnpm依存を同梱する。イメージはサーバー内部運用のみで、公開配布しない
- Debian FFmpegは`--enable-gpl`を含むビルドのためGPL-2.0-or-laterとして扱う。対応ソースの入手先と主な依存ライセンスは`/share/credits`と`THIRD_PARTY_NOTICES.md`に記載する
- Navidrome (GPL-3.0)、SimpleX (AGPL-3.0)、yt-dlp (Unlicense)、beets (MIT)、web-push (MPL-2.0)などは別プロセスまたは別コンポーネントとして利用する
- 第三者ソフトウェアのライセンス条件は変更せず、再配布時はそれぞれの条件に従う

## Podcast・ユーザー管理・Jukebox

- PodcastはRSSフィードの登録・更新・削除、エピソード一覧、ダウンロードを提供する
- ダウンロードした音源は通常のB2正本へ取り込み、`stream` で再生する
- Podcast取得はhttp/httpsのみ、ローカル・プライベートIP拒否、リダイレクト3回・サイズ上限付き
- `getUsers`/`createUser`/`updateUser`/`deleteUser` は `ADMIN_MEMBER_IDS` に含まれる会員だけが利用できる
- Jukeboxはサーバー音声出力を持たないため、会員ごとの仮想キュー・再生状態のみ管理する

## 既知の制約

- 単一VPS、単一SQLite、単一プロセス構成で高可用性はない
- ダウンロード・アップロード・登録は直列処理
- ダウンロードキューの完全なメンバー間公平化は未実装
- 実行中ジョブの即時中断は未実装
- 重複整理は確認画面・手動選択が未実装
- メタデータやジャケットの手動編集は未実装
- バックアップ復元訓練は月次systemdタイマー（`music-restore-drill.timer`）で実行する
- Navidromeは認証基盤として残しており、登録時に空のNavidromeライブラリも作成される
- 旧 `/srv/music` ディレクトリとcomposeマウントは互換のため残るが音源ファイルは削除済み
