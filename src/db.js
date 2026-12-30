'use strict';

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const SCHEMA = `
-- テナント（院オーナー）と運営(operator)を同じテーブルで管理
CREATE TABLE IF NOT EXISTS tenants (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL,             -- マルチ店舗のため非ユニーク（同一オーナーが店舗ごとにアカウントを持てる）
  password_hash TEXT NOT NULL,
  name          TEXT,                          -- 院名/表示名
  role          TEXT NOT NULL DEFAULT 'tenant', -- tenant / operator
  status        TEXT NOT NULL DEFAULT 'active', -- active / suspended
  webhook_token TEXT UNIQUE,                    -- /webhook/<token> 用の非推測トークン

  -- 院ごとの連携設定（機微情報は暗号化して保存）
  line_channel_secret       TEXT,
  line_channel_access_token TEXT,
  line_oa_add_url           TEXT,
  line_destination          TEXT,               -- LINE bot userId（任意, 突合補助）
  meta_pixel_id             TEXT,
  meta_capi_token           TEXT,
  meta_test_event_code      TEXT,
  tiktok_pixel_id           TEXT,
  tiktok_access_token       TEXT,
  google_enabled            INTEGER NOT NULL DEFAULT 0,
  match_window_sec          INTEGER,            -- 院別の上書き（NULLならグローバル既定）

  created_at    INTEGER NOT NULL,
  updated_at    INTEGER
);

-- 利用規約への同意の記録（契約書の代わり。消さない・書き換えない）
CREATE TABLE IF NOT EXISTS terms_acceptances (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id   TEXT NOT NULL,
  email       TEXT NOT NULL,
  version     TEXT NOT NULL,
  doc_sha256  TEXT NOT NULL,
  source      TEXT NOT NULL,          -- signup / app
  course      TEXT NOT NULL,          -- keiro / build（申し込みの種類）
  accepted_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_terms_acceptances_tenant ON terms_acceptances(tenant_id, accepted_at);

CREATE TABLE IF NOT EXISTS plans (
  id         TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  amount     INTEGER NOT NULL,        -- 月額(円)
  interval   TEXT NOT NULL DEFAULT 'month',
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  id                       TEXT PRIMARY KEY,
  tenant_id                TEXT NOT NULL,
  plan_id                  TEXT,
  univapay_subscription_id TEXT,
  status                   TEXT NOT NULL,  -- trialing/active/past_due/canceled/unpaid
  current_period_end       INTEGER,
  created_at               INTEGER NOT NULL,
  updated_at               INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS payments (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  subscription_id   TEXT,
  univapay_charge_id TEXT,
  amount            INTEGER,
  status            TEXT,
  raw               TEXT,
  created_at        INTEGER NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS links (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT,
  name        TEXT NOT NULL,
  oa_add_url  TEXT NOT NULL,
  media       TEXT,
  campaign    TEXT,
  creative    TEXT,
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS clicks (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT,
  link_id      TEXT NOT NULL,
  fp           TEXT,
  ip           TEXT,
  ua           TEXT,
  fbclid       TEXT,
  gclid        TEXT,
  ttclid       TEXT,
  utm_source   TEXT,
  utm_medium   TEXT,
  utm_campaign TEXT,
  utm_content  TEXT,
  params_json  TEXT,
  matched      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  FOREIGN KEY (link_id) REFERENCES links(id)
);

CREATE TABLE IF NOT EXISTS follows (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT,
  line_user_id TEXT NOT NULL,
  fp           TEXT,
  click_id     TEXT,
  match_method TEXT,
  status       TEXT NOT NULL,   -- pending / matched / unmatched
  created_at   INTEGER NOT NULL,
  matched_at   INTEGER,
  FOREIGN KEY (click_id) REFERENCES clicks(id)
);

CREATE TABLE IF NOT EXISTS postbacks (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT,
  follow_id     TEXT NOT NULL,
  platform      TEXT NOT NULL,
  ok            INTEGER NOT NULL,
  http_status   INTEGER,
  response      TEXT,
  attempts      INTEGER NOT NULL DEFAULT 1,
  done          INTEGER NOT NULL DEFAULT 1,
  next_retry_at INTEGER,
  ctx_json      TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER,
  FOREIGN KEY (follow_id) REFERENCES follows(id)
);

-- ステップ配信（LINE友だち追加後の自動シナリオ配信）
CREATE TABLE IF NOT EXISTS step_campaigns (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  media      TEXT,                          -- 空=全友だち、値あり=その流入経路(媒体)の友だちのみ
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS step_messages (
  id            TEXT PRIMARY KEY,
  campaign_id   TEXT NOT NULL,
  position      INTEGER NOT NULL,           -- 1,2,3…
  delay_minutes INTEGER NOT NULL DEFAULT 0, -- 直前ステップ（pos1は登録時点）からの待ち時間(分)
  text          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  FOREIGN KEY (campaign_id) REFERENCES step_campaigns(id)
);

CREATE TABLE IF NOT EXISTS step_enrollments (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'active', -- active / done / stopped
  next_position INTEGER NOT NULL DEFAULT 1,
  next_send_at  INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER,
  FOREIGN KEY (campaign_id) REFERENCES step_campaigns(id)
);

CREATE TABLE IF NOT EXISTS richmenu_taps (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  menu_id    TEXT NOT NULL,
  cell_label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS monthly_reports (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  month      TEXT NOT NULL,               -- 'YYYY-MM'（レポート対象月）
  created_at INTEGER NOT NULL,
  UNIQUE(tenant_id, month)
);

CREATE TABLE IF NOT EXISTS form_answer_changes (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  form_id     TEXT NOT NULL,
  answer_id   TEXT NOT NULL,
  before_json TEXT NOT NULL,              -- 変更前の内容（あとから確かめられるように残す）
  after_json  TEXT NOT NULL,
  changed_at  INTEGER NOT NULL
);
-- 予約一覧での操作の履歴（代済・キャンセル・来店済みなど）。いつ・どの予約に・何をしたか・どの端末かを後から確かめるため（2026-12-04）
CREATE TABLE IF NOT EXISTS form_answer_ops (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  form_id    TEXT NOT NULL,
  answer_id  TEXT NOT NULL,
  action     TEXT NOT NULL,               -- paid | unpaid | cancel | uncancel | came | notcame | edit
  at         INTEGER NOT NULL,
  ip         TEXT,                        -- 画面には出さない（端末の見分け用）。記録の開始前の分は NULL
  ua         TEXT
);
CREATE INDEX IF NOT EXISTS idx_form_answer_ops_form ON form_answer_ops(form_id, at);
-- 予約一覧を使う端末（使う方のお名前つき）。誰が操作したかを残し、見覚えのない端末を止められるようにする（2026-12-04）
CREATE TABLE IF NOT EXISTS staff_devices (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  name         TEXT NOT NULL,             -- 使う方のお名前（お店の方が自分で入れる）
  ua           TEXT,
  ip           TEXT,                      -- 登録したときのもの。画面には出さない
  created_at   INTEGER NOT NULL,
  last_seen_at INTEGER,
  revoked_at   INTEGER                    -- 止めた時刻（null=使える）
);
CREATE INDEX IF NOT EXISTS idx_staff_devices_tenant ON staff_devices(tenant_id);
-- 見張りの知らせ（運営あて）。同じ内容は二度知らせない
CREATE TABLE IF NOT EXISTS ops_alerts (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT,
  kind       TEXT NOT NULL,
  dedupe_key TEXT NOT NULL UNIQUE,
  text       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at    INTEGER,
  sent_via   TEXT                         -- line | mail（null=まだ・上限で見送り）
);
CREATE TABLE IF NOT EXISTS form_payment_reminders (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  form_id     TEXT NOT NULL,
  answer_id   TEXT NOT NULL,
  remind_date TEXT NOT NULL,              -- "2026-12-16"（JST）
  ok          INTEGER NOT NULL DEFAULT 0,
  http_status INTEGER,
  attempts    INTEGER NOT NULL DEFAULT 0,
  sent_at     INTEGER,
  UNIQUE (answer_id, remind_date)
);
CREATE TABLE IF NOT EXISTS change_requests (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  month_key   TEXT NOT NULL,              -- "2026-09"。月1回まとめの判定に使う
  seq         INTEGER NOT NULL,           -- その月の何件目か（1件目は無料の範囲）
  text        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open', -- open / done
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);
-- Keiro専用の公式LINE（お店の方が友だちになる）。どのLINEがどのお店のものかを覚える。
CREATE TABLE IF NOT EXISTS shop_line_links (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  line_user_id  TEXT NOT NULL,
  display_name  TEXT,
  linked_at     INTEGER NOT NULL,
  UNIQUE (tenant_id, line_user_id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);
-- このチャネルから送った記録（二重に送らない・月の上限を数える・あとから追える）。本文は残さない。
CREATE TABLE IF NOT EXISTS shop_line_sends (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT,
  kind        TEXT NOT NULL,              -- notify / announce
  dedupe_key  TEXT UNIQUE,
  recipients  INTEGER NOT NULL DEFAULT 0,
  ok          INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL
);
-- 「修正のご依頼として送りますか？」の確かめ待ち（1人1件・30分で無効）。
CREATE TABLE IF NOT EXISTS shop_line_pending (
  line_user_id TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL,
  text         TEXT NOT NULL,
  created_at   INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS paused_products (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  name        TEXT NOT NULL,              -- 空白を除いた商品名。この名前を含むステップの通は送らない
  created_at  INTEGER NOT NULL,
  UNIQUE (tenant_id, name),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);
CREATE TABLE IF NOT EXISTS product_reply_backups (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  product       TEXT NOT NULL,            -- 終売にした商品名（空白なし）
  autoreply_id  TEXT NOT NULL,
  original_text TEXT NOT NULL,            -- 終売で書き換える前の文面。「再開」で戻す
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS new_products (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  name          TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  limited       INTEGER NOT NULL DEFAULT 0,
  autoreply_id  TEXT,
  image_url     TEXT,                     -- お店がLINEで送った写真（/media/…）
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS support_messages (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL,
  sender           TEXT NOT NULL,               -- tenant / ai / operator / system
  text             TEXT NOT NULL,
  escalated        INTEGER NOT NULL DEFAULT 0,  -- 運営宛に送られた質問(tenant送信時)
  read_by_tenant   INTEGER NOT NULL DEFAULT 0,
  read_by_operator INTEGER NOT NULL DEFAULT 0,
  created_at       INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS step_sends (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  enrollment_id TEXT NOT NULL,
  position      INTEGER,
  ok            INTEGER NOT NULL,
  http_status   INTEGER,
  response      TEXT,
  created_at    INTEGER NOT NULL
);

-- 友だち管理（CRM）。line_user_id 単位で1件。
CREATE TABLE IF NOT EXISTS friends (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  line_user_id   TEXT NOT NULL,
  display_name   TEXT,
  source_media   TEXT,                 -- 流入経路（媒体）。claim一致で設定
  source_link_id TEXT,
  tags           TEXT,                 -- カンマ区切りタグ
  status         TEXT NOT NULL DEFAULT 'active', -- active / blocked
  created_at     INTEGER NOT NULL,
  last_event_at  INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS broadcasts (
  id            TEXT PRIMARY KEY,
  tenant_id     TEXT NOT NULL,
  name          TEXT,
  text          TEXT NOT NULL,
  audience_type TEXT NOT NULL DEFAULT 'all', -- all / media / matched / tag
  audience_value TEXT,
  status        TEXT NOT NULL DEFAULT 'draft', -- draft / scheduled / sending / sent / failed
  scheduled_at  INTEGER,
  sent_count    INTEGER NOT NULL DEFAULT 0,
  fail_count    INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS autoreplies (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  keyword    TEXT NOT NULL,
  match_type TEXT NOT NULL DEFAULT 'contains', -- contains / exact
  reply_text TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- リッチメニュー（LINEチャット下部のメニュー）
CREATE TABLE IF NOT EXISTS rich_menus (
  id                TEXT PRIMARY KEY,
  tenant_id         TEXT NOT NULL,
  name              TEXT,
  template          TEXT,                 -- テンプレキー
  chat_bar_text     TEXT,
  line_rich_menu_id TEXT,                 -- LINE側のID
  config_json       TEXT,                 -- 再編集用（セル/アクション）
  status            TEXT NOT NULL DEFAULT 'inactive', -- active / inactive
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- クーポン
CREATE TABLE IF NOT EXISTS coupons (
  id             TEXT PRIMARY KEY,
  tenant_id      TEXT NOT NULL,
  title          TEXT NOT NULL,           -- クーポン名
  description    TEXT,                    -- 詳細説明
  discount_text  TEXT,                    -- 割引内容の文言（例: 初回20%OFF）
  expires_at     INTEGER,                 -- 有効期限（NULL=無期限）
  audience_type  TEXT NOT NULL DEFAULT 'all', -- all / media / tag
  audience_value TEXT,
  active         INTEGER NOT NULL DEFAULT 1,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- クーポン送信履歴
CREATE TABLE IF NOT EXISTS coupon_uses (
  id          TEXT PRIMARY KEY,
  coupon_id   TEXT NOT NULL,
  tenant_id   TEXT NOT NULL,
  friend_id   TEXT,                       -- friendsテーブルのID
  line_user_id TEXT,
  sent_at     INTEGER,                    -- 送信日時
  used_at     INTEGER,                    -- 使用済み報告日時（スタッフが手動マーク）
  FOREIGN KEY (coupon_id) REFERENCES coupons(id),
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- 誕生日配信キャンペーン
CREATE TABLE IF NOT EXISTS birthday_campaigns (
  id         TEXT PRIMARY KEY,
  tenant_id  TEXT NOT NULL,
  name       TEXT NOT NULL,
  text       TEXT NOT NULL,
  active     INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- スタンプカード
CREATE TABLE IF NOT EXISTS stamp_cards (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  name            TEXT NOT NULL,
  required_stamps INTEGER NOT NULL DEFAULT 10,
  reward_text     TEXT NOT NULL,
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

-- スタンプ記録（カード×友だちごと）
CREATE TABLE IF NOT EXISTS stamp_records (
  id            TEXT PRIMARY KEY,
  card_id       TEXT NOT NULL,
  tenant_id     TEXT NOT NULL,
  friend_id     TEXT NOT NULL,
  stamps        INTEGER NOT NULL DEFAULT 0,
  completed     INTEGER NOT NULL DEFAULT 0,
  last_stamp_at INTEGER,
  created_at    INTEGER NOT NULL,
  UNIQUE(card_id, friend_id),
  FOREIGN KEY (card_id) REFERENCES stamp_cards(id),
  FOREIGN KEY (friend_id) REFERENCES friends(id)
);

-- 会話ボット（自己申告→タグ→分岐）。Phase1は「1問＋選択肢」の自己申告フロー。
CREATE TABLE IF NOT EXISTS bot_flows (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL,
  name            TEXT,
  trigger_type    TEXT NOT NULL DEFAULT 'follow', -- follow / keyword
  trigger_keyword TEXT,
  question_text   TEXT NOT NULL,                   -- 例: あてはまる方を選んでください
  active          INTEGER NOT NULL DEFAULT 1,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER,
  FOREIGN KEY (tenant_id) REFERENCES tenants(id)
);

CREATE TABLE IF NOT EXISTS bot_choices (
  id          TEXT PRIMARY KEY,
  flow_id     TEXT NOT NULL,
  label       TEXT NOT NULL,        -- ボタン表示（例: 🔰初めて）
  tag         TEXT,                 -- 付与タグ（例: 新規）
  campaign_id TEXT,                 -- 登録先ステップ配信（任意。無ければtagのaudience_tagで解決）
  reply_text  TEXT,                 -- タップ後の返信（任意）
  sort        INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  FOREIGN KEY (flow_id) REFERENCES bot_flows(id)
);
`;

// インデックスはマイグレーション(tenant_id追加)後に作成する。
// 既存の旧スキーマDBでは tenant_id 列が後付けのため、CREATE TABLE 内に置くと失敗する。
const INDEXES = `
CREATE INDEX IF NOT EXISTS idx_subs_tenant ON subscriptions(tenant_id);
CREATE INDEX IF NOT EXISTS idx_tenants_email ON tenants(email);
CREATE INDEX IF NOT EXISTS idx_support_tenant ON support_messages(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_rmtaps ON richmenu_taps(tenant_id, menu_id, created_at);
CREATE INDEX IF NOT EXISTS idx_payments_tenant ON payments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_links_tenant ON links(tenant_id);
CREATE INDEX IF NOT EXISTS idx_clicks_match ON clicks(tenant_id, ip, matched, created_at);
CREATE INDEX IF NOT EXISTS idx_clicks_time ON clicks(tenant_id, matched, created_at);
CREATE INDEX IF NOT EXISTS idx_clicks_link ON clicks(link_id);
CREATE INDEX IF NOT EXISTS idx_follows_tenant ON follows(tenant_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_postbacks_follow ON postbacks(follow_id);
CREATE INDEX IF NOT EXISTS idx_postbacks_retry ON postbacks(done, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_step_campaigns_tenant ON step_campaigns(tenant_id);
CREATE INDEX IF NOT EXISTS idx_step_messages_campaign ON step_messages(campaign_id, position);
CREATE INDEX IF NOT EXISTS idx_step_enr_due ON step_enrollments(status, next_send_at);
CREATE INDEX IF NOT EXISTS idx_step_enr_tenant ON step_enrollments(tenant_id);
CREATE INDEX IF NOT EXISTS idx_step_enr_dedup ON step_enrollments(campaign_id, line_user_id, status);
CREATE INDEX IF NOT EXISTS idx_step_sends_enr ON step_sends(enrollment_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_friends_unique ON friends(tenant_id, line_user_id);
CREATE INDEX IF NOT EXISTS idx_friends_seg ON friends(tenant_id, status, source_media);
CREATE INDEX IF NOT EXISTS idx_broadcasts_tenant ON broadcasts(tenant_id, created_at);
CREATE INDEX IF NOT EXISTS idx_broadcasts_sched ON broadcasts(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_autoreplies_tenant ON autoreplies(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_richmenus_tenant ON rich_menus(tenant_id, status);
CREATE INDEX IF NOT EXISTS idx_coupons_tenant ON coupons(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_coupon_uses_coupon ON coupon_uses(coupon_id);
CREATE INDEX IF NOT EXISTS idx_coupon_uses_tenant ON coupon_uses(tenant_id);
CREATE INDEX IF NOT EXISTS idx_birthday_campaigns_tenant ON birthday_campaigns(tenant_id);
CREATE INDEX IF NOT EXISTS idx_stamp_cards_tenant ON stamp_cards(tenant_id);
CREATE INDEX IF NOT EXISTS idx_stamp_records_card ON stamp_records(card_id);
CREATE INDEX IF NOT EXISTS idx_stamp_records_friend ON stamp_records(friend_id);
CREATE INDEX IF NOT EXISTS idx_friends_birthday ON friends(tenant_id, birthday);
CREATE INDEX IF NOT EXISTS idx_bot_flows_tenant ON bot_flows(tenant_id, active);
CREATE INDEX IF NOT EXISTS idx_bot_choices_flow ON bot_choices(flow_id, sort);
CREATE INDEX IF NOT EXISTS idx_step_campaigns_tag ON step_campaigns(tenant_id, audience_tag);
`;

// 既存DBへの後方互換マイグレーション（カラム追加）。
function migrate(db) {
  // 【修復】下のtenants再構築のRENAMEが（legacy_alter_table無効のため）他テーブルの
  // 外部キー参照まで "tenants_migrating_old" に巻き込み書き換えていた。参照先テーブルは
  // 直後にDROPされるため、該当13テーブルへのINSERTが全て "no such table" で失敗する
  // 実障害が本番で発生（UnivaPay Webhookの契約書き込みで発覚・2026-07-15）。
  // 修復方法: tenantsを一度 tenants_migrating_old にRENAMEして戻す。非legacyのRENAMEは
  // 「その名前を参照する全テーブルのFK」を自動で書き直すため、往路で正常参照が旧名に、
  // 復路で旧名参照（壊れた分も含む全部）が tenants に揃う。sqlite_masterの直接編集は
  // better-sqlite3の防御機構(defensive)で不可のためこの方式を採る。
  const brokenN = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%tenants_migrating_old%' AND name <> 'tenants_migrating_old'").get().n;
  if (brokenN > 0) {
    // 往復RENAMEを1トランザクションで実行。途中クラッシュしても片側だけ残らず
    // 丸ごとロールバックされる（＝空tenants + 旧名テーブル残留による起動不能ループを防ぐ）。
    // foreign_keys pragma はトランザクション内では無効なので、必ず外で切り替える。
    db.pragma('foreign_keys = OFF');
    try {
      db.transaction(() => {
        db.exec('ALTER TABLE tenants RENAME TO tenants_migrating_old');
        db.exec('ALTER TABLE tenants_migrating_old RENAME TO tenants');
      })();
    } finally {
      db.pragma('foreign_keys = ON');
    }
    const left = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE sql LIKE '%tenants_migrating_old%'").get().n;
    if (left > 0) throw new Error('FK修復が不完全: 残存 ' + left + ' 件');
    const ic = db.pragma('integrity_check');
    const ok = Array.isArray(ic) && ic.length === 1 && ic[0].integrity_check === 'ok';
    if (!ok) throw new Error('FK修復後のintegrity_checkが異常: ' + JSON.stringify(ic));
  }

  // マルチ店舗対応: tenants.email の UNIQUE 制約を撤廃（既存DBはテーブル再構築で移行）。
  // sqlite_master の CREATE 文に "email TEXT UNIQUE" が残っている場合のみ1回実行される。
  const tdef = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='tenants'").get();
  if (tdef && /email\s+TEXT\s+UNIQUE/i.test(tdef.sql)) {
    const newSql = tdef.sql.replace(/email(\s+)TEXT\s+UNIQUE\s+NOT\s+NULL/i, 'email$1TEXT NOT NULL');
    if (newSql !== tdef.sql) {
      db.pragma('foreign_keys = OFF');
      // legacy_alter_table: RENAMEで他テーブルのFK参照を書き換えさせない（上記障害の再発防止）
      db.pragma('legacy_alter_table = ON');
      const tx = db.transaction(() => {
        db.exec('ALTER TABLE tenants RENAME TO tenants_migrating_old');
        db.exec(newSql); // 追加済みカラムも sqlite_master の sql に反映されているのでそのまま使える
        db.exec('INSERT INTO tenants SELECT * FROM tenants_migrating_old');
        db.exec('DROP TABLE tenants_migrating_old');
      });
      tx();
      db.pragma('legacy_alter_table = OFF');
      db.pragma('foreign_keys = ON');
    }
  }

  const hasCol = (table, col) =>
    db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === col);
  const addCol = (table, col, ddl) => {
    if (!hasCol(table, col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  };

  // 旧シングルテナント版からの移行（tenant_id 追加）
  for (const t of ['links', 'clicks', 'follows', 'postbacks']) {
    addCol(t, 'tenant_id', 'tenant_id TEXT');
  }
  // postbacks のリトライ系（v1→v2移行ぶんも担保）
  addCol('postbacks', 'attempts', 'attempts INTEGER NOT NULL DEFAULT 1');
  addCol('postbacks', 'done', 'done INTEGER NOT NULL DEFAULT 1');
  addCol('postbacks', 'next_retry_at', 'next_retry_at INTEGER');
  addCol('postbacks', 'ctx_json', 'ctx_json TEXT');
  addCol('postbacks', 'updated_at', 'updated_at INTEGER');
  // KPI目標値（テナント設定）
  addCol('tenants', 'kpi_targets', 'kpi_targets TEXT');
  addCol('tenants', 'line_channel_id', 'line_channel_id TEXT');
  addCol('tenants', 'greeting_text', 'greeting_text TEXT');
  addCol('tenants', 'industry', 'industry TEXT'); // 入力欄の例文を出し分ける業種（src/examples.js のキー。NULL=そのほか）
  addCol('tenants', 'line_token_expires_at', 'line_token_expires_at INTEGER');
  addCol('tenants', 'line_token_auto', 'line_token_auto INTEGER NOT NULL DEFAULT 0');
  // 誕生日（MM-DD形式）
  addCol('friends', 'birthday', 'birthday TEXT');
  // 会話ボット統合: ステップ配信をタグでも対象化（新規/既存の分岐用）
  addCol('step_campaigns', 'audience_tag', 'audience_tag TEXT');
  // 入口（計測リンク）から入った友だちに付ける目印（2026-12-30 しん整骨院様：症状別の入口で配信を分ける）
  addCol('links', 'add_tag', 'add_tag TEXT');
  // この入口から入った方へのあいさつ文（空なら店舗のあいさつ文）。例：店頭のQRは、すでに来院中の方向けの文
  addCol('links', 'greeting_text', 'greeting_text TEXT');
  // 1=友だち追加の時に質問した方だけに聞き直す（前から友だちの方には、メッセージが来ても質問を出さない）
  addCol('bot_flows', 'new_only', 'new_only INTEGER NOT NULL DEFAULT 0');
  addCol('links', 'skip_question', 'skip_question INTEGER NOT NULL DEFAULT 0'); // 1=この入口の方には、友だち追加時の質問を出さない
  // LINE連携ウィザード: Webhook最終受信時刻（接続確認用）
  addCol('tenants', 'webhook_last_at', 'webhook_last_at INTEGER');
  // 無料期間満了の事前通知メール送信済み時刻（重複送信防止）
  addCol('tenants', 'trial_notice_at', 'trial_notice_at INTEGER');
  // 利用状況の見える化: 最終ログイン時刻
  addCol('tenants', 'last_login_at', 'last_login_at INTEGER');
  addCol('tenants', 'pw_set_at', 'pw_set_at INTEGER');
  // 既にログイン実績がある=パスワードは機能している→設定済みとして埋める（招待後未ログインはNULLのまま）
  db.exec('UPDATE tenants SET pw_set_at = last_login_at WHERE pw_set_at IS NULL AND last_login_at IS NOT NULL');
  // 受信箱の新着メール通知の最終送信時刻（30分デバウンス）
  addCol('tenants', 'inbox_notice_at', 'inbox_notice_at INTEGER');
  // しっとる通知ハブの宛先。月次レポートを院長のLINEへ届けるために使う。
  // notify_code=ハブ側で発行される宛先コード、notify_link=院長にお渡しする連携リンク。
  addCol('tenants', 'notify_code', 'notify_code TEXT');
  addCol('tenants', 'notify_link', 'notify_link TEXT');
  // Keiro専用の公式LINEとつなぐための、お店ごとの合言葉（推測できない文字列）。
  addCol('tenants', 'shop_line_code', 'shop_line_code TEXT');
  // 解約申請（アプリ内ボタン）。運営が対応したらクリア
  addCol('tenants', 'cancel_requested_at', 'cancel_requested_at INTEGER');
  // 通知先・テスト送信先LINE（オーナー自身の友だちID）とトークン失効検知
  addCol('tenants', 'owner_line_user_id', 'owner_line_user_id TEXT');
  addCol('tenants', 'line_token_error_at', 'line_token_error_at INTEGER');
  // 利用プラン（'pro' / 'light'。未設定は 'pro' 相当として扱う）
  addCol('tenants', 'plan', 'plan TEXT');
  // 無料期間の明示的な終了時刻（パスコード適用時に設定。NULLなら created_at + TRIAL_DAYS）
  addCol('tenants', 'trial_ends_at', 'trial_ends_at INTEGER');
  // 適用済みアクセスコード（パスコード）とその適用時刻
  addCol('tenants', 'code_redeemed', 'code_redeemed TEXT');
  // 申し込みの種類（keiro=最初から月額 / build=LINE構築＋30日無料）。前からのお客様は NULL のまま
  addCol('tenants', 'course', 'course TEXT');
  // 解約の自動処理（src/cancel.js）
  addCol('tenants', 'cancel_pending_at', 'cancel_pending_at INTEGER');
  addCol('tenants', 'cancel_alert_at', 'cancel_alert_at INTEGER');
  addCol('tenants', 'paid_until', 'paid_until INTEGER');
  addCol('tenants', 'code_redeemed_at', 'code_redeemed_at INTEGER');
  // 運営の手動停止フラグ。決済Webhookのstatus同期で勝手に解除させないための保持（規約違反対応等）。
  addCol('tenants', 'manual_hold', 'manual_hold INTEGER DEFAULT 0');
  // LINEの無料メッセージ通数の残り少ないお知らせ。"2026-09:2" の形で「どの月にどの段階まで送ったか」を持つ。
  // 月が変わればLINE側の通数もリセットされるので、お知らせもやり直す。
  addCol('tenants', 'quota_notice_key', 'quota_notice_key TEXT');
  // 集客スタート支援（はじめの3ステップ・掲示のお願い通知）
  addCol('tenants', 'poster_printed_at', 'poster_printed_at INTEGER');
  addCol('tenants', 'launch_remind_at', 'launch_remind_at INTEGER');
  // 公開クーポンページ専用トークン。webhook_token（LINE連携の書き換え権限を持つ）を
  // 公開URLに晒さないため、公開ページはこの別トークンで参照する。既存行にも付与。
  addCol('tenants', 'public_token', 'public_token TEXT');
  try {
    const need = db.prepare("SELECT id FROM tenants WHERE public_token IS NULL OR public_token = ''").all();
    const upd = db.prepare('UPDATE tenants SET public_token = ? WHERE id = ?');
    for (const t of need) upd.run(require('crypto').randomBytes(18).toString('hex'), t.id);
  } catch (e) { /* 起動継続 */ }
  // 同一チャージの二重記録を防ぐ（Webhook再送・再起動またぎ対策）。既存の重複が無い前提でUNIQUE付与。
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_payments_charge ON payments(univapay_charge_id) WHERE univapay_charge_id IS NOT NULL"); } catch (e) { /* 既存重複があれば貼れないが実害は集計のみ */ }
  // クーポン配信記録の重複防止（再送時の二重計上を防ぐ）。既存重複があってもUNIQUEは貼れないだけで実害は集計のみ。
  try { db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_coupon_uses_unique ON coupon_uses(coupon_id, line_user_id)"); } catch (e) { /* noop */ }
  // アクセスコード（パスコード）: 入力で無料期間＋プランを付与
  db.exec(`CREATE TABLE IF NOT EXISTS access_codes (
    id          TEXT PRIMARY KEY,
    code        TEXT NOT NULL UNIQUE,
    trial_days  INTEGER NOT NULL DEFAULT 30,
    plan        TEXT NOT NULL DEFAULT 'pro',
    max_uses    INTEGER NOT NULL DEFAULT 1,
    used_count  INTEGER NOT NULL DEFAULT 0,
    active      INTEGER NOT NULL DEFAULT 1,
    note        TEXT,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER
  );`);

  // 会話ボット拡張（Lステップ相当）: ボタンテンプレ/カルーセル/リンクボタン/多段分岐
  addCol('bot_flows', 'message_type', "message_type TEXT NOT NULL DEFAULT 'quick'"); // quick | buttons | carousel
  addCol('bot_flows', 'alt_text', 'alt_text TEXT');       // 通知・非対応端末用の代替テキスト
  addCol('bot_flows', 'image_url', 'image_url TEXT');     // buttons型のヘッダー画像
  addCol('bot_choices', 'action_type', "action_type TEXT NOT NULL DEFAULT 'postback'"); // postback | uri
  addCol('bot_choices', 'uri', 'uri TEXT');               // action_type=uri のリンク先
  addCol('bot_choices', 'next_flow_id', 'next_flow_id TEXT'); // タップで次のフローへ（多段分岐）
  addCol('bot_choices', 'column_id', 'column_id TEXT');   // carousel: 所属カラム（quick/buttonsはNULL）
  // カルーセルのカラム（1フローに複数カード）
  db.exec(`CREATE TABLE IF NOT EXISTS bot_columns (
    id         TEXT PRIMARY KEY,
    flow_id    TEXT NOT NULL,
    title      TEXT,
    text       TEXT,
    image_url  TEXT,
    sort       INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );`);

  // ================= Lステップ相当機能（プロプラン） =================

  // 友だち: メモ・カスタム項目(JSON)・スコア（行動量の目安）
  addCol('friends', 'memo', 'memo TEXT');
  addCol('friends', 'fields_json', 'fields_json TEXT');
  addCol('friends', 'score', 'score INTEGER NOT NULL DEFAULT 0');
  // 自動応答のタグ別出し分け（例: クーポン→新規は初回特典/既存は会員特典）
  addCol('autoreplies', 'audience_tag', 'audience_tag TEXT');
  addCol('autoreplies', 'image_url', 'image_url TEXT'); // 返事に写真を付ける（新作の写真など）
  addCol('autoreplies', 'add_tag', 'add_tag TEXT'); // この言葉（完全一致）を送った人に付ける目印（例: 店頭QRの言葉→来店済み）
  // 会話ボット 自己申告の見逃し救済（再質問の管理）
  addCol('friends', 'identified_at', 'identified_at INTEGER');            // 回答済み時刻
  addCol('friends', 'identify_asked_at', 'identify_asked_at INTEGER');    // 最終質問時刻
  addCol('friends', 'identify_ask_count', 'identify_ask_count INTEGER NOT NULL DEFAULT 0'); // 質問回数

  // 診断（体質チェックなど・2026-12-22）：質問・選択肢・タイプ・結果の文は config_json（お店ごと）。
  // 答えは記号（A/B/C…）だけ残し、選択肢の文は残さない。
  db.exec(`CREATE TABLE IF NOT EXISTS diag_quizzes (
    id              TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    name            TEXT NOT NULL,
    trigger_keyword TEXT,                       -- この言葉が届いたら案内を出す（リッチメニュー用）
    send_on_follow  INTEGER NOT NULL DEFAULT 0, -- 友だち追加のあいさつの後に案内を出す
    active          INTEGER NOT NULL DEFAULT 1,
    config_json     TEXT NOT NULL,
    created_at      INTEGER NOT NULL,
    updated_at      INTEGER
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS diag_sessions (
    id           TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL,
    quiz_id      TEXT NOT NULL,
    line_user_id TEXT NOT NULL,
    answers      TEXT NOT NULL DEFAULT '',    -- 例: ABACB（選んだタイプの記号だけ）
    status       TEXT NOT NULL,               -- active / done / abandoned
    result_key   TEXT,
    started_at   INTEGER NOT NULL,
    updated_at   INTEGER,
    finished_at  INTEGER
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_diag_quiz_tenant ON diag_quizzes (tenant_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_diag_sess_user ON diag_sessions (tenant_id, quiz_id, line_user_id, status)');

  // 1:1チャット受信箱（受信・送信の会話ログ）
  db.exec(`CREATE TABLE IF NOT EXISTS inbox_messages (
    id           TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL,
    line_user_id TEXT NOT NULL,
    direction    TEXT NOT NULL,            -- in / out
    text         TEXT NOT NULL,
    read         INTEGER NOT NULL DEFAULT 0, -- in のみ使用（未読管理）
    created_at   INTEGER NOT NULL
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_inbox_tenant_user ON inbox_messages (tenant_id, line_user_id, created_at)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_inbox_unread ON inbox_messages (tenant_id, read, created_at)');

  // リマインダ配信（基準日からの逆算/経過で自動配信。例: 予約日の7日前・前日・当日朝）
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_campaigns (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    active     INTEGER NOT NULL DEFAULT 1,
    created_at INTEGER NOT NULL,
    updated_at INTEGER
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_steps (
    id          TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL,
    offset_days INTEGER NOT NULL DEFAULT 0, -- 負=基準日の前 / 0=当日 / 正=後
    send_hour   INTEGER NOT NULL DEFAULT 9, -- 送信時刻（0-23時台）
    text        TEXT NOT NULL,
    sort        INTEGER NOT NULL DEFAULT 0,
    created_at  INTEGER NOT NULL
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_enrollments (
    id           TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL,
    campaign_id  TEXT NOT NULL,
    line_user_id TEXT NOT NULL,
    base_date    TEXT NOT NULL,             -- YYYY-MM-DD（予約日等の基準日）
    status       TEXT NOT NULL DEFAULT 'active', -- active / done / stopped
    created_at   INTEGER NOT NULL
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS reminder_sends (
    id            TEXT PRIMARY KEY,
    enrollment_id TEXT NOT NULL,
    step_id       TEXT NOT NULL,
    ok            INTEGER NOT NULL DEFAULT 0,
    sent_at       INTEGER NOT NULL,
    UNIQUE(enrollment_id, step_id)
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_rem_enroll ON reminder_enrollments (tenant_id, status)');

  // 回答フォーム（アンケート/事前問診等。公開ページ /f/:id で回答→タグ付与）
  db.exec(`CREATE TABLE IF NOT EXISTS forms (
    id          TEXT PRIMARY KEY,
    tenant_id   TEXT NOT NULL,
    name        TEXT NOT NULL,
    title       TEXT,
    description TEXT,
    fields_json TEXT NOT NULL,              -- [{label, type(text|textarea|select|radio), options[], required}]
    tag         TEXT,                        -- 回答時に友だちへ付与するタグ
    active      INTEGER NOT NULL DEFAULT 1,
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS form_answers (
    id           TEXT PRIMARY KEY,
    form_id      TEXT NOT NULL,
    tenant_id    TEXT NOT NULL,
    line_user_id TEXT,                       -- 署名付きURL経由なら友だち特定済み
    answers_json TEXT NOT NULL,
    created_at   INTEGER NOT NULL
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_form_answers ON form_answers (tenant_id, form_id, created_at)');

  // 配信内リンクのタップ計測（短縮URL /r/:id。友だち別クリックも記録）
  db.exec(`CREATE TABLE IF NOT EXISTS tracked_urls (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    dest_url   TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS url_clicks (
    id           TEXT PRIMARY KEY,
    url_id       TEXT NOT NULL,
    tenant_id    TEXT NOT NULL,
    line_user_id TEXT,                       -- 署名付きURL経由なら友だち特定済み
    created_at   INTEGER NOT NULL
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_url_clicks ON url_clicks (tenant_id, url_id, created_at)');

  // メッセージテンプレート（定型文）
  db.exec(`CREATE TABLE IF NOT EXISTS message_templates (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    text       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );`);

  // 画像ホスティング（配信・カルーセル用。LINEはhttpsの画像URL必須のため自前配信）
  db.exec(`CREATE TABLE IF NOT EXISTS short_urls (
    code       TEXT PRIMARY KEY,           -- /s/<code>
    tenant_id  TEXT NOT NULL,
    url        TEXT NOT NULL,
    created_at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_short_urls_tenant_url ON short_urls(tenant_id, url)');
  db.exec(`CREATE TABLE IF NOT EXISTS short_clicks (
    id           TEXT PRIMARY KEY,
    code         TEXT NOT NULL,
    tenant_id    TEXT NOT NULL,
    line_user_id TEXT,                     -- 遷移先URLの u トークンから特定できた友だち
    created_at   INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_short_clicks_code ON short_clicks(code)');
  db.exec(`CREATE TABLE IF NOT EXISTS images (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    mime       TEXT NOT NULL,
    data       BLOB NOT NULL,
    created_at INTEGER NOT NULL
  );`);

  // 広告費の手入力（ROIダッシュボード: CPA算出用。媒体×月）
  db.exec(`CREATE TABLE IF NOT EXISTS ad_costs (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    media      TEXT NOT NULL,               -- meta / tiktok / google / other（linksのmediaと対応）
    month      TEXT NOT NULL,               -- YYYY-MM
    amount     INTEGER NOT NULL,            -- 円
    created_at INTEGER NOT NULL,
    updated_at INTEGER,
    UNIQUE(tenant_id, media, month)
  );`);

  // 配信の画像添付（テキスト+画像1枚）
  addCol('broadcasts', 'image_url', 'image_url TEXT');
  // 配信文面の「お店の承認」。LINEでお送りして、返事をいただいてから送る運用に使う。
  addCol('broadcasts', 'approval_state', "approval_state TEXT NOT NULL DEFAULT 'none'"); // none / pending / approved
  addCol('broadcasts', 'approval_sent_at', 'approval_sent_at INTEGER');
  addCol('broadcasts', 'approved_at', 'approved_at INTEGER');
  addCol('step_messages', 'image_url', 'image_url TEXT');

  // リッチメニューのタグ別出し分け（audience_tag=NULLなら全員デフォルト）
  addCol('rich_menus', 'audience_tag', 'audience_tag TEXT');

  // リマインダ: 基準日の時刻（HH:MM）。予約の「◯時から」を本文に差し込むために保持
  addCol('reminder_enrollments', 'base_time', 'base_time TEXT');
  addCol('reminder_enrollments', 'answer_id', 'answer_id TEXT'); // 時間枠の予約（slots.js）から入れたお知らせ。予約1件に1つ

  // 使い方ツアー（初回チュートリアル）を見終えた時刻。NULLなら初回ログイン時に自動表示
  addCol('tenants', 'tutorial_seen_at', 'tutorial_seen_at INTEGER');

  // 計測専用モード（silent_mode）。
  // 公式LINEの応答を他のツールが担っていて、Keiroは計測だけを担当する院で使う。
  // 1のとき Keiro は一切メッセージを送らない（あいさつ・自動応答・会話ボット・
  // ステップ配信・リッチメニュー適用をすべて行わない）。記録と突合だけを行う。
  // 既定は0＝これまでどおりの挙動なので、既存の院には影響しない。
  addCol('tenants', 'silent_mode', 'silent_mode INTEGER NOT NULL DEFAULT 0');

  // ステップ配信の送信時タグ条件（cond_tag指定時: has=タグ有なら送る / not=タグ無なら送る。NULL=常に送る）
  addCol('step_messages', 'cond_tag', 'cond_tag TEXT');
  addCol('step_messages', 'cond_mode', 'cond_mode TEXT');
  addCol('forms', 'confirm_text', 'confirm_text TEXT');
  addCol('forms', 'done_text', 'done_text TEXT'); // 送信完了画面に出す追加文（例: 当日の連絡方法）
  // 回答を広告の成果としてMetaへ送るか（''=送らない / 'Schedule'=予約 / 'Lead'=問い合わせ）2026-10-06
  addCol('forms', 'meta_event', 'meta_event TEXT');
  // 予約の前払い管理（クリスマスケーキ等）2026-10-09
  addCol('tenants', 'closed_dates', 'closed_dates TEXT');       // お店のお休み（"YYYY-MM-DD"のJSON配列）。予約の受け取り日で選べない日
  addCol('forms', 'opens_at', 'opens_at INTEGER');              // この時刻までは「受付開始前」の画面（null=すぐ受付）
  addCol('forms', 'image_url', 'image_url TEXT');               // フォームの上に出す画像（ケーキの一覧など・httpsのみ）
  addCol('forms', 'closes_at', 'closes_at INTEGER');            // この時刻を過ぎたら受付終了（null=締切なし）
  addCol('form_answers', 'paid_at', 'paid_at INTEGER');         // 代済にした時刻（null=代未）
  addCol('form_answers', 'cancelled_at', 'cancelled_at INTEGER'); // キャンセルにした時刻（null=有効）。予約は消さずに残す
  addCol('form_answers', 'picked_up_at', 'picked_up_at INTEGER'); // お渡し当日に「来店済み」にした時刻（null=来店未）
  // 時間枠の予約（slots.js）：枠の日にち・時刻・お店が確定にした時刻
  addCol('form_answers', 'slot_ymd', 'slot_ymd TEXT');
  addCol('form_answers', 'slot_time', 'slot_time TEXT');
  addCol('form_answers', 'confirmed_at', 'confirmed_at INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS idx_form_answers_slot ON form_answers(form_id, slot_ymd)');
  db.exec(`CREATE TABLE IF NOT EXISTS form_slot_blocks (
    form_id TEXT NOT NULL, tenant_id TEXT NOT NULL, ymd TEXT NOT NULL,
    time TEXT NOT NULL,                      -- "9:00"／その日の全部を止めるときは "*"
    created_at INTEGER NOT NULL, PRIMARY KEY (form_id, ymd, time));`);
  addCol('form_answers', 'submit_key', 'submit_key TEXT');       // 同じ送信の重複を見分ける印（画面ごとの合言葉＋中身の要約）。再読み込みで同じ予約が二重に入らないようにする
  db.exec('CREATE INDEX IF NOT EXISTS idx_form_answers_submit_key ON form_answers(form_id, submit_key)');
  addCol('form_answer_ops', 'device_id', 'device_id TEXT');   // 操作した端末（staff_devices.id）
  addCol('form_answer_ops', 'staff_name', 'staff_name TEXT'); // そのときのお名前（あとで名前を変えても、履歴は押したときのまま）
  // 履歴を取り始める前の操作も、残っている時刻から履歴に写す（足すだけ・何度流しても同じ）
  for (const [action, col] of [['paid', 'paid_at'], ['cancel', 'cancelled_at'], ['came', 'picked_up_at']]) {
    db.exec(`INSERT OR IGNORE INTO form_answer_ops (id, tenant_id, form_id, answer_id, action, at, ip, ua)
      SELECT 'fop_bf_${action}_' || a.id, a.tenant_id, a.form_id, a.id, '${action}', a.${col}, NULL, NULL FROM form_answers a
      WHERE a.${col} IS NOT NULL AND NOT EXISTS (SELECT 1 FROM form_answer_ops o WHERE o.answer_id = a.id AND o.action = '${action}' AND o.at = a.${col})`);
  }
  db.exec(`INSERT OR IGNORE INTO form_answer_ops (id, tenant_id, form_id, answer_id, action, at, ip, ua)
    SELECT 'fop_bf_edit_' || c.id, c.tenant_id, c.form_id, c.answer_id, 'edit', c.changed_at, NULL, NULL FROM form_answer_changes c
    WHERE NOT EXISTS (SELECT 1 FROM form_answer_ops o WHERE o.answer_id = c.answer_id AND o.action = 'edit' AND o.at = c.changed_at)`);
  addCol('tenants', 'staff_token', 'staff_token TEXT');
  addCol('forms', 'pay_due_at', 'pay_due_at INTEGER');           // お支払いの締め切り（お知らせの文面に出す）
  addCol('forms', 'remind_dates', 'remind_dates TEXT');           // 代未の方へお知らせを送る日（JSONの "YYYY-MM-DD" の並び・JST）
  addCol('forms', 'remind_hour', 'remind_hour INTEGER');          // その日の何時以降に送るか（既定10時）
  addCol('forms', 'remind_text', 'remind_text TEXT');             // お知らせの文面（空なら既定の文面）
  addCol('tenants', 'owner_claim_issued_at', 'owner_claim_issued_at INTEGER'); // 管理画面から発行した合言葉の時刻（24時間だけ、登録済みの通知先の変更に使える）         // スタッフ用の予約一覧のURL鍵（お客様向けのpublic_tokenとは別）
  addCol('coupons', 'valid_days', 'valid_days INTEGER');
  addCol('birthday_campaigns', 'days_before', 'days_before INTEGER NOT NULL DEFAULT 0');
  addCol('bot_choices', 'set_birthday', 'set_birthday TEXT'); // タップで友だちの誕生日(MM-DD)を登録（誕生月ボタン用）
  addCol('tenants', 'line_webhook_prev_url', 'line_webhook_prev_url TEXT'); // Webhookの送り先をKeiroへ切り替える前の値（戻すため・2026-10-25）
  addCol('tenants', 'meta_ads_off', 'meta_ads_off INTEGER DEFAULT 0'); // 1=Instagram・Facebook広告を出さないお店（Metaの成果連携を「プロ機能一式」の必須から外す）
  addCol('tenants', 'notice_mail_off', 'notice_mail_off INTEGER DEFAULT 0'); // 1=通知先LINEがあるときは新着通知メールを送らない（LINEだけにする）
  // 来店カード（お客様が受付のQRを読む→合言葉が届く→ポイント）2026-10-22 BORDER様
  addCol('stamp_cards', 'trigger_keyword', 'trigger_keyword TEXT');        // 受付のQRで送られる合言葉（完全一致）。空ならスタッフが押すだけのカード
  addCol('stamp_cards', 'min_interval_hours', 'min_interval_hours INTEGER'); // 次のポイントまで空ける時間（12＝1日1回の目安）
  addCol('stamp_cards', 'first_tag', 'first_tag TEXT');                    // 初めてポイントが付いた人に付ける目印（例: 来店）
  addCol('stamp_cards', 'first_campaign_id', 'first_campaign_id TEXT');    // 初めてポイントが付いた人を登録するステップ配信
  addCol('stamp_cards', 'style', 'style TEXT');                            // カードの見た目（poker=黒と金のチップ）
  addCol('stamp_cards', 'logo_url', 'logo_url TEXT');                      // カードの上に出すロゴ（https）
  addCol('stamp_records', 'total_stamps', 'total_stamps INTEGER NOT NULL DEFAULT 0'); // これまでのポイントの合計（来店回数）
  addCol('stamp_cards', 'prev_trigger_keyword', 'prev_trigger_keyword TEXT'); // ひとつ前の合言葉（送られたら「使えなくなりました」と返す）2026-10-24
  addCol('stamp_records', 'too_soon_notified_at', 'too_soon_notified_at INTEGER'); // 12時間以内の重ね送りをお店へ知らせた時刻（同じ人は12時間に1回まで）2026-10-29
  addCol('stamp_records', 'rewards_used', 'rewards_used INTEGER NOT NULL DEFAULT 0'); // 達成の特典を使った回数
  db.exec(`CREATE TABLE IF NOT EXISTS stamp_reward_uses (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, card_id TEXT NOT NULL, friend_id TEXT NOT NULL,
    used_at INTEGER NOT NULL, undone_at INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_stamp_reward_uses_rec ON stamp_reward_uses(card_id, friend_id)');

  // 回数券・コース（2026-12-12 tickets.js）。残り回数は ticket_uses を数えて出す（表を書き換えない）
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_plans (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'ticket',   -- ticket=○回券 / course=月○回まで
    name TEXT NOT NULL,
    total_count INTEGER,                   -- 回数券の回数
    per_month INTEGER,                     -- コースの月の上限
    valid_days INTEGER,                    -- 発行日から何日使えるか（NULL=期限なし）
    price INTEGER, unit_price INTEGER,     -- 券の料金・通常1回の料金（お得の表示用・任意）
    note TEXT, notify_use INTEGER NOT NULL DEFAULT 0, -- 1=使うたびにLINEで残りを知らせる（通数を使う）
    active INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_plans_tenant ON ticket_plans(tenant_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_holdings (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, plan_id TEXT NOT NULL, friend_id TEXT NOT NULL,
    kind TEXT NOT NULL, name TEXT NOT NULL,          -- 発行した時点の中身を写す（種類を後で直しても手元の券は変わらない）
    total_count INTEGER, per_month INTEGER,
    issued_at INTEGER NOT NULL, expires_at INTEGER, canceled_at INTEGER, note TEXT)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_holdings_friend ON ticket_holdings(tenant_id, friend_id)');
  db.exec(`CREATE TABLE IF NOT EXISTS ticket_uses (
    id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, holding_id TEXT NOT NULL, friend_id TEXT NOT NULL,
    used_at INTEGER NOT NULL, month_key TEXT NOT NULL, used_by TEXT, undone_at INTEGER)`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_ticket_uses_holding ON ticket_uses(holding_id, month_key)');
  addCol('tenants', 'owner_claim_code', 'owner_claim_code TEXT'); // この合言葉を自店LINEへ送った人を通知先（オーナー）に登録 // 誕生日の何日前に送るか（0=当日） // 友だち追加日から何日有効か（expires_at が無いときに使う） // フォーム送信後にLINEへ送る受付確認文（任意）

  // タグセグメント（タグのAND/OR組合せを保存→一斉配信の対象に使う）
  db.exec(`CREATE TABLE IF NOT EXISTS segments (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    name       TEXT NOT NULL,
    mode       TEXT NOT NULL DEFAULT 'and',  -- and | or
    tags       TEXT NOT NULL,                -- カンマ区切り
    created_at INTEGER NOT NULL,
    updated_at INTEGER
  );`);

  // 空き枠おしらせ配信（予約システムの空き枠フィード連動・頻度制御つき）
  db.exec(`CREATE TABLE IF NOT EXISTS vacancy_settings (
    tenant_id      TEXT PRIMARY KEY,
    enabled        INTEGER NOT NULL DEFAULT 0,
    feed_url       TEXT NOT NULL DEFAULT '',
    send_hour      INTEGER NOT NULL DEFAULT 10,   -- JST
    audience_type  TEXT NOT NULL DEFAULT 'all',
    audience_value TEXT,
    template       TEXT,
    min_gap_hours  INTEGER NOT NULL DEFAULT 72,   -- 前回送信からの最短間隔
    weekly_cap     INTEGER NOT NULL DEFAULT 2,    -- 直近7日の送信上限
    last_sent_at   INTEGER,
    updated_at     INTEGER
  );`);
  db.exec(`CREATE TABLE IF NOT EXISTS vacancy_sends (
    id         TEXT PRIMARY KEY,
    tenant_id  TEXT NOT NULL,
    ok         INTEGER NOT NULL,
    detail     TEXT,
    created_at INTEGER NOT NULL
  );`);
  db.exec('CREATE INDEX IF NOT EXISTS idx_vacancy_sends ON vacancy_sends (tenant_id, ok, created_at)');

  // 誕生日配信の二重送信防止（プロセス再起動・複数回起動でも年1回だけ送る）
  db.exec(`CREATE TABLE IF NOT EXISTS birthday_sends (
    id           TEXT PRIMARY KEY,
    tenant_id    TEXT NOT NULL,
    campaign_id  TEXT NOT NULL,
    line_user_id TEXT NOT NULL,
    year         INTEGER NOT NULL,
    sent_at      INTEGER NOT NULL,
    UNIQUE(campaign_id, line_user_id, year)
  );`);

  // お客様レポート（2026-12-03・CODE/お客様レポート_仕様.md）。既存の monthly_reports とは別の表。
  // 月曜9:00の「今週のレポートができました」を送った記録（1院1週1通・取りこぼしの送り直しに使う）
  db.exec(`CREATE TABLE IF NOT EXISTS weekly_report_notices (
    id              TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    week            TEXT NOT NULL,          -- 対象の週の月曜（日本時間 'YYYY-MM-DD'）
    status          TEXT NOT NULL,          -- sent / already / no_recipient / error
    detail          TEXT,                   -- 失敗の理由（本文は入れない）
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER,
    sent_at         INTEGER,
    created_at      INTEGER NOT NULL,
    UNIQUE(tenant_id, week)
  );`);
  // 25日の報告の下書きを通知ハブへ登録した記録（1院1期間1件）
  db.exec(`CREATE TABLE IF NOT EXISTS monthly_report_drafts (
    id              TEXT PRIMARY KEY,
    tenant_id       TEXT NOT NULL,
    period_from     TEXT NOT NULL,          -- 期間の初日（日本時間 'YYYY-MM-DD'）
    status          TEXT NOT NULL,          -- sent / already / no_recipient / error
    detail          TEXT,
    attempts        INTEGER NOT NULL DEFAULT 0,
    last_attempt_at INTEGER,
    sent_at         INTEGER,
    created_at      INTEGER NOT NULL,
    UNIQUE(tenant_id, period_from)
  );`);
}

/**
 * DBを開いてスキーマ適用＋マイグレーション。
 * @param {string} dbPath  ':memory:' または ファイルパス
 */
function openDb(dbPath) {
  if (dbPath && dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath || ':memory:');
  // 画面に出すクリック数は人のクリックだけにする（botua.js isHumanClick）。記録は消さない。
  db.function('keiro_human', { deterministic: true }, (ua, ip) => (require('./botua').isHumanClick(ua, ip) ? 1 : 0));
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  migrate(db);     // 既存テーブルへ tenant_id 等を追加
  db.exec(INDEXES); // 列が揃ってからインデックス作成
  return db;
}

module.exports = { openDb, SCHEMA };
