# Keiro デプロイ手順（Coolify / ConoHa VPS）

既存の Coolify（ConoHa VPS, Traefik プロキシ）に同居させる前提の手順です。
他アプリと同じく **1台のVPSにDockerコンテナとして相乗り** します。

---

## 1. 事前準備

- GitHub にこのリポジトリを push（例: `shittoruad-gif/keiro`）。
- LINE / Meta / TikTok の各値を手元に用意（[README](README.md) 参照）。
- `SECRET` を生成: `openssl rand -hex 32`

## 2. Coolify でアプリ作成

1. Coolify ダッシュボード → **New Resource** → **Public/Private Repository**。
2. ビルドパックは **Dockerfile**（本リポジトリの `Dockerfile`）を選択。
   - もしくは **Docker Compose**（`docker-compose.yml`）でも可。
3. **Ports Exposes**: `3000`。
4. **Domains**: `https://<uuid>.163.44.103.9.sslip.io`（既存アプリと同形式）。独自ドメインでも可。HTTPSはCoolify/Traefikが終端。

## 3. 永続ストレージ（SQLite）

SQLite ファイルを残すため **Persistent Storage** を登録します（reservation-app と同様の構成）。

- Coolify → アプリ → **Storages** → Add：
  - Source（コンテナ内パス）: `/app/data`
  - Name: `keiro-data`

> これを忘れると再デプロイのたびに計測データが消えます。必須。

## 4. 環境変数

Coolify → アプリ → **Environment Variables** に設定（`.env.example` 参照）。最低限：

| 変数 | 値 |
|---|---|
| `NODE_ENV` | `production` |
| `BASE_URL` | 公開URL（httpsで末尾スラッシュなし） |
| `ADMIN_USER` / `ADMIN_PASS` | 管理画面のBasic認証 |
| `SECRET` | `openssl rand -hex 32` の値 |
| `LINE_CHANNEL_ACCESS_TOKEN` / `LINE_CHANNEL_SECRET` | LINE Messaging API |
| `META_PIXEL_ID` / `META_CAPI_TOKEN` | Meta CAPI（任意） |
| `TIKTOK_PIXEL_ID` / `TIKTOK_ACCESS_TOKEN` | TikTok（任意） |
| `RETENTION_DAYS` | 個人情報の保持日数（既定90） |
| `DB_PATH` | `/app/data/keiro.db` |
| `BACKUP_DIR` | `/app/data/backups` |

> `NODE_ENV=production` のとき、`SECRET`/`ADMIN_PASS` が初期値だと **起動を中止** します（env検証）。

## 5. デプロイ

1. Coolify の **Deploy** ボタン、または API で起動：
   ```bash
   curl -s -H "Authorization: Bearer <COOLIFY_API_TOKEN>" \
     "http://localhost:8000/api/v1/deploy?uuid=<UUID>&force=true"
   ```
   > 注: VPSの5分polling cronは threads-studio のみ監視。**本アプリはpushだけでは反映されず、上記の手動デプロイAPIが必要**。
2. 反映確認（status APIは当てにならないので直接確認）：
   ```bash
   CID=$(docker ps --format '{{.Names}}' | grep <UUID>)
   docker inspect -f '{{.Created}} {{.State.Status}}' "$CID"
   docker exec "$CID" wget -qO- http://127.0.0.1:3000/healthz
   ```

## 6. LINE Webhook 設定

- Webhook URL: `https://<BASE_URL>/webhook`
- 「検証」ボタンで 200 が返ること（署名が一致するため `LINE_CHANNEL_SECRET` が正しい必要あり）。
- 応答モード=Bot / あいさつメッセージ=OFF / Webhook=ON（[README](README.md) 参照）。

## 7. バックアップ（任意・推奨）

VPS の既存 cron（毎日3:00にDBバックアップ）に倣い、コンテナ内バックアップを cron 追加：

```bash
# ホスト側 crontab 例（毎日 3:15）
15 3 * * * docker exec <CID> node scripts/backup.js >> /var/log/keiro-backup.log 2>&1
```

`scripts/backup.js` は `/app/data/backups` に世代バックアップ（既定14世代保持）を作ります。
永続ストレージ配下なのでホストの `/opt/backups` 連携や rsync も容易です。

## 8. ロールバック / ログ

- ログは JSON 構造化（stdout/stderr）。`docker logs <CID>` で確認。
- ロールバックは Coolify のデプロイ履歴から前リビジョンを再デプロイ。
- データは永続ボリュームに残るためコンテナ作り直しでも消えません。

---

---

## 販売開始前チェックリスト（保留事項の手順）

自社利用・無料トライアル提供は現状のまま可能。**有料サブスク販売を始める前**に以下を実施する。

### A. UnivaPay 定期課金を有効化（2026-07-15 本番開通・実仕様で全面改訂）
サブスクは「プランごとに手動作成した固定の決済リンク＋Webhookでのメール/金額照合」方式（Threads Studio方式）。
テナントはこのリンク上でカードを登録し、Webhook受信時にメールアドレスで契約者を、金額でプラン(ライト/プロ)を特定する。

**秘密情報の設定は環境変数ではなく、運営画面（/operator）の「決済設定（UnivaPay）」パネル推奨**
（暗号化してDB保存・起動時に反映・env より優先。SSH不要でスタッフが完結できる）。

1. **App Token（JWT）＋シークレット**: UnivaPay管理画面でアプリトークンを発行。
   - **URL(ドメイン)単位で発行**されるため、公開ドメイン（keiro.s-toru.com）を許可ドメインに指定
     （他ドメイン用トークンは流用不可）。
   - **発行時に一度だけ表示される「シークレット」を必ず控える**。サーバ側API（解約/照会）の認証は
     `Authorization: Bearer {secret}.{jwt}` で**シークレット必須**（JWT単体では401。公式docsで確認済み）。
   - ストアIDは**JWT内のクレームから自動導出**されるので手入力不要
     （手入力するとマーチャントIDと取り違える事故が実際に起きた）。
2. **決済リンク**: UnivaPay管理画面でプランごとに手動作成し、CoolifyのEnvironment Variablesに設定
   （URLは秘密情報ではないのでenvでよい）:
   - `UNIVAPAY_LINK_URL_LIGHT`（ライト・初回14日後課金） / `UNIVAPAY_LINK_URL_LIGHT_NOW`（ライト・当日課金）
   - `UNIVAPAY_LINK_URL_PRO`（プロ・初回14日後課金） / `UNIVAPAY_LINK_URL_PRO_NOW`（プロ・当日課金）
   - `UNIVAPAY_LINK_URL_PRO_30D`（プロ・初回30日後課金。パスコード適用のLINE構築客用）
   - `UNIVAPAY_LINK_URL_BUILD`（「LINE構築を頼む」用。初回16,500円・30日後から月9,800円。2026-12-23 作成 = https://univa.cc/4Lvf1v ）
   - `TERMS_REQUIRED_FROM`（この日時より後に登録した店舗に、利用規約への同意を求める）
   - 繰り延べリンクはトライアル中の先行カード登録用、当日課金リンクはトライアル失効後の申込用に自動出し分け。
3. **Webhook**: UnivaPay管理画面 →**左メニュー「ウェブフック」**（店舗設定の中ではない）→ウェブフック追加:
   - URL: `https://<ドメイン>/webhook/univapay`、利用店舗を指定、トリガー全チェック。
   - **Authorizationヘッダー欄に6文字以上の任意値**を設定し、**同じ値**を運営画面の「Webhook認証値」に保存。
   - **値は半角英数字のみ（記号・全角厳禁）**。IMEの全角「ｰ」混入でUnivaPay側の送信ごと失敗する実障害が起きた
     （運営画面は全角混入を保存時に拒否する）。
   - ※ 認証は**Authorizationヘッダーの固定値一致**（公式仕様）。HMAC署名は送られてこない。
   - 送信履歴は同画面の「最近のイベント」で確認できる。
4. 運営画面で4値（JWT/シークレット/ストアID自動/認証値）が揃うと課金連携は**自動で有効化**
   （`UNIVAPAY_ENABLED` は不要）。環境変数 `UNIVAPAY_JWT_TOKEN` / `UNIVAPAY_APP_SECRET` /
   `UNIVAPAY_STORE_ID` / `UNIVAPAY_WEBHOOK_SECRET` でも設定可能だがDB保存値が優先。
5. 動作確認: 決済リンクから申し込み（繰り延べリンクなら課金ゼロでテスト可能）→Webhook受信ログ
   `univapay webhook: subscription registered` →`subscriptions` 反映を確認。テスト分はAPIで解約すれば費用0円。
6. 料金は `PLAN_NAME` / `PLAN_AMOUNT`（円・税込）で設定。

### B. 独自ドメイン or DuckDNS（推奨）
`sslip.io` は一部端末で名前解決に失敗する恐れ（広告クリック先に使うため取りこぼしリスク）。
1. DNSで A レコード `（使うホスト名）→ 163.44.103.9` を作成。
   - 独自ドメイン: レジストラのDNSで設定。
   - DuckDNS（無料）: `duckdns.org` でサインイン→サブドメイン取得→トークンでA設定。
2. Coolify → アプリ → Domains を新ホスト名(https)に変更、環境変数 `BASE_URL` も同値に。
3. 再デプロイ（Let's Encryptで証明書自動発行）。`/healthz` がHTTPSで200を確認。

### C. 法務ページの記入（必須）
`/terms`・`/privacy`・`/tokushoho` は雛形。`〔〕`箇所（事業者名・住所・代表者・連絡先・料金・解約条件・管轄等）を記入し、専門家の確認を受ける。
ファイル: `public/legal/terms.html` / `privacy.html` / `tokushoho.html`。

### D. バックアップ自動実行（設定済み）
ホストの cron に日次バックアップを登録済み（毎日3:30）：
```
30 3 * * * CID=$(docker ps -q -f name=<UUID> | head -1); [ -n "$CID" ] && docker exec $CID node scripts/backup.js >> /var/log/keiro-backup.log 2>&1
```
`/app/data/backups` に世代保存（`BACKUP_KEEP` 世代）。

### 院オーナー向け
各院は `/guide` の手順に従い、自院のLINE Messaging APIチャネルを用意してダッシュボードで設定する。

---

## チェックリスト

- [ ] Persistent Storage `/app/data` を登録した
- [ ] `NODE_ENV=production`, `SECRET`, `ADMIN_PASS`, `BASE_URL(https)` を設定した
- [ ] `/healthz` が 200 を返す
- [ ] LINE Webhook 検証が通る
- [ ] 計測リンク `/c/<id>` をスマホで開き、友だち追加→claim→管理画面で「紐づけ済」を確認
- [ ] （任意）バックアップ cron を登録した

## 転送受信（計測専用モードの院）
`KEIRO_FORWARD_TOKEN` を設定すると、silent_mode かつ Channel Secret 未登録の院あての `/webhook/<token>` に、ヘッダ `x-keiro-forward-token: <同じ値>` が付いたイベントを署名検証なしで受け付ける（転送元で検証済みの前提）。Moveact 玉島店・金光店は Supabase `line-webhook` から転送（2026-09-13〜）。
