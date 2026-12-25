# 運用手順書

## 対象構成

- 公開ポータルは https://nosvel.example.com、Navidrome は同ドメインの `/music` で提供する。
- edge が公開側の nginx リバースプロキシと TLS 終端を担当し、VM へ VM 起点の逆SSHトンネル経由で転送する。HTTP は edge の `/etc/nginx/sites-available/nosvel.conf`、レート制限は `/etc/nginx/conf.d/ratelimit.conf`、SMB の stream は `/etc/nginx/stream.d/smb-music.conf` を使う。リポジトリの `infra/nginx/` に同じ設定を置く。
- 旧ドメイン（`legacy2.example.net`、`app.legacy2.example.net`、`music.legacy2.example.net`、`legacy.example.com`）は `infra/nginx/*.conf` の設定で https://nosvel.example.com へ 301 リダイレクトする。
- VM のアプリ配置は `/opt/music-community`。Compose ファイルは `/opt/music-community/infra/compose/docker-compose.yml`。
- VM では Navidrome（edge 127.0.0.1:14533 -> VM 127.0.0.1:4533）、app（edge 127.0.0.1:18081 -> VM 127.0.0.1:8081 -> コンテナ 8080）、SimpleX bot のコンテナを動かす。app コンテナは非 root の uid 1012（`musicapp`）、gid 1003（`musicmembers`）で実行する。
- SimpleX の WebSocket は 127.0.0.1:5225 のみに bind し、コンテナ内の socat が compose ネットワーク向けに 5226 で中継する。app は `ws://simplex:5226` へ接続する。app は SimpleX とネットワーク名前空間を共有せず、各コンテナを独立して再起動できる。作業前に現在の compose 定義を確認する。
- イメージと Python 依存はピン留めされている（Compose の Navidrome digest、`infra/simplex/Dockerfile` の Debian digest と SimpleX のバージョン・SHA256、`app/Dockerfile` の Node digest、`app/requirements.txt` の `==` 固定）。更新理由なしに固定を外さない。
- メンバーの音源は VM の `/srv/music/member/<uuid>/music` に置く。実体は `/mnt/music-data/.images/<uuid>.img` の ext4 ループイメージで、メンバーごとにマウントする。
- 変更時は本番を止めないことを優先する。破壊的なデータ削除・スキーマ変更は明示的な依頼と範囲確認なしに行わない。変更前に DB と設定をバックアップし、ローカルでテストとビルドを通す。デプロイや Docker ビルドを並行実行しない。

## 接続と状態確認

Mac から VM へ直接 SSH できないため、edge 経由で操作する。

```bash
ssh edge "ssh vm '<command>'"
```

公開状態とコンテナ状態を確認する。

```bash
curl -fsS https://nosvel.example.com/share/health
```

```bash
ssh edge "ssh vm 'sudo docker compose -f /opt/music-community/infra/compose/docker-compose.yml ps'"
ssh edge "ssh vm 'sudo docker compose -f /opt/music-community/infra/compose/docker-compose.yml logs --tail=100 app'"
```

リポジトリには読み取り専用の公開スモークチェック `infra/scripts/smoke-check.sh` がある。ヘルス、主要パス、CSP、管理画面の応答、旧ドメインのリダイレクトを確認する。

```bash
bash infra/scripts/smoke-check.sh
```

### ZeroTier を使わない edge ↔ VM 接続

VM の `nosvel-reverse-tunnel.service` が edge の公開ポート 22222 へアウトバウンド SSH を張り、edge の loopback へ必要なポートだけを転送する。VM 側の ZeroTier は Nosvel では使わない。

- edge:22222 -> edge nginx stream -> edge 専用 sshd 127.0.0.1:22223 -> `nosvel-tunnel` ユーザーの鍵認証
- edge 127.0.0.1:18081 -> VM 127.0.0.1:8081（app）
- edge 127.0.0.1:14533 -> VM 127.0.0.1:4533（Navidrome）
- edge 127.0.0.1:1445 -> VM 127.0.0.1:445（Samba）
- edge 127.0.0.1:12222 -> VM 127.0.0.1:22（SSH / SFTP / バックアップ取得）

edge からの VM 操作は `ssh vm` を使う。VM の鍵は `/home/ubuntu/.ssh/id_ed25519_nosvel_tunnel`、edge の `/home/nosvel-tunnel/.ssh/authorized_keys` は転送先ポートを `permitlisten` で制限している。edge の nginx と stream 設定は `127.0.0.1` の転送ポートだけを参照する。

### edge のダウンロードワーカー

edge の `nosvel-downloader.service` は `127.0.0.1:8099` で待ち受け、nginx の `https://nosvel.example.com/internal-download/download`（Bearer 認証）経由で app から呼ばれる。YouTube cookie は Mac の Safari から `infra/mac/export-youtube-cookies.sh --upload` で更新する（edge `/etc/nosvel-downloader/cookies.txt`、600）。

## 環境変数と管理権限

- 本番の環境変数は VM の `/opt/music-community/.env` に置く。秘密情報はリポジトリに書かない。
- 主な設定は `NAVIDROME_URL`、`NAVIDROME_ADMIN_USER`、`NAVIDROME_ADMIN_PASSWORD`、`NAVIDROME_PUBLIC_URL`、`PUBLIC_URL`、`SIMPLEX_WS_URL`、`SIMPLEX_GROUP_ID`、`SIMPLEX_DISPLAY_NAME`、`ADMIN_SIMPLEX_CONTACTS`、`DB_PATH`、`PROVISION_DIR`、`MEMBER_MUSIC_ROOT`、`UPLOAD_STAGE_DIR`、`HEALTH_PORT`、`SESSION_SECRET`、`ALTCHA_HMAC_KEY`、`MAX_MEMBERS`、`GEOIP_CSV_PATH`、`ADMIN_MEMBER_IDS`、`NOTIFICATION_RETRY_MS`。
- Compose は app の `SIMPLEX_WS_URL` を `ws://simplex:5226`、`MEMBER_MUSIC_ROOT` を `/music/member`、`HOME` を `/tmp` に上書きする。
- 管理者判定は `ADMIN_MEMBER_IDS` に入れたメンバー UUID の一致だけで行い、ユーザー名は使わない。ユーザー名は変更可能なため、ACL をユーザー名に依存させない。値を変えた場合は app コンテナを再作成して環境変数を反映する。
- Web の管理画面は `/share/admin`。メンバー一覧（状態、SFTP/SMB トグル、SimpleX 連携数、追加曲数）、お知らせの掲載・削除、フィードバック一覧、最近のエラーを確認できる。パスワード再設定や退会を管理画面から代行する機能はない。

## デプロイ

app の変更は Mac 上で次のテストとビルドを通してからデプロイする。現在のテストは 142 件。

```bash
export PATH="$HOME/.nvm/versions/node/v24.22.0/bin:/opt/homebrew/bin:$PATH"
cd app && pnpm test && pnpm build
```

app のデプロイはリポジトリ直下で `bash infra/scripts/deploy-app.sh` を実行する。スクリプトはテストとビルド、`app/` の VM へのコピー、app イメージの再ビルド、app コンテナのみの再作成、コンテナと `/share/health` の確認を行う。

注意点:

- `deploy-app.sh` が VM にコピーするのは `app/` のみ。`infra/` の変更（Compose、scripts、systemd、nginx、Samba 設定など）は反映されない。必要なファイルは別途 VM の `/opt/music-community` へ配置し、ホスト設定は必要に応じて `sudo /opt/music-community/infra/scripts/install-vm-host.sh` を実行する。
- edge の nginx 設定変更は edge 上で配置し、`nginx -t` 後にリロードする。リポジトリの `infra/nginx/` と本番設定の差分を確認する。
- デプロイ前に app コンテナの現行イメージ ID を控え、異常時に戻せるようにする。デプロイ後は `/share/health`、主要ページ、コンテナ状態を確認する。
- Navidrome と SimpleX のコンテナは必要な場合だけ再作成する。app だけを更新するときは `--no-deps app` を使う現在のスクリプト動作を維持する。

## メンバー運用

### 新規参加の流れ

1. 参加希望者がポータルの `/share/join` で CAPTCHA（ALTCHA）を完了し、SimpleX の参加リンクを発行する。リンクは 10 分有効・1 回限り。発行は日本国内の IP に限定され、レート制限とメンバー上限の対象になる。
2. 本人が SimpleX Chat でリンクを開き、bot と接続する。接続完了イベントで bot がメンバー登録を実行する。
3. 登録処理は直列化されている。有効な参加リンクを消費し、Navidrome ユーザー `member-xxxxxx` と仮パスワードを作成し、ストレージを割り当て、`/music/member/<uuid>/music` の Navidrome ライブラリを作成・割り当てる。その後、UUID、24 時間有効・1 回限りの設定 URL（`/share/setup?token=...`）、SFTP 接続情報を SimpleX の DM で送る。
4. 本人が設定 URL を開き、ユーザー名、パスワード、任意で SSH 公開鍵を設定する。完了画面に復旧コードが一度だけ表示される。復旧コードは安全な場所に保管してもらう。

参加リンクの発行は単一の保留リクエストに制限される。既存メンバーの SimpleX 追加連携も同じ直列キューと保留制限を使う。

### パスワード・ログイン

- ログインは Navidrome と同じユーザー名・パスワードを使う。パスワード変更、ユーザー名変更、パスキー登録・削除、SimpleX 追加連携、SSH 公開鍵登録、SFTP/SMB トグルは `/share/mypage` から行う。
- パスワード忘れは `/share/forgot` から SimpleX の連携先へ 15 分有効・1 回限りの再設定リンクを送る。レート制限はユーザー単位 5 分、IP 単位 1 分。復旧コードや SimpleX 連携がない場合は本人確認のうえ、サーバー側で Navidrome のパスワードを再設定する。SimpleX bot は通知専用で、コマンドによる管理操作や返信は行わない。
- ログイン用ワンタイムトークンは 15 分有効。Web セッション Cookie は 7 日。ログアウト、パスワード変更、パスワード再設定で既存セッションを無効化する。
- 管理画面からメンバーのパスワードを変更する機能はない。管理者は `/share/admin` で状態とエラーを確認できるが、パスワード再設定は本人の `/share/forgot` かサーバー上の Navidrome 操作で対応する。

### SFTP / SMB

- 接続先は `nosvel.example.com`。SFTP はポート 2222（edge の stream が VM の sshd:22 へ転送）、SMB はポート 445（遮断される回線では 4455、edge の stream が VM の smbd:445 へ転送）。
- SFTP ユーザー名、SMB 共有名、SMB ユーザー名は `m-<uuid 先頭 12 文字>`。マイページに表示される。SFTP は公開鍵認証で、鍵はマイページまたは参加設定画面から登録する。登録すると以前の鍵は置き換わる。
- SMB パスワードは Web ログイン成功時と Web パスワードの設定・変更時に自動同期する。マイページの専用フォームから SMB パスワードだけを設定することもできる。専用フォームで変更した場合、次に Web ログインまたは Web パスワード変更を行うまで Navidrome 側のパスワードと異なる状態になり得る。
- マイページの SFTP/SMB トグルは `members.sftp_enabled` と連動する。無効化すると `authorized_keys` を `authorized_keys.disabled` に退避し、Samba アカウントを `smbpasswd -d` で無効化する。有効化すると鍵を戻し、Samba アカウントを有効化してロックアウト状態を解除する。
- Samba の共有設定は `/etc/samba/nosvel-shares.conf` に動的生成する。全体設定の正本はリポジトリの `infra/samba/smb.conf` で、VM の `/etc/samba/smb.conf` はインストール時に存在しない場合のみ配置される。SMB3 暗号化必須、ゲスト禁止、SMB2_10 以上、loopback のみ許可（edge の逆SSHトンネル経由）、共有は非ブラウズ、`auth_audit:3` ログ有効。
- Samba の認証失敗は `infra/scripts/samba-lockout-watch.py`（`samba-lockout-watch.service`）が監視する。同一ユーザー名で 5 分間に 5 回失敗すると 15 分間アカウントを無効化する。状態とロックファイルは `/var/lib/nosvel-samba-lockout`。
- 制約: Samba は edge の nginx stream の背後にあり、実クライアント IP ではなくプロキシの IP に見える。そのため現在の対策はユーザー名単位のロックアウトのみで、送信元 IP 単位の遮断はできない。第三者がユーザー名を狙って一時的にロックアウトさせる可能性がある。恒久的な無効化はマイページの SFTP/SMB トグルを使う。

### ストレージとプロビジョニング

- ストレージは `provision-member.sh` が ext4 ループイメージを作成して `/srv/music/member/<uuid>` にマウントする。イメージは `/mnt/music-data/.images/<uuid>.img`、マウント設定は `/etc/fstab` に `nofail` で追記される。既定の割当は 5 GiB で、アプリ側で利用量を確認してクォータを強制する。
- app は root 権限を持たないため、ストレージ作成、SSH 公開鍵、SFTP/SMB トグル、Samba パスワード、退会削除は `/provision/request` に JSON を書いてホスト側の `provision-worker.py` に依頼する。systemd の `music-provision.path` が `music-provision.service` を起動する。結果は `/provision/done` に返る。
- プロビジョニング失敗時は `request` と `done` の残り、`sudo journalctl -u music-provision.service`、app ログを確認する。必要なら `sudo systemctl start music-provision.service` でワーカーを一度実行する。
- メンバー領域は SFTP chroot のため、親ディレクトリを含めて root 所有 755 を保つ。`.ssh` も root 所有とし、メンバーが差し替えられないようにする。`install-vm-host.sh` はメンバー領域の所有者を `uid:musicmembers`、ディレクトリを 2775、ファイルを 0660 に整える。
- 退会・アカウント削除は `/share/mypage` の削除フォームから本人が実行できる。現在のパスワードと確認チェックが必要。Navidrome ユーザーとライブラリを削除し、プロビジョニングワーカーがマウント解除、領域とループイメージの削除、OS ユーザー・Samba 共有・Samba アカウントの削除を行う。app DB のメンバー行は `deleted` として残し、関連データを削除する。音源は復元できないため、実施前にバックアップと本人確認を行う。
- 調査用の読み取り確認例:

```bash
ssh edge "ssh vm 'sudo sqlite3 /opt/music-community/infra/compose/data/app/app.db \"SELECT id, username, status, sftp_enabled FROM members;\"'"
ssh edge "ssh vm 'sudo df -h /srv/music/member/<uuid>'"
```

DB を直接編集する場合は必ずバックアップを取得し、影響範囲を確認したうえで行う。通常の変更はアプリの画面または正規のワーカー経由で行う。

## 曲の追加・アップロード・ライブラリ

- `/share/add` から YouTube の曲・アーティスト・アルバム・チャンネルを検索して追加できる。ダウンロードは直列キューで処理し、`process.py`、beets、MusicBrainz 由来のメタデータ処理、ジャケット埋め込み、歌詞取得を行う。メタデータ処理に失敗した場合は理由を記録し、利用者には失敗曲として表示する。
- Web からの音源アップロードは `/share/upload`。対応拡張子は mp3、m4a、flac、ogg、opus、wav、aac、最大 100 MB。nginx 側は 110 MB まで受け、リクエストバッファリングを無効にする。app は容量確認のうえ `/data/uploads` にステージし、バックグラウンドワーカーが同じ `process.py` 処理を実行する。処理失敗時は元ファイルをメンバー領域へそのまま保存するフォールバックがある。処理後に Navidrome を再スキャンし、SimpleX で結果を通知する。
- ダウンロード追加も同じ `process.py` を使う。完了・失敗は SimpleX へ通知し、失敗した曲は `/share/add` から再追加または非表示にできる。連続追加は直列処理される。
- Navidrome は 1 時間ごとに自動スキャンし、曲追加・削除・アップロード後にアプリから再スキャンを要求する。反映が遅い場合はジョブ状態と Navidrome のスキャン状態を確認する。
- `/share/library` は自分の Navidrome ライブラリを検索し、曲詳細で再生と歌詞表示ができる。曲名とアーティストを正規化して一致する重複候補を表示し、不要な曲を削除できる。削除はメンバー領域の実ファイルと歌詞ファイルを対象にし、Navidrome を再スキャンする。
- 画面の文言は日本語を原文とし、`app/src/i18nData.ts` が `app/src/locales/*.ts` の 19 言語マップを集約する。既存の翻訳は日本語フレーズの部分一致で行うため、短く曖昧な新規文言は追加しない。将来は明示的なキー方式へ移行するのが望ましい。

## バックアップと復元

- VM のローカルバックアップは `infra/scripts/backup.sh` が `music-backup.timer` で毎日 04:00 に実行する。`/etc/music-backup.env` に `BACKUP_DIR`、`BACKUP_GPG_RECIPIENT`、`DB_DIR`（既定 `/opt/music-community/infra/compose/data`）、必要なら `BACKUP_KEEP_DAYS`（既定 14 日）を設定する。
- バックアップ対象は app と Navidrome の SQLite DB のみ。`sqlite3 .backup` で取得した `app.db` と `navidrome.db` を tar 化し、GPG で暗号化して `music-YYYYMMDD-HHMMSS.tar.gz.gpg` として保存する。14 日より古いファイルは自動削除される。音源ファイルはバックアップしない。
- バックアップ失敗時は `/opt/music-community/infra/compose/data/alerts` に通知ファイルを書き、app が取り込んで管理者の SimpleX へ通知する。管理画面の最近のエラーと `journalctl -u music-backup.service` も確認する。
- オフサイトコピーは edge の `/var/backups/nosvel` に置く。edge では `infra/scripts/backup-mirror-pull.sh` を `/usr/local/sbin/nosvel-backup-mirror.sh` として配置し、`backup-mirror-pull.timer`（毎日 19:30 UTC、`Persistent=true`）で VM のバックアップディレクトリから `music-*.tar.gz.gpg` を rsync する。既定の取得元は `ubuntu@127.0.0.1:12222:/mnt/music-data/backups`。edge 側は `/var/backups/nosvel` を 700 に保つ。
- edge では続けて `infra/scripts/backup-b2-upload.sh` を `/usr/local/sbin/nosvel-backup-b2.sh` として配置し、`backup-b2-upload.timer`（毎日 20:00 UTC、`Persistent=true`）で暗号化バックアップを Backblaze B2 のプライベートバケット `your-bucket` の `backups/` 配下へ `rclone copy` する。B2 側は削除せず累積させ、保持期間は必要に応じてバケットのライフサイクルで設定する。
- rclone 設定は edge の `/home/deploy/.config/rclone/rclone.conf`（所有権 deploy、モード 600）に置き、リモート名は `b2nosvel`。認証情報はリポジトリ・チャット・ドキュメントへ書かず、バケット限定の Application Key を使う。設定確認は `rclone lsd b2nosvel:`、アップロード確認は `rclone lsf b2nosvel:your-bucket/backups` と `rclone check /var/backups/nosvel b2nosvel:your-bucket/backups --include 'music-*.tar.gz.gpg' --one-way`。失敗時は `journalctl -u backup-b2-upload.service` を確認する。
- GPG の秘密鍵は VM と edge に置かず、オフラインの安全な場所で保管する。暗号化バックアップとオフサイトコピーだけでは復号できない。
- リストア訓練は `infra/scripts/restore-drill.sh` を使う。

```bash
bash infra/scripts/restore-drill.sh /path/to/music-YYYYMMDD-HHMMSS.tar.gz.gpg /tmp/restore-check
```

スクリプトは GPG で復号して展開し、`app.db` と `navidrome.db` の `PRAGMA integrity_check` が `ok` であることを確認する。秘密鍵が必要なため、オフライン環境または鍵を一時的に用意した安全な環境で実行する。

実リストア手順:

1. 対象バックアップを復号・展開し、`restore-drill.sh` で整合性を確認する。
2. app と Navidrome のコンテナを停止する。
3. `/opt/music-community/infra/compose/data/app/app.db` と `/opt/music-community/infra/compose/data/navidrome/navidrome.db` を、既存の所有者・権限を保って展開した DB に差し替える。可能なら現在の DB も退避する。
4. app と Navidrome を起動し、ヘルス、ログイン、Navidrome のライブラリを確認する。
5. app DB と Navidrome DB は対応する組で復元する。片方だけ戻すとユーザーやライブラリの対応が崩れる。

## 障害対応

- まず `https://nosvel.example.com/share/health`、`docker compose ps`、app のログ、管理画面の最近のエラーを確認する。必要なら `infra/scripts/smoke-check.sh` を実行する。
- 参加リンクが無効・期限切れ: リンクは 10 分有効・1 回限り。日本国外 IP では発行できない。GeoIP DB の読み込み失敗時は参加リンク発行が無効になるため、app ログと `GEOIP_CSV_PATH` を確認する。既存の保留リンクがある間は新規発行できない。
- 設定リンクが無効: 設定リンクは 24 時間有効・1 回限り。期限切れなら新規参加フローからやり直すか、管理者が状態を確認する。
- SimpleX 通知が来ない: bot コンテナの状態とログ、`SIMPLEX_WS_URL`（`ws://simplex:5226`）、SimpleX の 127.0.0.1:5225 と socat 中継、`ADMIN_SIMPLEX_CONTACTS`、`SIMPLEX_GROUP_ID` を確認する。通知送信失敗分は再送される。bot は通知専用でメッセージには返信しない。
- SFTP に接続できない: ポート 2222 の stream、ユーザー `m-...` の存在、`/srv/music/member/<uuid>` と親ディレクトリが root 所有 755 か、`.ssh` が root 所有か、`authorized_keys` の権限と所有者、`sftp_enabled` が有効か、`authorized_keys.disabled` や `sftp_disabled` マーカーがないかを確認する。
- SMB に接続できない: ポート 445 が遮断される回線では 4455 を試してもらう。`smbd` の状態、`/etc/samba/nosvel-shares.conf` に該当共有があるか、Samba アカウントが有効か、`/var/lib/nosvel-samba-lockout` にロックや無効化マーカーがないか確認する。SMB3 暗号化必須のため、古いクライアントは接続できない。
- 曲が Navidrome に表示されない: `download_jobs` / `upload_jobs` の状態、`/share/add` の失敗理由、`/data/uploads` の残骸、Navidrome のスキャン状態を確認する。app 再起動時は `/tmp/work` をクリアし、中断ジョブを再開する。
- アップロードや追加が止まる: app コンテナのログと `/tmp/work` の tmpfs（2 GB）、ディスク空き、クォータ、`/data/uploads` を確認する。ffmpeg、beets、yt-dlp、Python 依存のエラーはログと失敗理由に出る。Navidrome のスキャン失敗はアプリが再試行する。
- バックアップ通知が来た: `journalctl -u music-backup.service`、`/etc/music-backup.env`、`BACKUP_DIR` の権限、GPG 受信者、DB ファイルの存在を確認する。復旧できない場合はオフライン鍵で直近バックアップの復号と `restore-drill.sh` を試す。edge のミラーは `systemctl status backup-mirror-pull.timer` と `/var/backups/nosvel` で確認し、必要なら `sudo systemctl start backup-mirror-pull.service` を実行する。 B2 転送は `systemctl status backup-b2-upload.timer`、`journalctl -u backup-b2-upload.service`、`rclone lsf b2nosvel:your-bucket/backups` で確認し、必要なら `sudo systemctl start backup-b2-upload.service` を実行する。
- デプロイ後に異常が出た: app のログとヘルスを確認し、デプロイ前に控えたイメージ ID へ戻す。Navidrome と SimpleX は必要がなければ触らない。ポータルの静的アセットや CSP を変更した場合は、`smoke-check.sh` で公開状態を確認する。
