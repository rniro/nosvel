# アーキテクチャ概要

## 目的と全体像

Nosvel Music Community Server は、身内向けの音楽コミュニティを運用するためのシステムである。公開ポータルを https://nosvel.example.com で提供し、Navidrome を同じドメインの `/music` で動かす。メンバーごとに Navidrome のユーザーとライブラリを分け、音源はメンバー専用のストレージ領域で管理する。Web ポータルは曲の検索・追加、アップロード、ライブラリ検索、プレイリスト、フレンド、プロフィール、パスキーなどを担当し、SimpleX Chat bot は通知専用として使う。

公開側は edge の nginx が TLS を終端し、VM 起点の逆SSHトンネル経由で VM（loopback）へ転送する。edge のダウンロードワーカーは公開 HTTPS の内部エンドポイントで yt-dlp だけを実行する。VM では Docker Compose が Navidrome、app、SimpleX bot を動かす。app は TypeScript / Node.js の Hono アプリで、メタデータを SQLite に保存し、音源処理のために Python の `process.py`、beets、yt-dlp、syncedlyrics を使う。ホスト側では systemd と root 権限のプロビジョニングワーカーがストレージ、Samba、SFTP、バックアップを管理する。

## コンポーネント

### 公開エッジ（edge）

- nginx が HTTPS（443）と HTTP（80 から HTTPS へのリダイレクト）を提供し、ポータルをトンネル経由の app（127.0.0.1:18081）、Navidrome をトンネル経由の 127.0.0.1:14533 へプロキシする。
- レート制限は `/etc/nginx/conf.d/ratelimit.conf`、ポータルと Navidrome の vhost は `/etc/nginx/sites-available/nosvel.conf`、SMB の stream は `/etc/nginx/stream.d/smb-music.conf` を使う。旧ドメインは `infra/nginx/*.conf` の設定で 301 リダイレクトする。
- TCP stream で SFTP 用の 2222 を VM の sshd:22 へ、SMB 用の 445 と 4455 を VM の smbd:445 へ転送する。HTTP は nginx が TLS、HSTS、セキュリティヘッダー、CSP、アクセスログ、レート制限を担当する。
- バックアップのオフサイトミラーでは、edge の `backup-mirror-pull.timer` が `/usr/local/sbin/nosvel-backup-mirror.sh` を定期実行し、VM の暗号化バックアップを `/var/backups/nosvel` へ rsync する。さらに `backup-b2-upload.timer` が `/usr/local/sbin/nosvel-backup-b2.sh` を定期実行し、暗号化済みファイルを Backblaze B2 のプライベートバケットへ `rclone copy` する。B2 の認証情報は edge の deploy ホーム配下にモード 600 で置き、リポジトリには保存しない。

### VM（edge からは逆SSHトンネルの loopback 経由）

Compose 定義は `/opt/music-community/infra/compose/docker-compose.yml` にある。イメージは digest またはバージョンで固定し、Python 依存も `requirements.txt` で固定する。

- **Navidrome**: 0.66.0 の固定イメージ。`/srv/music` を読み取り専用で `/music` にマウントし、各メンバーのライブラリを `/music/member/<uuid>/music` として扱う。データは Compose 配下の `data/navidrome`。VM の 127.0.0.1:4533 で待ち受け、edge の 127.0.0.1:14533 へ逆トンネル転送される。共有機能とインサイト送信は無効。
- **app**: `app/` からビルドする Node.js アプリ。Compose で uid 1012（`musicapp`）、gid 1003（`musicmembers`）を指定し、非 root で動かす。`no-new-privileges` を設定し、`/tmp/work` に 2 GB の tmpfs を持つ。`data/app` を `/data`、`data/provision` を `/provision`、`data/alerts` を `/alerts`、`/srv/music` を書き込み可能な `/music` としてマウントする。VM の 127.0.0.1:8081 をコンテナの 8080 へ公開し、edge の 127.0.0.1:18081 へ逆トンネル転送する。
- **SimpleX**: `infra/simplex/Dockerfile` で SimpleX CLI を固定バージョン・SHA256 検証付きで導入する。`/root/.simplex` を永続化し、SimpleX の WebSocket は 127.0.0.1:5225 にだけ bind する。entrypoint の socat が compose ネットワーク向けに 5226 で中継し、app は `ws://simplex:5226` へ接続する。
- Navidrome、SimpleX、app は同じ Compose ネットワーク上にあるが、app は SimpleX のネットワーク名前空間を共有しない。SimpleX の再起動と app の再起動は独立している。

### app の内部構成

- **Web ポータル**: `/share` 配下でログイン、参加、設定、マイページ、曲追加、アップロード、ライブラリ、プレイリスト、フレンド、プロフィール、パスキー、管理画面、お知らせ、フィードバックを提供する。セッションは署名付き Cookie、CSRF 相当の Origin / Fetch-Site 検査、CSP で保護する。
- **SQLite（`/data/app.db`）**: メンバー、ライセンスとクォータ、参加・設定・ログイン・パスワード再設定トークン、ダウンロードジョブと項目、アップロードジョブ、追加曲履歴、フレンド、プレイリスト、パスキー、お知らせ、フィードバック、管理エラー、レート制限などを保存する。起動時にスキーマを移行する。
- **SimpleX クライアント**: WebSocket 接続と再接続を管理し、通知 DM とチャンネル投稿を送る。新規登録と招待リンク発行は直列化し、保留中のリンク要求を同時に 1 件だけ許す。受信メッセージへのコマンド処理は行わず、通知専用とする。
- **ダウンロードワーカー**: YouTube 検索と追加を直列キューで処理する。yt-dlp で取得した音源を `process.py` に渡し、beets と MusicBrainz、タグ補完、ジャケット、歌詞を処理してメンバー領域へ保存し、Navidrome を再スキャンして SimpleX で完了通知する。失敗曲の記録、再追加、非表示、通知再送も扱う。
- **アップロードワーカー**: Web アップロードを `/data/uploads` にステージし、直列に `process.py` で処理する。メタデータ処理に失敗した場合は元ファイルをそのままメンバー領域へ保存するフォールバックを持つ。処理後に Navidrome を再スキャンし、SimpleX で通知する。
- **Navidrome 連携**: 管理 API でユーザー、ライブラリ、パスワード、ユーザー名を操作し、Subsonic API でスキャンとストリーム URL を扱う。ライブラリ検索と削除はメンバーの `libraryId` とパスで対象を限定する。
- **プロビジョニングクライアント**: ホスト側ワーカーへ JSON 要求を書き込み、完了ファイルを待つ。ストレージ作成、SSH 公開鍵、SFTP/SMB トグル、Samba パスワード、退会削除を依頼する。
- **管理アラート**: `/alerts` に置かれたバックアップ失敗ファイルとアプリ内エラーを取り込み、秘密情報・トークン・パスワードを伏せたうえで管理 SimpleX 連絡先へ送る。

### ホストサービスとストレージ

- `infra/scripts/install-vm-host.sh` が `musicmembers` グループ、uid 1012 の `musicapp`、Compose データディレクトリの所有者と権限、メンバー領域の所有者、ホスト用ユーティリティ、systemd ユニットを設定する。
- `music-provision.path` が要求ディレクトリの変更を検知し、`music-provision.service` が `provision-worker.py` を実行する。ワーカーは要求を処理前に削除し、UUID、SSH 公開鍵、容量などを検証して、ストレージや Samba 設定を更新し、結果を完了ディレクトリへ書く。
- メンバー領域は `/srv/music/member/<uuid>/music`。実体は `/mnt/music-data/.images/<uuid>.img` の ext4 ループイメージで、`/etc/fstab` に `nofail` で登録される。SFTP ユーザーは `m-<uuid 先頭 12 文字>`。chroot のため親ディレクトリは root 所有 755、`.ssh` も root 所有にする。
- Samba は `infra/samba/smb.conf` を正本とし、メンバーごとの共有定義を `/etc/samba/nosvel-shares.conf` に生成する。SMB3 暗号化必須、ゲスト禁止、SMB2_10 以上、loopback のみ許可（edge の逆トンネル経由）、`auth_audit` ログ有効とする。`samba-lockout-watch.service` が認証失敗ログを監視し、ユーザー名単位でアカウントを一時無効化する。
- バックアップは `music-backup.timer` が毎日 04:00 に `backup.sh` を実行する。app と Navidrome の SQLite DB をダンプし、tar と GPG で暗号化して `BACKUP_DIR` に保存する。保持期間は既定 14 日。音源は対象外。復号鍵はオフライン保管とし、`restore-drill.sh` で復号と SQLite 整合性検査を行う。

## 主なデータフロー

### 新規参加

`/share/join` で CAPTCHA を完了すると、日本国内 IP の確認、レート制限、メンバー上限、GeoIP 確認のうえで SimpleX の参加リンクを発行する。リンクは 10 分有効・1 回限りで、短縮リンクも同じ期限を持つ。本人が SimpleX でリンクを開き、bot が接続完了を検知すると直列化された登録処理が走る。

登録処理は有効な参加リンクを消費し、Navidrome ユーザーを仮パスワードで作成し、ホスト側ワーカーへ 5 GiB のストレージ作成を依頼し、対応する Navidrome ライブラリを作成・割り当て、メンバーとライセンスを DB に作る。その後、24 時間有効・1 回限りの設定 URL、UUID、SFTP 情報を SimpleX の DM で送る。本人が設定 URL でユーザー名、パスワード、任意の SSH 公開鍵を設定すると、Navidrome と Samba の認証情報を更新し、復旧コードを一度だけ表示する。

### Web 認証と日常操作

- ログインは Navidrome の認証を使い、成功時に Samba パスワードも同期する。パスキー登録・ログイン、パスワード変更、パスワード忘れの SimpleX 再設定リンク（15 分有効・1 回限り）、ユーザー名変更、プロフィール、フレンド、プレイリスト、SSH 公開鍵、SFTP/SMB トグルを提供する。
- パスワード変更・再設定・ログアウト時はセッション失効を記録する。パスワード変更時は Samba パスワードも更新する。マイページの専用フォームから SMB パスワードだけを設定することもできる。
- アカウント削除は本人のパスワード確認付きで、Navidrome ユーザーとライブラリの削除、ホスト側のマウント解除・領域とループイメージ削除・OS ユーザーと Samba 共有の削除、app DB の論理削除を行う。音源は復元できない。

### 曲の追加とアップロード

- Web で曲・アーティスト・アルバム・チャンネルを検索し、候補を選んで追加すると、ダウンロードジョブが作られ直列ワーカーが処理する。yt-dlp が音源を取得し、`process.py` が beets と MusicBrainz でメタデータを補完し、タグ、ジャケット、歌詞を処理してメンバー領域へ保存する。完了後に Navidrome を再スキャンし、SimpleX で結果を通知する。
- Web アップロードは対応拡張子と 100 MB 上限を検証し、クォータと進行中ステージ量を確認して `/data/uploads` に保存する。バックグラウンドで同じ `process.py` 処理を行い、失敗時は元ファイルを保存するフォールバックを使う。
- `/share/library` は自分の Navidrome ライブラリだけを検索し、曲詳細でストリーム再生と歌詞表示を行う。曲名とアーティストを正規化した重複候補を表示し、選択した曲を削除して再スキャンする。

### SFTP / SMB

- SFTP は edge:2222 から VM の sshd へ入り、メンバーは自分の SFTP ユーザーと公開鍵で接続する。公開鍵と有効状態はホスト側ワーカーがメンバー領域の `authorized_keys` と制御マーカーに反映する。
- SMB は edge:445 または 4455 から VM の smbd へ入る。メンバーは `m-...` の共有名とユーザー名で、SMB3 暗号化を使って接続する。Samba 共有はホスト側ワーカーが生成・更新する。
- SFTP と SMB は `members.sftp_enabled` でまとめて有効・無効を切り替える。無効化時は SFTP 鍵を退避し、Samba アカウントを無効化する。有効化時に鍵を戻し、Samba アカウントを有効化してロックアウト状態を解除する。

### バックアップと通知

- VM のタイマーが app と Navidrome の SQLite DB を暗号化バックアップする。失敗時はアラートファイルを書き、app が管理者へ SimpleX 通知する。
- edge のタイマーが暗号化バックアップだけをオフサイトへコピーし、さらに別タイマーが Backblaze B2 のプライベートバケットへ暗号化ファイルをアップロードする。ローカル、edge、B2 のいずれも復号にはオフラインの GPG 秘密鍵が必要になる。
- SimpleX bot は登録完了、ログインリンク、アップロードや追加の完了、パスワード・ユーザー名・SMB パスワード変更、エラー通知を送る。メンバーからのメッセージには返信しない。

## セキュリティ境界

- **インターネットから公開エッジ**: 外部へ公開するのは edge の nginx のみ。TLS 終端、HTTP レート制限、HSTS などのセキュリティヘッダー、CSP、アップロードサイズ制限をここで適用する。旧ドメインは 301 で Nosvel へ集約する。
- **edge から VM**: VM の `nosvel-reverse-tunnel.service` が edge の公開 22222（専用 sshd 127.0.0.1:22223）へアウトバウンド SSH を張り、edge の loopback へ app 18081、Navidrome 14533、Samba 1445、SSH 12222 を転送する。VM の各サービスは 127.0.0.1 のみで待ち受け、Samba も loopback のみ許可する。Nosvel の経路は ZeroTier に依存しない。SimpleX の WebSocket はコンテナ内 loopback と compose ネットワークに限定する。
- **参加と認証**: 新規参加リンクは CAPTCHA、日本国内 IP、レート制限、メンバー上限、GeoIP、単一保留要求で制限する。参加リンク 10 分、設定リンク 24 時間、パスワード再設定 15 分、ログイントークン 15 分で、いずれも 1 回限り。セッションは署名付き HttpOnly / Secure / SameSite Cookie、7 日有効。パスキーとパスワード再設定のレート制限もある。
- **管理者権限**: 管理者は VM の `.env` にある `ADMIN_MEMBER_IDS` のメンバー UUID と一致する場合だけ認められる。ユーザー名は変更可能なため ACL に使わない。環境変数の変更は app コンテナの再作成を伴う。
- **コンテナとホスト**: app は非 root で動き、`no-new-privileges` を設定する。Navidrome は `/srv/music` を読み取り専用でマウントする。app は root 権限を持たず、プロビジョニング要求ディレクトリを通じてのみホスト操作を依頼する。ホストワーカーは要求ファイルの種類とサイズ、UUID、SSH 公開鍵、容量を検証し、要求を処理前に削除する。メンバー領域の親ディレクトリと `.ssh` は root 所有にし、SFTP ユーザーによる差し替えを防ぐ。ファイル操作はシンボリックリンクを避け、領域外パスを拒否する。
- **SMB / SFTP 境界**: SMB はゲスト禁止、匿名制限、SMB3 暗号化必須、SMB2_10 以上、共有は非ブラウズ、シンボリックリンク追従禁止。認証ログを有効化し、失敗回数に応じたユーザー単位ロックアウトを行う。SFTP は公開鍵認証で、鍵は root 所有の `.ssh` に置く。
- **秘密情報とバックアップ**: 秘密情報は `.env` や VM の設定ファイルに置き、リポジトリへ入れない。管理アラートは送信前にパスワード、トークン、Cookie、Authorization、既知の秘密値を伏せる。バックアップは GPG で暗号化し、秘密鍵は VM と edge に置かずオフライン保管する。
- **ポータル CSP と静的アセット**: ポータルは `default-src 'self'` を基本とする厳格な CSP を適用し、CSS と JS は `/share/assets/` から配信する。HTML にインラインスクリプト、`style` 属性、イベントハンドラ属性はない。`portal.js` は要求言語に応じてサーバー側で翻訳した内容を返す。スモークチェックは `unsafe-inline` を含まず `script-src 'self'` であることを確認する。

## 既知のトレードオフと制約

- **Samba の実クライアント IP が見えない**: Samba は nginx stream の背後にあり、接続元をプロキシの IP として見る。そのため IP 単位の失敗回数制限や ban はできず、現在はユーザー名単位のロックアウトだけを実装している。同一ユーザー名への失敗 5 回・5 分で 15 分無効化するため、第三者が特定ユーザーを一時的にロックアウトできる。HTTP 側は nginx が実クライアント IP でレート制限できる。
- **SimpleX は通知専用**: bot からの通知とログインリンク送信だけを行い、受信コマンドではメンバー操作や管理操作をしない。新規登録とリンク発行は直列化され、保留リンク要求は同時に 1 件だけ。リンク発行や登録の並列処理はできない。参加リンクの日本国内制限は GeoIP CSV に依存し、GeoIP の読み込みに失敗すると発行できない。
- **単一 VM と単一 SQLite**: app、Navidrome、SimpleX、ホストワーカーが 1 台の VM に集約され、app の状態は 1 つの SQLite DB にある。水平スケールや高可用性はなく、再起動時は `/tmp/work` が消え、中断したジョブは DB から再開する。ダウンロード、アップロード、メンバー登録、リンク発行は直列処理で、負荷に応じた並列化は未実装。
- **ストレージとクォータ**: メンバーごとに ext4 ループイメージをマウントし、容量は app がファイルサイズを集計してクォータと比較する。ファイルシステム自体のクォータではないため、アプリを経由しない変更や同時書き込みの扱いに注意が必要。ループイメージはクォータにオーバーヘッドを加えたサイズで作成される。音源はバックアップされず、メンバーの退会削除ではイメージごと削除される。
- **バックアップ範囲**: 日次バックアップは app と Navidrome の SQLite DB のみで、設定ファイル、Samba 設定、音源、SimpleX のデータは含まない。ローカルは既定 14 日保持、edge へは暗号化ファイルをミラーする。復号鍵を失うと復元できない。app DB と Navidrome DB は対応する組で復元する必要がある。
- **SFTP/SMB トグルの共有**: `members.sftp_enabled` は SFTP と SMB をまとめて制御する。片方だけ無効化する設定はない。SMB パスワードは Web ログインと Web パスワード変更で同期するが、専用フォームで SMB パスワードだけを変えると、次の Web ログインまたは Web パスワード変更まで Navidrome 側と異なる状態になり得る。また `/etc/samba/smb.conf` はホストに存在しない場合のみリポジトリから配置されるため、正本を更新しても自動では反映されない。
- **app コンテナの UID**: Dockerfile と Compose の両方で UID 1012（`musicapp`）、GID 1003（`musicmembers`）を指定している。ホスト側のディレクトリ所有者とプロビジョニングスクリプトも 1012:1003 を前提にしているため、この値を変更する場合はホスト側の権限も合わせて見直す必要がある。
- **管理画面の範囲**: Web 管理画面はメンバー一覧、お知らせ、フィードバック、エラー確認が中心で、メンバーのパスワード変更や強制退会を代行する UI はない。パスワード再設定は本人の忘れた場合フロー（SimpleX 連携が必要）かサーバー上の Navidrome 操作になる。管理者権限の変更は環境変数とコンテナ再作成が必要。
- **国際化**: 19 言語の翻訳マップを日本語の原文フレーズに対する部分一致で適用している。文言を短くすると誤置換や未翻訳が起きやすいため、新しい UI では曖昧な短い文字列を避ける方針とし、将来は明示的な翻訳キーへ移行するのが望ましい。
- **テストとデプロイの境界**: テストは 142 件で、デプロイスクリプトはローカルで `pnpm test` と `pnpm build` を通してから app ディレクトリだけを VM へコピーし、app コンテナを再作成する。`infra/` の変更、ホスト用 systemd、nginx、Samba 設定は自動デプロイの対象外なので、別途配置と適用が必要。
