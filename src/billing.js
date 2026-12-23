'use strict';

const config = require('./config');
const { newId } = require('./sign');

const DAY = 24 * 3600 * 1000;

/** 既定プランを用意（無ければ作成）して返す。 */
function ensureDefaultPlan(db) {
  let plan = db.prepare('SELECT * FROM plans WHERE active = 1 ORDER BY created_at ASC LIMIT 1').get();
  if (!plan) {
    const id = newId('pln');
    db.prepare(
      `INSERT INTO plans (id, name, amount, interval, active, created_at) VALUES (?, ?, ?, 'month', 1, ?)`
    ).run(id, config.defaultPlan.name, config.defaultPlan.amount, Date.now());
    plan = db.prepare('SELECT * FROM plans WHERE id = ?').get(id);
  }
  return plan;
}

function latestSubscription(db, tenantId) {
  return db.prepare(
    'SELECT * FROM subscriptions WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 1'
  ).get(tenantId);
}

/** テナントの利用プラン情報（プロ標準 / ライト）。tenant.plan 未設定は 'pro' 扱い。 */
function planInfo(tenant) {
  const key = (tenant && tenant.plan) === 'light' ? 'light' : 'pro';
  const amount = key === 'light' ? config.planAmounts.light : config.planAmounts.pro;
  const name = key === 'light' ? '旧料金のプラン' : 'Keiro';
  return { key, name, amount };
}

/**
 * プラン別の機能制限（契約書 別紙「プラン別 機能一覧」と対応）。
 * operatorは常にプロ相当。数値はnull=無制限。
 */
function planLimits(tenant) {
  const pro = !tenant || tenant.role === 'operator' || planInfo(tenant).key === 'pro';
  return pro ? {
    key: 'pro',
    maxStepCampaigns: null,  // ステップ配信シナリオ数
    maxLinks: null,          // 計測リンク本数
    broadcastMonthly: null,  // 一斉配信 月間回数（目安）
    metaCv: true,            // Meta広告CV連携
    roiDashboard: true,      // ROIダッシュボード（詳細分析）
    bot: true,               // 会話ボット
    reminders: true,         // リマインダ配信
    forms: true,             // 回答フォーム
    inbox: true,             // 1:1チャット受信箱
    scoring: true,           // スコアリング
    csvExport: true,         // CSVエクスポート
    richmenuByTag: true,     // タグ別リッチメニュー出し分け
    vacancy: true,           // 空き枠おしらせ配信（予約システム連動）
  } : {
    key: 'light',
    maxStepCampaigns: 2,
    maxLinks: 3,
    broadcastMonthly: 4,     // 「目安」＝超過はブロックせず警告のみ
    metaCv: false,
    roiDashboard: false,
    bot: false,
    reminders: false,
    forms: false,
    inbox: false,
    scoring: false,
    csvExport: false,
    richmenuByTag: false,
    vacancy: false,
  };
}

/**
 * テナントの課金状態。operatorは常にactive、トライアル中もactive。
 * 無料期間は tenant.trial_ends_at（パスコード適用時に設定）を優先し、無ければ created_at + TRIAL_DAYS。
 * @returns {{active:boolean, status:string, inTrial:boolean, trialEndsAt:number, subscription:object|null}}
 */
function subscriptionState(db, tenant) {
  const trialEndsAt = tenant.trial_ends_at || ((tenant.created_at || Date.now()) + config.trialDays * DAY);
  const inTrial = Date.now() < trialEndsAt;
  const sub = latestSubscription(db, tenant.id);
  const subActive = !!sub && sub.status === 'active';

  let status;
  if (tenant.role === 'operator') status = 'operator';
  else if (subActive) status = 'active';
  else if (inTrial) status = 'trialing';    // 無料期間中は解約(canceled)でも期間満了まではトライアル扱い
  else if (sub) status = sub.status;        // 期間終了後: past_due / canceled 等
  else status = 'none';

  // 無料期間中はカード未登録でも解約後でも計測を止めない（解約＝満了後に自動課金しないだけ）。
  // 解約後も、支払い済みの期間が終わるまでは使える（src/cancel.js が paid_until を入れる）
  const paidLeft = !!sub && sub.status === 'canceled' && Date.now() < (tenant.paid_until || 0);
  const active = tenant.role === 'operator' || subActive || inTrial || paidLeft;
  return { active, status, inTrial, trialEndsAt, subscription: sub || null };
}

/** 計測（/c, /webhook）を稼働させてよいか。停止テナント/失効は止める。 */
function isMeasurementActive(db, tenant) {
  if (!tenant) return false;
  if (tenant.status === 'suspended') return false;
  return subscriptionState(db, tenant).active;
}

/** UnivaPayのサブスクをDBへ反映（作成/更新）。 */
function upsertSubscription(db, { tenantId, planId, univapaySubId, status, currentPeriodEnd }) {
  const existing = univapaySubId
    ? db.prepare('SELECT * FROM subscriptions WHERE univapay_subscription_id = ?').get(univapaySubId)
    : null;
  const now = Date.now();
  if (existing) {
    db.prepare(
      `UPDATE subscriptions SET status = ?, current_period_end = COALESCE(?, current_period_end), updated_at = ? WHERE id = ?`
    ).run(status, currentPeriodEnd || null, now, existing.id);
    return db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(existing.id);
  }
  const id = newId('sub');
  db.prepare(
    `INSERT INTO subscriptions (id, tenant_id, plan_id, univapay_subscription_id, status, current_period_end, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, tenantId, planId || null, univapaySubId || null, status, currentPeriodEnd || null, now, now);
  return db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id);
}

/** UnivaPayの契約ID（サブスクID）がすでに紐づいている店舗。メールの入っていない継続課金の通知で使う。 */
function findTenantBySubscriptionId(db, univapaySubId) {
  if (!univapaySubId) return null;
  return db.prepare(
    `SELECT t.* FROM subscriptions s JOIN tenants t ON t.id = s.tenant_id
      WHERE s.univapay_subscription_id = ? AND t.role = 'tenant' ORDER BY s.created_at LIMIT 1`
  ).get(univapaySubId) || null;
}

function recordPayment(db, { tenantId, subscriptionId, chargeId, amount, status, raw }) {
  // 同一チャージIDは二重記録しない（idx_payments_charge のUNIQUEと併せ、再送・再起動での二重計上を防ぐ）。
  db.prepare(
    `INSERT OR IGNORE INTO payments (id, tenant_id, subscription_id, univapay_charge_id, amount, status, raw, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(newId('pay'), tenantId, subscriptionId || null, chargeId || null, amount || null, status || null,
    raw ? (typeof raw === 'string' ? raw : JSON.stringify(raw)) : null, Date.now());
}

/** サブスク状態に応じて tenant.status を同期（active→active, canceled/past_due→suspended）。 */
function syncTenantStatus(db, tenantId) {
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
  if (!tenant || tenant.role === 'operator') return;
  // 運営が手動停止（規約違反対応等）したテナントは、決済イベントで勝手にactiveへ戻さない。
  if (tenant.manual_hold) {
    if (tenant.status !== 'suspended') db.prepare('UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?').run('suspended', Date.now(), tenantId);
    return;
  }
  const st = subscriptionState(db, tenant);
  const newStatus = st.active ? 'active' : 'suspended';
  if (tenant.status !== newStatus) {
    db.prepare('UPDATE tenants SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, Date.now(), tenantId);
  }
}

module.exports = {
  findTenantBySubscriptionId,
  ensureDefaultPlan, latestSubscription, subscriptionState, planInfo, planLimits,
  isMeasurementActive, upsertSubscription, recordPayment, syncTenantStatus,
};
