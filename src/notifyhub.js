'use strict';

/**
 * しっとる通知ハブ（notify.s-toru.com）への送信。
 *
 * なぜ使うか:
 *   月次レポートはこれまでメールだけだった。メールは開かれないことが多く、
 *   「使っている実感」を届けるという目的を果たしきれていない。
 *   LINEなら開封される。ただし院ごとにLINEチャネルを用意すると、
 *   ご契約のたびに設定作業が発生する（＝人件費が乗る）。
 *   そこで、しっとる共通の「お知らせ用」公式LINEを1つだけ持つハブに寄せる。
 *   Keiroは「どのご契約（code）へ、どんな本文を」だけ伝えればよい。
 *
 *   注意: ここで言うLINEは「しっとるからお客様（院長）へのお知らせ」用。
 *   院が自分の患者さんへ送るLINE（Keiro本来の機能）とは別物。混同しないこと。
 *
 * 環境変数（未設定なら静かに無効。既存の動きは何も変わらない）:
 *   NOTIFY_HUB_URL … 例 https://notify.s-toru.com
 *   NOTIFY_HUB_KEY … ハブの送信APIキー
 *
 * 別の公式LINEへ回すお店（2026-12-30 三上様「ムーブアクトの分はしっとるのLINEに混ぜない」）:
 *   ALT_NOTIFY_TENANTS … 回すお店のID（カンマ区切り）。3つそろったときだけ働く
 *   ALT_NOTIFY_URL / ALT_NOTIFY_KEY … 送り先の受け口と鍵（/notify と同じ形で受け取る）
 */
const config = require('./config');
const logger = require('./logger');

function enabled() {
  return Boolean(config.notifyHub.url && config.notifyHub.key);
}

/** このお店だけ別の公式LINEへ送るときの送り先。無ければ null（今までどおりハブ）。 */
function altRoute(tenant) {
  const url = process.env.ALT_NOTIFY_URL || '';
  const key = process.env.ALT_NOTIFY_KEY || '';
  const ids = (process.env.ALT_NOTIFY_TENANTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return url && key && ids.includes(tenant.id) ? { url, key } : null;
}

async function call(path, method, body, route = config.notifyHub) {
  const url = route.url.replace(/\/+$/, '') + path;
  const res = await fetch(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer ' + route.key,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text().catch(() => '');
  let json = null;
  try { json = JSON.parse(text); } catch { /* JSONでない応答はそのまま扱う */ }
  return { ok: res.ok, status: res.status, text, json };
}

/**
 * この院ぶんの宛先をハブに作り、お客様にお渡しする連携リンクを返す。
 * コードはハブ側で推測できない文字列が発行される（こちらでは決めない）。
 * すでに code を持っている院は、お店の名前とサービス一覧の更新だけ行う。
 */
async function ensureRecipient(db, tenant) {
  if (!enabled()) return { skipped: true, reason: 'ハブ未設定' };
  const services = [{ name: 'Keiro（ダッシュボード）', url: config.baseUrl + '/app' }];
  const body = { shopName: tenant.name || tenant.email, services };
  if (tenant.notify_code) body.code = tenant.notify_code;

  const r = await call('/recipients', 'POST', body);
  if (!r.ok || !r.json || !r.json.code) {
    logger.warn('通知ハブへの宛先登録に失敗', { tenant_id: tenant.id, status: r.status, body: r.text.slice(0, 200) });
    return { ok: false, status: r.status };
  }
  db.prepare('UPDATE tenants SET notify_code = ?, notify_link = ? WHERE id = ?')
    .run(r.json.code, r.json.linkUrl || null, tenant.id);
  return { ok: true, code: r.json.code, linkUrl: r.json.linkUrl };
}

/**
 * この院のLINEへ本文を送る。
 * dedupeKey を渡すと、同じものは二度送られない（ハブ側で弾く）。
 *
 * 戻り値の sent が false でも呼び出し側は失敗扱いにしないこと。
 * 「まだ連携が済んでいない院」は正常な状態であり、メールは別途届いているため。
 */
async function notify(tenant, text, dedupeKey) {
  if (!enabled()) return { sent: false, reason: 'ハブ未設定' };
  if (!tenant.notify_code) return { sent: false, reason: '宛先コード未発行' };

  const r = await call('/notify', 'POST', {
    code: tenant.notify_code,
    service: 'keiro',
    text,
    dedupeKey,
  }, altRoute(tenant) || undefined);
  if (r.status === 409) {
    // まだ院が連携リンクを開いていない。ハブ側から運営に案内が飛ぶので、ここでは記録だけ。
    logger.info('通知ハブ: この院はまだLINE連携が済んでいない', { tenant_id: tenant.id });
    return { sent: false, reason: '未連携' };
  }
  if (!r.ok) {
    logger.warn('通知ハブへの送信に失敗', { tenant_id: tenant.id, status: r.status, body: r.text.slice(0, 200) });
    return { sent: false, reason: 'エラー', status: r.status };
  }
  if (r.json && r.json.skipped) return { sent: false, reason: '送信済み' };
  return { sent: true };
}

/**
 * 25日の報告の下書きを登録する（POST /drafts）。お客様へはまだ送られない。
 * 三上様が通知ハブの確認ページでOKを押したときに初めて送られる。
 * 同じ code＋service＋period は1件だけ（2回目は 409）。
 * body には数字と店舗単位の事実だけを入れること（個人情報を入れない）。
 */
async function submitDraft(body) {
  if (!enabled()) return { ok: false, status: 0, reason: 'ハブ未設定' };
  const r = await call('/drafts', 'POST', body);
  if (!r.ok && r.status !== 409) {
    logger.warn('通知ハブへの下書き登録に失敗', { status: r.status, body: r.text.slice(0, 200) });
  }
  return { ok: r.ok, status: r.status };
}

module.exports = { enabled, ensureRecipient, notify, submitDraft };
