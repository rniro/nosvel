# 運用手順書

## 対象構成

- 公開ポータル: `https://nosvel.example.com`
- Navidrome: `https://nosvel.example.com/music`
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
- processorはアップロード先を読み取り専用で受け取り、音源処理後に `/music`へ保存
- 失敗したステージングファイルの自動掃除は未実装

### ライブラリ

- `/share/library`で自分のライブラリを検索
- `/share/library/song/:id`で曲詳細と歌詞を表示
- `/share/library/stream/:id`で署名トークン付きストリームを取得
- 重複候補を確認できるが、自動削除は慎重に行う
- 削除後はNavidrome再スキャンを確認
- Navidromeの通常ユーザーには本人のライブラリだけを割り当てる（管理者は全ライブラリを参照できる）
- 未認証のSubsonic APIとNavidrome Web UIはデータを返さないことを確認する

Navidrome権限確認の例（認証なしで失敗を返すこと）:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' 'https://nosvel.example.com/music/rest/ping'
curl -sS 'https://nosvel.example.com/music/rest/ping?u=invalid&p=invalid&v=1.16.1&c=check&f=json'
```

削除はメンバー領域の実ファイルを対象にする。事前にDB・ファイルの対象を確認する。

## 権利侵害・削除依頼の対応

1. SimpleX等で受けた連絡内容（権利者、対象曲・URL、連絡先）を確認し、権限や正当性を確認する
2. app DBの曲メタデータとNavidromeの該当曲・メンバー領域を特定する
3. 対象曲が本人の領域にあることを確認して削除し、必要に応じて利用停止・アカウント処分を検討する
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

```bash
ssh edge 'sudo docker compose -f /opt/music-community/infra/compose/docker-compose.yml restart navidrome'
```

再スキャンはapp経由で実行される。遅延時はappログとNavidromeログを確認する。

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

復元訓練は定期化されていない。復元前にバックアップの存在、時刻、整合性、対象DBを確認する。

1. `music-backup.service` を実行して新しいバックアップを作成
2. `backup-b2-upload.service` でB2へ送信
3. B2から最新ファイルを一時ディレクトリへ `rclone copy` で取得
4. `sudo /opt/music-community/infra/scripts/restore-drill.sh <取得したbackup> <一時出力先>` を実行
5. 一時出力先の `app.db` / `navidrome.db` で `PRAGMA integrity_check` と件数を確認し、一時ファイルを削除

2026-12-26にローカルバックアップとB2から取得したバックアップの両方で復元を確認済み。秘密鍵が失われると復号できないため、鍵の控えはサーバー外にも保持する。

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
- `/music`の所有者・権限を確認
- read-only rootfsとtmpfs設定を確認
- processorだけをビルド・再作成し、appと並行で更新しない

### Navidrome反映遅延

- appログでスキャン要求を確認
- Navidromeログを確認
- `/music/member/<uuid>/music`の対象ファイルとライブラリ割当を確認
- appから再スキャンを要求

### アップロード失敗

- ファイルサイズ、拡張子、マジックバイト、ffprobeを確認
- クォータとステージ残量を確認
- processorログを確認
- `/data/uploads`と/tmp/workを確認
- 失敗時に元ファイル保存されたか確認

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
