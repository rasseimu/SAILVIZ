# SailViz — GPS軌跡ビューア（モック）

セーリング練習のGPSログ（Sensor Logger形式CSV）を、ブラウザ上で
選択・時間クロップ・時系列再生し、別のGPS軌跡やタグを重ねて可視化する
完全クライアント側の静的モックサイト。実地図タイル・DBなし。

## 使い方
```bash
python3 -m http.server 8000
# ブラウザで http://localhost:8000/
```
`sample-data/` のCSVをステージにドラッグ&ドロップ。

- 再生: ▶ / 速度 1〜8x / タイムライン中央ドラッグでスクラブ
- クロップ: タイムライン左右ハンドル
- 重ね合わせ: 複数CSVを読み込む（色分け・表示切替・削除）
- 整列: 絶対時刻 / 経過時間
- タグ: `time,label[,lat,lon]`（点） or `start,end,label`（区間）のCSV

## CSV形式
- GPS: Sensor Logger 形式（`time`(ns), `latitude`, `longitude`, 任意 `speed,bearing,horizontalAccuracy`）
- 外れ値（>25 m/s）は自動除去。精度フィルタは任意（ヘッダーのチェック）。

## テスト
```bash
node --test
```
純粋ロジック（パース/投影/補間/時間軸）を単体テスト。描画/操作は手動確認。

## 起動・デプロイ

本番・開発環境は Node サーバー（`server/index.js`）で起動します。

### ローカル開発
```bash
SAILVIZ_WRITE_TOKEN=test npm start
# ブラウザで http://localhost:8000/
```

環境変数：
- `PORT`（デフォルト 8000）：バインドポート
- `DATA_DIR`（デフォルト `./data`）：プロジェクトデータ保存先
- `SAILVIZ_WRITE_TOKEN`：書き込み認証用パスワード（未設定で書き込み禁止）
- `LEGACY_MEMBERS_JSON`：共有ログイン・ファイル版で使う部員の名簿（@メンション・進捗の部員一覧・議事録の取込の照合）。JSON の配列 `[{"family","given","kana"}]` で、値の例は `[{"family":"試験","given":"太郎","kana":"たろう"}]`。`kana` は下の名前のひらがな読み（分からなければ `""`）。並び順がそのまま id（`m0`, `m1`, …）になる。未設定なら名簿は空。実在の氏名はリポジトリに書かない

### デプロイ（Fly.io）

本番は [Fly.io](https://fly.io/) にデプロイします。設定は `fly.toml`（app `sailviz-sit`、東京リージョン `nrt`）に定義済み。Dockerfile からイメージがビルドされます。

#### 1. Fly 実行環境の構築（初回のみ）

`fly deploy` は Fly CLI（`flyctl`）とログイン済みアカウント、そして対象 app・ボリューム・Secret が揃っていないとエラーになります。初回は以下を順に実行します。

```bash
# (1) Fly CLI (flyctl) をインストール
#   macOS (Homebrew)
brew install flyctl
#   macOS/Linux (スクリプト)
#   curl -L https://fly.io/install.sh | sh
#   Windows (PowerShell)
#   pwsh -Command "iwr https://fly.io/install.sh -useb | iex"

# (2) バージョン確認（コマンドが通ることの確認）
fly version

# (3) ログイン（ブラウザが開く。無ければ表示URLを開く）
fly auth login

# (4) app の用意
#   このリポジトリの fly.toml には app = "sailviz-sit" が定義済み。
#   自分のアカウントに同名 app が無い場合は作成する（既にあれば不要）。
fly apps list                 # sailviz-sit があるか確認
fly apps create sailviz-sit   # 無ければ作成（app 名は全 Fly で一意。使用済みなら fly.toml も変更）

# (5) 練習JSON/オーバーレイ用の永続ボリューム（fly.toml の [mounts] source と一致させる）
fly volumes create sailviz_data --region nrt --size 1 --app sailviz-sit

# (6) 書き込み認証パスワードを Secret として登録（イメージには焼き込まない）
fly secrets set SAILVIZ_WRITE_TOKEN=<secret-password> --app sailviz-sit

# (7) 部員の名簿を Secret として登録（デプロイの前に入れる。未設定だと共有ログインの名簿が空になる。値はダミーの例）
fly secrets set LEGACY_MEMBERS_JSON='[{"family":"試験","given":"太郎","kana":"たろう"}]' --app sailviz-sit
```

#### 2. デプロイ

環境が整ったらリポジトリ直下で：
```bash
fly deploy
```
デプロイ状況は https://fly.io/apps/sailviz-sit/monitoring で確認できます。公開URLは https://sailviz-sit.fly.dev/ 。

初回にエラーが出る主な原因：
- `flyctl` 未インストール／未ログイン（→ 手順1の(1)(3)）
- app が存在しない、または app 名が他ユーザーと重複（→ (4)。重複時は `fly.toml` の `app` を変更）
- ボリューム `sailviz_data` 未作成（`[mounts]` があるとマシン起動に必須。→ (5)）

補足：
- `NODE_ENV=production`・`PORT`・`DATA_DIR` は `fly.toml` の `[env]` で設定済み。認証 Cookie に `Secure` 属性が付き、HTTPS 前提で安全になります
- HTTPS は `force_https = true` で強制。TLS は Fly が終端します
- 永続データは `[mounts]` により `/data`（ボリューム `sailviz_data`）にマウント。1台構成で単一書き込み・last-write-wins
- アクセスが無ければマシンを休止（`auto_stop_machines`）し、次アクセスで自動起動してコスト削減
- `SAILVIZ_WRITE_TOKEN` は `fly secrets` で管理（未設定だと書き込み禁止）

### データ移行
既存のプロジェクトフォルダを Fly のボリュームへ移行する場合は、`fly ssh console` でマシンに入り `/data` を取込先に指定します：
```bash
# ローカルで取込先を ./data とする場合（開発環境）
# 取込先データディレクトリは第2引数で指定（既定は ./data）
npm run import -- <既存フォルダ> ./data

# Fly 上のボリューム(/data)へ取り込む例：
#   fly ssh console でマシンに入り、対象フォルダを転送してから
npm run import -- <既存フォルダ> /data
```

注：`import` コマンドは `DATA_DIR` 環境変数を見ず、取込先は第2引数で決まります。

#### 旧氏名の付け替え（1回限りの CLI・Node 24）
取込み済みの旧データ（反省・ロードマップ・軌跡）を、組織メンバーのアカウントへ付け替えます。
```bash
# 対応表 map.csv は「旧氏名,メール」（見出し行は任意）。DB は DATA_DIR/sailviz.db（--db で指定も可）
DATA_DIR=/data node scripts/claim-legacy.mjs map.csv --org <orgId>           # dry-run（何も書かない）
DATA_DIR=/data node scripts/claim-legacy.mjs map.csv --org <orgId> --apply   # 1トランザクションで付け替え
```
dry-run は行ごとに付け替え先と件数を表示し、見つからない旧氏名・メール、CSV 内の重複、組織メンバー外（拒否）も表示します。
前提：練習日・ロードマップの `org_id` が入っていること（無ければ先に `MIGRATION_ORG_ID=<組織ID> node server/db/importFromFiles.js <dataDir> --fix-org-id`）。`--fix-org-id` は練習日の軌跡（`rec_sessions`）の `org_id` も直し、出力に `recSessions` の件数が出ます。
DB ファイルが無い・未適用のマイグレーションがあるときは止まります（作成も migrate もしません。dry-run は読み取り専用で開きます）。
同じ人に旧氏名が2つあるときは、CSV を分けて2回流してください（同じメールの複数行は重複として扱い付け替えません）。
本人が既にロードマップを持っているときは、ロードマップだけ移さず理由を表示します。
重複行と拒否行は付け替えません。付け替え済みは数えないので、2回流しても結果は変わりません（取り消しはありません）。

### 認証・動画
- **閲覧**：Web の画面は、閲覧ゲート（共有ログイン）かアカウントのログインが必要。レースの記録と部員の名簿は、ログインしていない相手には返さない
- **書き込み**：編集モード（ロードマップ編集など）時にパスワード入力
- **動画**：各自のローカル/Google Drive 同期フォルダを選択（サーバーには置かない）

## 設計資料
`docs/2026-08-14-gps-track-viewer-design.md`、`docs/ヨット練習最適化_ハッカソン提案.md`

## Phase 6 secrets（練習動画。名前のみ・値は書かない）
- Fly（`fly secrets set`）：`JOB_TOKEN`、`R2_ACCOUNT_ID`、`R2_BUCKET`、`R2_ACCESS_KEY_ID`、`R2_SECRET_ACCESS_KEY`、`GDRIVE_CLIENT_ID`、`GDRIVE_CLIENT_SECRET`、`GDRIVE_REFRESH_TOKEN`、`GDRIVE_BACKUP_ORG_ID`（写す組織の ID）、`GDRIVE_BACKUP_FOLDER_ID`（「2026練習」などの年フォルダが入っている共有フォルダの ID。リンクを知っている人が編集できるフォルダなので、このリポジトリに書かない）
- GitHub（Actions の secret）：`JOB_TOKEN`（Fly と同じ値。`.github/workflows/archive-nightly.yml` が夜間アーカイブを呼ぶ）

## 部の Google Drive への自動バックアップ
- アップロードが終わるたびに `server/jobs/driveBackup.js` が、共有フォルダの `<年>練習/<月>/<日>(<曜>)` を見て、同じ動画が無ければ写す。日付フォルダは名前の揺れ（`9/19` など）も同じ日として使い、無ければ作る。設定した組織の動画だけ。設定がそろわなければ何もしない。
- 同じ動画かは名前と長さで決める（アプリの動画は 720p に書き出し直したもので、部員が入れる元の動画とは大きさが違う）。部員が入れたものがあれば写さず（`drive_backup='present'`）、そのファイルは変えない。
- Drive のファイルを消す処理は、アプリにもサーバにも無い（足すだけ）。アプリで動画を消しても写しは Drive に残り、消すのは人が Drive で行う。Google の権限（`drive`）には削除も含まれ、削除だけを外す権限は Google に無いので、`server/storage/driveClient.js` に消す処理を足さないこと。大きさの違う写しがあるときも、写し直さず失敗として知らせる。
- R2 の動画は消さない。`/api/jobs/archive`（夜間）が、サーバが写し終えてアップロードから 14 日たった動画だけ、写しを確かめてから R2 を消す。`present` の動画は R2 に残す。R2 のバケットに 14 日以下の自動削除（ライフサイクル）を設定しないこと。
- Fly のマシンはリクエストが無いと休止するので、サーバは自分の `/api/jobs/drive-backup`（`JOB_TOKEN`・`PUBLIC_BASE_URL` を使う）を呼んで走らせる。取りこぼしは、起動時・間を空けたやり直し・夜間ジョブが拾う。
- つなぎ方（1 回だけ）: Google Cloud で Drive API を有効にし、OAuth クライアント（デスクトップ アプリ）を作って JSON を保存 → `node scripts/drive-connect.mjs <JSON>`。同意画面が「テスト」のままだと許可が 7 日で切れるので、「内部」か「本番」にする。

## 動画の削除
- 削除できるのは、自分のアカウントで作った記録・反省・コメントだけ（`server/domain/policy.js` の `canDelete`。作った人は `created_by_user_id`・コメントの `byUserId`）。以前のデータと共有ログインで作ったものは、だれも画面から消せない。書き換えは従来どおり組織のメンバーならできる。練習動画だけは組織の管理者も消せる。
- 退会（`DELETE /api/me`）は、本人の記録・反省・ロードマップを同じトランザクションで消し、他人の乗員欄を「（退会済み）」にする（`server/db/eraseUserData.js`）。名前の一致だけを根拠には消さない（他人の名前に変えて退会すると、その人の記録を消せてしまうため）。旧名簿の名前で結び付いた部の旧データは、持ち主なしに戻す。消したものの印は `erased_keys` にハッシュで残し、古い Web 画面の保存で戻るのを防ぐ。
- 練習動画は、アップロードした本人と組織の管理者が `DELETE /api/videos/:id` で削除できる。削除と同じトランザクションで `video_purges`（削除待ち）に 1 行入れ、R2 の実体は応答のあとに消す（部の Drive の写しは消さない）。失敗・未設定のときは行が残り、夜間の `/api/jobs/archive` が最初に処理して（summary の `purged=` `purgeFailed=`）から、アーカイブする。退会しても ready/archived の動画は組織に残り、投稿者だけ外す（uploading/failed は消す）。

## アプリの更新の必須化
`GET /api/app-version` が `{required, minOs}` を返し、`required` より古い iPhone アプリは更新するまで使えない（この確認が入った版から）。

- 1時間に1回まで、App Store の公開情報（iTunes Lookup）で公開中の版を調べ、`DATA_DIR/app-version.json` に覚える。公開を確認して 24 時間たった版が、どれも自動で必須になる。公開のたびの操作は要らない。
- 調べられないときは前の答えのまま。ストアに無いときは必須にしない。
- 間違って出たときは `fly secrets set APP_UPDATE_REQUIRED=off` で止める（戻すときは `fly secrets unset APP_UPDATE_REQUIRED`）。

## 組織の保存容量の上限と支払い
組織ごとに、サーバに置く練習の動画と写真の合計の上限を決める。**環境変数を入れるまで何も変わらない**（上限なし・申し込みの画面も出ない）。

- 80% で組織の管理者にメール。収まらない新しい動画・写真は 409 `storage_full` で断る。再生・保存・削除・GPS の記録・送りかけの続きは止めない。無料のままの組織のものは、自動では消さない。
- 使用量は、`videos.size_bytes`（失敗・7日より古い送りかけは除く）と、`photos` の `size_bytes`＋`thumb_bytes`（1日より古い送りかけは除く）の合計。1GB は 10^9 バイト。
- `MIGRATION_ORG_ID` の組織は、いつも上限なし。
- 特定の組織だけ上限を変えるときは、DB の `org_storage.limit_bytes`（バイト）に入れる。
- 容量の追加（100GB）は、組織の管理者が Web の組織管理の画面から Stripe で申し込む。解約すると、その期間の終わりに無料の上限へ戻る。支払っている人が退会すると、更新を止める。
- 契約が終わって 10 日（`src/storageplan.js`）たっても無料の上限を超えている分は、古い動画から（足りなければ写真も）消す。支払いに失敗したときは、支払い済みの期間の終わりから数え、消す前に契約を終わらせる。契約したことがない組織と、上限なしの組織は対象外（`server/orgCleanupService.js`）。
  - 組織の管理者と支払った人へ、終わる予定・終わったとき・およそ 3 日前・消したあとにメールする。
  - 運営者（`OPERATOR_EMAIL` のアカウント）が `/account#cleanup` で「予定どおり消す」を選ぶまで消さない。最後の知らせを 1 人にも送れていないときと、直前に Stripe で契約の終わりを確かめられないときも消さない。
  - 進めるのは、夜間の `/api/jobs/archive`・1 時間ごとの処理・Stripe の知らせ。
- **iPhone アプリには値段・申し込みの案内を出さない**（App Store の規約 3.1.3）。アプリは `GET /api/orgs/:orgId/storage` だけを使う。

環境変数（`fly secrets set`。値はリポジトリに書かない）：

| 名前 | 意味 |
|---|---|
| `STORAGE_FREE_GB` | 無料の上限（GB）。未設定なら上限の機能はオフ |
| `STORAGE_UNLIMITED_ORG_IDS` | 上限なしにする組織の ID（カンマ区切り） |
| `STRIPE_SECRET_KEY`・`STRIPE_WEBHOOK_SECRET`・`STRIPE_PRICE_ID` | `SELLER_NAME`・`OPERATOR_EMAIL` と合わせて5つそろうと申し込みを受け付ける |
| `SELLER_NAME` | 特定商取引法の表示（`/commerce.html`）に出す販売者の氏名。リポジトリには書かない。未設定ならこのページは 404 |
| `OPERATOR_EMAIL` | 運営者の SailViz のアカウントのメールアドレス。契約が終わった組織の分を消す前の確認を受け取り、`/account#cleanup` を開ける |

始める順番：
1. R2 のバケットに「7日で自動削除」のライフサイクルが無いことを確かめる（あると、ほかの組織の動画が 7 日で消える）。
2. `STORAGE_FREE_GB=10` を入れる。ここまでで上限だけ動く。
3. 特定商取引法の表示（`SELLER_NAME` を入れると `/commerce.html` が開く）と、規約・プライバシーポリシーの改定を公開する。**これより先に 4 をしない**（申し込みの画面からリンクしている）。
4. Stripe で、毎月 500 円（JPY・税込）の定期の Price を作る。カスタマーポータルで解約とカードの変更を有効にする。Webhook の宛先を `https://<ホスト>/api/stripe/webhook`、イベントを `checkout.session.completed` と `customer.subscription.created`・`updated`・`deleted` にする。先にテスト用の鍵で申し込み・解約・支払いの失敗を試してから、本番用の鍵に替える。
5. 画面の値段は `server/domain/orgStorage.js` の `PAID_PLAN`。Stripe の Price を変えるときは両方を直す。
