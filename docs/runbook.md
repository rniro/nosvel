# 運用手順書

## 対象構成

- 公開ポータル: `https://nosvel.example.com`
- Navidrome: `https://nosvel.example.com/music`（認証用。音源カタログなし）
- 音源正本: B2 `your-b2-remote:your-bucket`（アプリ暗号化）。ローカルキャッシュ上限700MB
- ヘルス: `https://nosvel.example.com/share/health`
- サーバーリポジトリ: `/opt/music-community`
- Compose: `/opt/music-community/infra/compose/docker-compose.yml`
- Mac側作業ディレクトリ: `/Users/user/music-community`

edgeへ直接SSH接続する。

```bash
ssh edge
```

## 接続と状態確認

```bash
curl -fsS -m 10 https://nosvel.example.com/share/health
curl -fsS -m 10 -o /dev/null -D - https://nosvel.example.com/share
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://nosvel.example.com/share/add
curl -sS -m 10 -o /dev/null -w '%{http_code}\n' https://nosvel.example.com/share/lang/zh
```

期待値:

- health: `{"ok":true,"members":4}`
- `/share`: 200
- 未ログイン `/share/add`: 303
- `/share/lang/zh`: 404

コンテナ状態:

```bash
ssh edge 'cd /opt/music-community && sudo docker compose -f infra/compose/docker-compose.yml ps'
ssh edge "sudo docker ps --format '{{.Names}} {{.Status}}' | grep music-community"
```

ログ確認:

```bash
ssh edge 'cd /opt/music-community && sudo docker compose -f infra/compose/docker-compose.yml logs --tail=100 app processor navidrome simplex'
```

## ローカルテストとビルド

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:/opt/homebrew/bin:$PATH"
cd /Users/user/music-community/app
pnpm test
pnpm build
```

テスト数やビルド結果は変更前後で確認し、失敗時は本番操作へ進まない。

## appデプロイ

変更前にDBと設定のバックアップを取得する。デプロイとDockerビルドは並行実行しない。

```bash
cd /Users/user/music-community
bash infra/scripts/deploy-app.sh
```

スクリプトはローカルテスト・ビルド、edgeへの`app/`転送、単一イメージのビルド、app/processorコンテナの再作成、health確認を行う。

デプロイ後:

```bash
curl -fsS -m 10 https://nosvel.example.com/share/health
ssh edge "sudo docker ps --format '{{.Names}} {{.Status}}' | grep music-community"
```

異常時は現行イメージへ戻す前にログとhealthを確認する。

## processorデプロイ

processorのみ更新する場合は、appと並行でビルドしない。

```bash
ssh edge 'bash -s' <<'EOF'
set -e
cd /opt/music-community
sudo docker build --build-arg NOSVEL_CACHEBUST=$(date +%s) -t music-community-app:latest /opt/music-community/app
sudo docker compose -f infra/compose/docker-compose.yml up -d --no-deps app processor
sleep 8
sudo docker ps --format '{{.Names}} {{.Status}}' | grep music-community
EOF
```

確認:

```bash
ssh edge "sudo docker inspect --format '{{json .State.Health}}' music-community-processor-1"
curl -fsS -m 10 https://nosvel.example.com/share/health
```

## 環境設定

本番の環境変数はedgeの `/opt/music-community/.env` に置く。秘密情報はGitやドキュメントへ保存しない。

主な設定:

- `NAVIDROME_URL`
- `NAVIDROME_ADMIN_USER`
- `NAVIDROME_ADMIN_PASSWORD`
- `NAVIDROME_PUBLIC_URL`
- `PUBLIC_URL`
- `SIMPLEX_WS_URL`
- `SIMPLEX_GROUP_ID`
- `SIMPLEX_DISPLAY_NAME`
- `ADMIN_SIMPLEX_CONTACTS`
- `DB_PATH`
- `MEMBER_MUSIC_ROOT`
- `UPLOAD_STAGE_DIR`
- `SESSION_SECRET`
- `WEB_PUSH_PUBLIC_KEY`
- `WEB_PUSH_PRIVATE_KEY`
- `WEB_PUSH_SUBJECT`（例: `mailto:...`）
- `ALTCHA_HMAC_KEY`
- `MAX_MEMBERS`
- `INVITE_COOLDOWN_MS`
- `NOTIFICATION_RETRY_MS`
- `ENABLE_YOUTUBE_DOWNLOAD`
- `MEDIA_PROCESSOR_URL`
- `B2_S3_ENDPOINT` / `B2_S3_REGION` / `B2_S3_BUCKET` / `B2_S3_ACCESS_KEY_ID` / `B2_S3_SECRET_ACCESS_KEY`
- `MUSIC_ENCRYPTION_KEY`（AES-256-GCM用の32バイトbase64。秘密情報）
- `MUSIC_CACHE_DIR`（既定 `/data/cache`）
- `MUSIC_CACHE_MAX_BYTES`（既定 700MB。edgeの空き容量に合わせて調整）
- `PROCESSED_DIR`（既定 `/processed`）
- `PROCESSOR_OUTPUT_ROOT`（processor用。クラウド正本時は `/processed`、未設定時は従来の `/music/member`）

B2の6変数は全部設定された場合だけクラウド正本モードになる。一部だけ設定すると起動エラーになる。秘密情報はGitやドキュメントへ保存しない。

現在のB2正本モードは本番で稼働中（2026-12-26切替）。processor と app が `./data/app/processed:/processed` を共有し、processor は `/processed/<jobId>` へ出力する。app はB2へ暗号化保存して `library_tracks` を作成し、処理済み一時ファイルを削除する。旧 `/srv/music` の音源ファイルは移行・検証後に削除済みで、空ディレクトリのみ残る。

切替手順の注意:
- composeの `PROCESSOR_OUTPUT_ROOT=/processed` とB2設定は同時に反映する（先行反映すると旧構成のアップロードが壊れる）
- ホストの `./data/app/processed` は `1013:1003`・`2770` で作成する。appは `1012:1003`、processorは `1013:1003` で、同じグループ権限で読み書き・削除する
- `MUSIC_CACHE_DIR` は app の `/data/cache`（ホスト `./data/app/cache`）に置く。容量は空きディスクに合わせて `MUSIC_CACHE_MAX_BYTES` で制限する

`MUSIC_ENCRYPTION_KEY` を失うとB2上の音源を復号できない。DBバックアップと別に安全な場所へ保管する。

### 既存音源のB2移行

既存の `/srv/music/member/<memberId>/music` の音源をB2と `library_tracks` へ移行する。元ファイルは削除せずコピーする。移行IDはメンバーIDと元ファイル相対パスから決定的に作るため、再実行時は既存行をスキップする。

1. 先にDBバックアップを取得する。
2. B2の6変数を `.env` に設定し、新イメージをビルドする（appはまだ再作成しない）。
3. 旧appを動かしたまま、ワンオフコンテナでドライランする。`.env` はコンテナ作成時のみ読まれるため、旧appには影響しない。
   ```bash
   ssh edge 'cd /opt/music-community && sudo docker run --rm --env-file .env -v /opt/music-community/infra/compose/data/app:/data -v /srv/music:/music:ro music-community-app:latest node /app/scripts/migrate-to-cloud.mjs --dry-run'
   ```
4. 件数・合計バイト・エラー0を確認し、`--dry-run` を外して実行する。エラーがある場合は再実行できる。
5. 移行件数と `SELECT member_id, COUNT(*), SUM(size_bytes) FROM library_tracks WHERE deleted_at IS NULL GROUP BY member_id` を確認してから、app/composeを切り替える。
6. 切替後も `/srv/music` は再生・削除・クォータ確認が終わるまで残す。削除前にバックアップを取得する。

2026-12-26の実施結果: 43曲・170,245,024 bytesを移行し、エラー0。全43曲をB2から復号してSHA-256照合し一致を確認した。

移行スクリプトは有効なメンバーのみ対象にし、削除済みメンバーのディレクトリは無視する。Navidromeのメタデータを取得できない場合は実行を中止する。

ソース既定値はメンバー上限20、招待クールダウン1時間。本番運用値は `.env`で上書きする。

## メンバー運用

### 登録

- `/share/join`で参加申し込みを開始
- 登録制限は `.env`とguardの設定で制御
- 登録はNavidromeユーザー・ライブラリ・app DBを更新
- 設定リンクは有効期限と一回限りの使用制限を持つ
- 参加はWeb登録を主経路とし、登録時にWeb Push購読を必須とする
- ログイン後もWeb Push購読がない場合は主要機能をロックし、`/share/push-required`で再購読を要求する
- VAPID鍵は変更すると既存購読に影響するため、一度発行した鍵を保持する
- SimpleXは任意連携・補助通知として扱う

登録処理は直列化する。複数リクエストを同時に処理しない。

### ログインとアカウント

- ログインは `/share/login`
- パスキーは `/share/mypage`から登録・削除
- パスワード変更、ユーザー名変更、プロフィール、フレンド、退会は `/share/mypage`
- パスワード忘れは `/share/forgot`から再設定リンクを発行
- セッション失効はパスワード変更・再設定・ログアウト時に記録

管理画面は存在しない。メンバーやエラーの確認、設定変更はSSH・DB・CLIで行う。

### 曲の追加

- `/share/add`で曲・アーティスト・アルバム・チャンネル・URLを追加
- ダウンロードジョブは直列キューで処理
- キャンセル時は実行中の曲完了後に残りを停止
- YouTube取得が無効な場合は該当機能が利用できない
- 失敗曲は再試行・削除・通知再送が可能

### アップロード

- `/share/upload`またはライブラリ画面からアップロード
- 上限100MB
- 対応形式はアプリの `mediaCheck.ts`とUIの実装を正とする
- appが `/data/uploads`へステージし、processorへ処理を依頼
- processorはアップロード先を読み取り専用で受け取り、音源処理後に `/processed/<jobId>` へ保存
- appは処理済みファイルをB2へ暗号化保存し、`library_tracks`登録後に一時ファイルを削除する
- 失敗したステージングファイルの自動掃除は未実装

### ライブラリ

- `/share/library`で自分のライブラリを検索
- `/share/library/song/:id`で曲詳細と歌詞を表示
- `/share/library/stream/:id`で署名トークン付きストリームを取得
- 重複候補を確認できるが、自動削除は慎重に行う
- 削除後はB2オブジェクトとキャッシュ削除を確認（Navidrome再スキャンは不要）
- Navidromeの通常ユーザーには本人のライブラリだけを割り当てる（管理者は全ライブラリを参照できる）
- 未認証のSubsonic APIとNavidrome Web UIはデータを返さないことを確認する

Navidrome権限確認の例（認証なしで失敗を返すこと）:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' 'https://nosvel.example.com/music/rest/ping'
curl -sS 'https://nosvel.example.com/music/rest/ping?u=invalid&p=invalid&v=1.16.1&c=check&f=json'
```

削除はappの削除処理でB2オブジェクト・キャッシュ・`library_tracks`を対象にする。事前にDBの対象を確認する。

## 権利侵害・削除依頼の対応

1. SimpleX等で受けた連絡内容（権利者、対象曲・URL、連絡先）を確認し、権限や正当性を確認する
2. app DBの`library_tracks`と`object_key`から対象曲・メンバーを特定する
3. 対象曲が本人の領域にあることを確認し、アプリの削除処理でB2オブジェクト・キャッシュ・DBを削除する。必要に応じて利用停止・アカウント処分を検討する
4. 削除結果と対応日時を運用記録に残し、権利者へ連絡する
5. YouTube等の外部サービス規約違反が疑われる場合は、該当する取得機能の利用停止も検討する

利用規約の連絡先・削除方針は `/share/terms` と `/share/privacy` に記載している。削除操作はDBの直接変更よりアプリの削除処理を優先する。

## DB運用

DBの直接確認例:

```bash
ssh edge "sudo sqlite3 /opt/music-community/infra/compose/data/app/app.db '.tables'"
```

直接更新前に必ずバックアップを取得し、対象行と件数を確認する。通常運用はアプリの正規ルートを優先する。

## Navidrome運用

Navidromeは認証バックエンドとして残す。音源カタログはB2正本へ移行済みで空。

```bash
ssh edge 'sudo docker compose -f /opt/music-community/infra/compose/docker-compose.yml restart navidrome'
```

`ND_SCANNER_PURGEMISSING=always` を設定済み。旧カタログの削除はフルスキャン（Subsonic `startScan?fullScan=true`）で行い、ログの `Purged missing items` を確認する。

### Subsonicクライアント（Navic）設定

- サーバーURL: `https://nosvel.example.com/music`
- ユーザー名・パスワード: Nosvelのログイン情報と同じ
- nginxが `/music/rest/` と `/music/api/` をappの8081へ転送する
- 既存のNavidrome接続タイプのアカウントでも動くよう `/music/api/album`・`/music/api/song`・`/music/api/artist`・`/music/api/genre`・`/music/api/playlist` をappが提供する（認証はNavidromeの `/api/user/<uid>` で確認）
- 音源はB2正本＋LRUキャッシュから配信し、Navidromeには保存しない
- 対応: ping、アルバム一覧、アルバム、曲、アーティスト、検索、ジャンル、歌詞（同期タイムスタンプ）、ストリーム（Range）、カバーアート、プレイリスト、星評価、評価、再生履歴、ブックマーク、再生キュー、再生位置、ラジオ局、パスワード変更、共有リンク（メタデータのみ）、トランスコード（maxBitRate/format指定時）
- カバーアートはB2キャッシュからffmpegで抽出し、`MUSIC_CACHE_DIR/covers` にJPEGを永続キャッシュする。画像なし曲は`.none`で記録し再抽出を避ける
- プレイリストは既存の`playlists`/`playlist_items`へ保存する。曲は`added_tracks`へメタデータを複製して関連付ける
- 星評価は`subsonic_stars`、評価は`subsonic_ratings`、再生履歴は`subsonic_play_history`へ会員ごとに保存する
- 再生履歴は`getAlbumList2`の`recent`/`frequent`、曲の`playCount`へ反映する
- 既存のNavic接続が古いサーバー種別を保持している場合は、ライブラリ再同期または接続の再作成を行う
- 認証確認の例（パスワードは表示しない）:
  ```bash
  salt=$(openssl rand -hex 8)
  token=$(printf '%s%s' "$PASSWORD" "$salt" | openssl dgst -md5 -hex | awk '{print $NF}')
  curl -sS "https://nosvel.example.com/music/rest/ping.view?u=$USER&t=$token&s=$salt&v=1.16.1&c=check&f=json"
  ```
- nginx設定のバックアップ: `/etc/nginx/sites-available/nosvel.conf.bak-pre-subsonic`


```bash
ssh edge 'cd /opt/music-community && sudo docker compose -f infra/compose/docker-compose.yml logs --tail=100 navidrome app'
```

## バックアップ

バックアップは edge の `music-backup.service` と `backup-b2-upload.service`を使用する。

- B2設定: edgeのrclone設定
- 対象: DB中心
- 音源ファイル: バックアップ対象外
- secrets: rclone設定や認証値を出力・Gitへ保存しない
- バックアップ復号鍵: edgeのroot鍵リングへ公開鍵・秘密鍵を登録済み。オフライン控えはMacの `~/.config/nosvel/backup-key.asc`（600、バックアップ専用）。鍵ファイルの内容は出力・Gitへ保存しない
- 旧Mac VMの `/root/music-backup-private-key.asc` から鍵を復旧した。VMを再起動する場合は鍵の取り扱いに注意する

systemd状態確認:

```bash
ssh edge 'systemctl list-timers --all | grep -E "music-backup|backup-b2"'
ssh edge 'sudo journalctl -u music-backup.service -u backup-b2-upload.service --since "24 hours ago" --no-pager'
```

実機のunit名は `systemctl`出力で確認する。

復元訓練は定期化されていない。復元前にバックアップの存在、時刻、整合性、対象DBを確認する。直近の実施では復元後 `members(active)=4`、`library_tracks=43`、Navidrome `user=6`、`media_file=0` を確認した。

1. `music-backup.service` を実行して新しいバックアップを作成
2. `backup-b2-upload.service` でB2へ送信
3. B2から最新ファイルを一時ディレクトリへ `rclone copy` で取得
4. `sudo /opt/music-community/infra/scripts/restore-drill.sh <取得したbackup> <一時出力先>` を実行
5. 一時出力先の `app.db` / `navidrome.db` で `PRAGMA integrity_check` と件数を確認し、一時ファイルを削除

2026-12-26にローカルバックアップとB2から取得したバックアップの両方で復元を確認済み。

月次復元訓練: `music-restore-drill.timer` が毎月15日05:00に最新のローカルバックアップを一時ディレクトリへ復元し、`PRAGMA integrity_check` を実行して削除する。手動実行は `sudo systemctl start music-restore-drill.service`。秘密鍵が失われると復号できないため、鍵の控えはサーバー外にも保持する。


### Podcast・ユーザー管理・Jukebox

- Podcast: NavicからRSS URLを登録。取得先は公開http/httpsのみ許可し、ローカル・プライベートIPは拒否する
- PodcastエピソードのダウンロードはB2へ取り込み、通常の曲としてストリーム再生できる
- ユーザー管理API（`getUsers`/`createUser`/`updateUser`/`deleteUser`）は `.env` の `ADMIN_MEMBER_IDS` に含まれる会員だけが利用できる
- Jukeboxは会員ごとの仮想キュー・状態のみ保持する（サーバーに音声出力デバイスはない）
- 管理操作の追加時も通常の会員分離を維持する

## 障害対応

### health失敗

1. `/share/health`とappログを確認
2. appコンテナのhealthと再起動回数を確認
3. processor、Navidrome、SimpleXの依存状態を確認
4. appのみ再作成する場合は `deploy-app.sh`またはcomposeの `up -d --no-deps app`

### app起動失敗

- `.env`の必須変数とComposeの環境上書きを確認
- DBディレクトリと権限を確認
- appとprocessorのnetwork/DNSを確認
- processorヘルスを確認

### processor失敗

- processorログとhealthを確認
- `/uploads`がステージディレクトリを参照するか確認
- `/processed`（ホスト `./data/app/processed`、`1013:1003`・`2770`）の権限を確認
- read-only rootfsとtmpfs設定を確認
- processorだけをビルド・再作成し、appと並行で更新しない

### Navidrome（認証）障害

- ログイン失敗時はNavidromeコンテナ状態とログを確認する
- `ND_SCANNER_PURGEMISSING=always` を確認する。曲カタログを空に保つため、旧ファイルを消した後はフルスキャンで `Purged missing items` を確認する
- 通常の音源再生はNavidromeを使わないため、Navidrome停止時もB2再生可否はapp側で確認する

### アップロード失敗

- ファイルサイズ、拡張子、マジックバイト、ffprobeを確認
- クォータとステージ残量を確認
- processorログを確認
- `/data/uploads`と/tmp/workを確認
- 失敗時に元ファイル保存されたか確認
- B2の6変数と `MUSIC_ENCRYPTION_KEY`、`/data/cache` の空き容量を確認する

### ダウンロード失敗

- `ENABLE_YOUTUBE_DOWNLOAD`を確認
- workerとyt-dlpログを確認
- ダウンロードジョブと失敗曲再試行を確認
- キャンセル後は実行中曲完了まで停止しない

## VPS障害時

旧Mac VMは停止・バックアップ用途に退避済み。edgeのシステム状態とバックアップから確認・復旧する。

- edgeの `docker ps`、`df -h`、`free -m`、`journalctl` を確認
- `music-backup.service` と `backup-b2-upload.service` の状態を確認
- 旧Mac構成へのロールバックが必要な場合のみ、Multipass VMと旧トンネルserviceを手動で起動する
- Firefox FocusやプライベートウィンドウではWeb Pushを利用できない場合がある。通常のChrome/Firefox/Safari、iPhoneはホーム画面に追加したPWAを使う
