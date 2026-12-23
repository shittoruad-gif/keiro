'use strict';

// 解約の自動処理（2026-12-23 三上様「できるだけこちらの工数が少なくなる方向で」）。
//
// 対象は 2026-12 からのお申し込み（tenants.course あり）だけ。それより前のお客様は契約書の定めがあるので、これまでどおり運営が対応する。
//   LINE構築を頼む      … 申請したらすぐ課金を止める。30日無料の間なら月額は0円
//   Keiroではじめる・ライト … 最低6か月（支払い6回）。途中の申請は受け付けておき、6回目の支払いのあとで止める。違約金の請求はしない
// どちらも、支払い済みの期間が終わるまでは使える（tenants.paid_until）。
// 止められたと確認できたときだけ「解約済み」にする。確認できなければ1時間ごとにやり直し、運営へ1日1回知らせる。
const config = require('./config');
const logger = require('./logger');
const mailer = require('./mailer');
const billing = require('./billing');
const univapay = require('./univapay');

const MIN_PAYMENTS = 6; // 規約 第4条の3
const DAY = 24 * 3600 * 1000;

const paidCount = (db, tenantId) => db.prepare('SELECT COUNT(*) n FROM payments WHERE tenant_id = ? AND amount IN (?, ?)').get(tenantId, Number(config.planAmounts.pro), Number(config.planAmounts.light)).n;
const liveSubs = (db, tenantId) => db.prepare("SELECT * FROM subscriptions WHERE tenant_id = ? AND status <> 'canceled'").all(tenantId);

/** 最低利用期間まで、あと何回の支払いが残っているか（0なら、いま止めてよい）。 */
function remainingPayments(db, tenant) {
  if (tenant.course !== 'keiro' && tenant.course !== 'light') return 0;
  const paid = paidCount(db, tenant.id);
  return paid === 0 ? 0 : Math.max(0, MIN_PAYMENTS - paid);
}

/** 1か月後の同じ日。31日の支払いなら、翌月の末日。 */
function addMonth(ts) {
  const d = new Date(ts);
  const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()));
  return d.getTime();
}

/** 課金を止める。UnivaPay側で止まったと確認できたときだけ true。 */
async function stopSubscription(id) {
  if (!id || !univapay.enabled()) return false;
  const r = await univapay.cancelSubscription(id);
  if (r.ok) return true;
  const now = await univapay.getSubscription(id);
  return !!(now.ok && now.json && ['canceled', 'completed'].includes(String(now.json.status).toLowerCase()));
}

const running = new Set();
/** 受け付けた解約を進める。戻り値: done / scheduled / failed / none */
async function run(db, tenantId, now = Date.now()) {
  if (running.has(tenantId)) return 'scheduled';
  running.add(tenantId);
  try {
    const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(tenantId);
    if (!tenant || !tenant.cancel_pending_at) return 'none';
    if (remainingPayments(db, tenant) > 0) return 'scheduled';
    try {
      for (const sub of liveSubs(db, tenant.id)) {
        if (!(await stopSubscription(sub.univapay_subscription_id))) throw new Error('UnivaPayで課金の停止を確認できませんでした');
        billing.upsertSubscription(db, { tenantId: tenant.id, univapaySubId: sub.univapay_subscription_id, status: 'canceled' });
      }
    } catch (e) {
      logger.error('auto cancel failed', { tenant_id: tenant.id, err: String((e && e.message) || e) });
      if (now - (tenant.cancel_alert_at || 0) > DAY) {
        db.prepare('UPDATE tenants SET cancel_alert_at = ? WHERE id = ?').run(now, tenant.id);
        await mailer.sendMail({
          to: config.operator.email,
          subject: `[Keiro] ⚠️ 解約の自動停止に失敗: ${tenant.name || tenant.email}`,
          text: `${tenant.name || ''}（${tenant.email}）の課金を止められませんでした。\n1時間ごとに自動でやり直します。このお知らせが翌日も届いたら、UnivaPayの管理画面で止めてください。`,
        }).catch(() => {});
      }
      return 'failed';
    }
    const last = db.prepare('SELECT MAX(created_at) t FROM payments WHERE tenant_id = ?').get(tenant.id).t;
    const until = Math.max(last ? addMonth(last) : 0, tenant.trial_ends_at || 0);
    db.prepare('UPDATE tenants SET cancel_pending_at = NULL, cancel_alert_at = NULL, paid_until = ?, updated_at = ? WHERE id = ?').run(until, now, tenant.id);
    billing.syncTenantStatus(db, tenant.id);
    logger.info('auto cancel done', { tenant_id: tenant.id, paid_until: until });
    await mailer.sendMail({
      to: tenant.email,
      subject: '【Keiro】解約の手続きが完了しました',
      text: `${tenant.name || 'ご担当者'} 様\n\nKeiroの解約の手続きが完了しました。今後、月額のお支払いはありません。\n`
        + (until > now ? `${new Date(until).toLocaleDateString('ja-JP', { timeZone: 'Asia/Tokyo' })}までは、これまでどおりお使いいただけます。\n` : '')
        + '公式LINEのアカウントは、そのままお客様のものとしてお使いいただけます。\n\nご利用ありがとうございました。\n\n──────────\n株式会社しっとる（Keiro）',
    }).catch(() => {});
    return 'done';
  } finally { running.delete(tenantId); }
}

/** 解約の申請を受ける。 */
function request(db, tenantId, now = Date.now()) {
  db.prepare('UPDATE tenants SET cancel_pending_at = COALESCE(cancel_pending_at, ?), updated_at = ? WHERE id = ?').run(now, now, tenantId);
  return run(db, tenantId, now);
}

/** 解約の予定を取り消す（課金を止める前だけ）。 */
function withdraw(db, tenantId) {
  if (running.has(tenantId)) return false;
  return db.prepare('UPDATE tenants SET cancel_pending_at = NULL, cancel_alert_at = NULL WHERE id = ? AND cancel_pending_at IS NOT NULL').run(tenantId).changes > 0;
}

/** 1時間ごと：受け付け済みの解約を進める。 */
async function processPending(db, now = Date.now()) {
  for (const t of db.prepare('SELECT id FROM tenants WHERE cancel_pending_at IS NOT NULL').all()) await run(db, t.id, now);
}

module.exports = { MIN_PAYMENTS, remainingPayments, liveSubs, request, withdraw, processPending, addMonth };
