'use strict';

/**
 * 見張り：お店やお客様から知らされる前に、運営（しっとる）が気づくための仕組み。
 *
 * なぜ要るか（2026-12-04 モンテローザ様）:
 *   同じ予約が二重・三重に入っていたこと、お支払いがまだの方に「お支払いを確認しました」が届いたことを、
 *   お店からの報告で初めて知った。記録を見れば分かることは、先に見つけて知らせる。
 *
 * 見つけるもの:
 *   - 同じ方の予約が重なっていそう（中身が同じ／10分以内に続けて・同じ受け取り日）
 *   - 同じ送信がもう一度届いたので止めた（二重送信の歯止めが働いた）
 *   - 代済・キャンセル・来店済みの取り消し（押し間違いの可能性）
 *   - 予約一覧に新しい端末が登録された／端末が止められた
 *   - お客様への自動のLINE（受付・お支払い確認など）が送れなかった
 *   - お客様から、不安・行き違いを思わせる文が届いた
 *
 * 止め方: 環境変数 WATCH_OFF=1 で定期の見張りを止める（画面の操作に伴う知らせは残る）。
 * 知らせ方: ops_alerts に残し、運営の報告用LINEへ。届かなければ運営のメールへ。
 *   同じ内容は二度知らせない（dedupe_key）。1日の件数に上限（超えた分は表に残すだけ）。
 *   文面には、お客様のお名前・電話番号を入れない（受付番号・お店の名前・時刻だけ）。
 */
const config = require('./config');
const logger = require('./logger');
const { newId } = require('./sign');

const DAILY_CAP = 40;

function jst(ms) {
  const d = new Date(Number(ms) + 9 * 3600 * 1000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}
function receiptNo(id) { return String(id || '').replace(/^fa_/, '').slice(-6).toUpperCase(); }

async function deliver(db, alert, opts = {}) {
  const notifyOps = opts.notifyOps || ((t) => require('./opsnotify').notifyOps(t, { db }));
  const sendMail = opts.sendMail || ((m) => require('./mailer').sendMail(m));
  let via = null;
  try { const r = await notifyOps(alert.text); if (r && r.ok) via = 'line'; } catch (e) { logger.warn('watch: line error', { err: String((e && e.message) || e) }); }
  if (!via && config.operator.email) {
    try {
      const m = await sendMail({ to: config.operator.email, subject: `[Keiro 見張り] ${alert.title}`, text: alert.text });
      if (m && m.ok) via = 'mail';
    } catch (e) { logger.warn('watch: mail error', { err: String((e && e.message) || e) }); }
  }
  if (via) db.prepare('UPDATE ops_alerts SET sent_at = ?, sent_via = ? WHERE id = ?').run(Date.now(), via, alert.id);
  return via;
}

/**
 * 知らせを1件あげる。同じ key は二度あげない。
 * @returns {Promise<{raised:boolean, via?:string|null}>}
 */
async function raise(db, { tenantId, kind, key, title, lines }, opts = {}) {
  try {
    const now = opts.now || Date.now();
    const shop = tenantId ? ((db.prepare('SELECT name FROM tenants WHERE id = ?').get(tenantId) || {}).name || '') : '';
    const text = `【Keiro 見張り】${title}\n${shop ? `お店：${shop}\n` : ''}${(lines || []).join('\n')}`.slice(0, 1500);
    const id = newId('alt');
    const info = db.prepare('INSERT OR IGNORE INTO ops_alerts (id, tenant_id, kind, dedupe_key, text, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, tenantId || null, kind, String(key).slice(0, 200), text, now);
    if (!info.changes) return { raised: false };
    const today = db.prepare('SELECT COUNT(*) c FROM ops_alerts WHERE sent_at IS NOT NULL AND sent_at >= ?').get(now - 24 * 3600 * 1000).c;
    if (today >= DAILY_CAP) { logger.warn('watch: 1日の上限を超えたため、表に残すだけにしました', { kind }); return { raised: true, via: null }; }
    const via = await deliver(db, { id, title, text }, opts);
    return { raised: true, via };
  } catch (e) {
    logger.warn('watch: raise error', { err: String((e && e.message) || e) });
    return { raised: false };
  }
}

/** 待たずにあげる（画面の応答を遅らせない）。 */
function raiseLater(db, a, opts) { Promise.resolve(raise(db, a, opts)).catch(() => {}); }

function itemsOf(ans, qtyLabels, itemKey) {
  if (qtyLabels.length) return qtyLabels.filter((l) => ans[l]).map((l) => `${l}=${ans[l]}`).join('|');
  return itemKey ? String(ans[itemKey] || '') : '';
}

/** 同じ方の予約が重なっていそうな組を探す。 */
async function scanDuplicates(db, opts = {}) {
  const now = opts.now || Date.now();
  const rsv = require('./reservations');
  const since = now - 45 * 86400000;
  const formIds = db.prepare('SELECT DISTINCT form_id FROM form_answers WHERE created_at >= ?').all(since).map((r) => r.form_id);
  let raised = 0;
  for (const fid of formIds) {
    const f = db.prepare('SELECT * FROM forms WHERE id = ?').get(fid);
    if (!f) continue;
    let fields; try { fields = require('./forms').expandFields(JSON.parse(f.fields_json || '[]')); } catch { continue; }
    const keys = rsv.pickKeys(fields);
    if (!keys.date) continue; // 受け取り日のあるフォーム（予約）だけ
    const t = db.prepare('SELECT owner_line_user_id FROM tenants WHERE id = ?').get(f.tenant_id) || {};
    const rows = db.prepare('SELECT id, line_user_id, answers_json, created_at FROM form_answers WHERE form_id = ? AND cancelled_at IS NULL AND created_at >= ? ORDER BY created_at').all(fid, since);
    const groups = {};
    for (const r of rows) {
      let a; try { a = JSON.parse(r.answers_json || '{}'); } catch { continue; }
      const phone = keys.phone ? String(a[keys.phone] || '').replace(/[^0-9]/g, '') : '';
      // お店の方が自分のLINEから代わりに入れた予約は、LINEでは人を見分けられないので電話番号で見る
      const who = r.line_user_id && r.line_user_id !== t.owner_line_user_id ? `u:${r.line_user_id}` : phone.length >= 9 ? `p:${phone}` : null;
      if (!who) continue;
      (groups[who] = groups[who] || []).push({ r, date: String(a[keys.date] || ''), time: keys.time ? String(a[keys.time] || '') : '', items: itemsOf(a, keys.qtyFields, keys.item) });
    }
    for (const g of Object.values(groups)) {
      for (let i = 0; i < g.length; i++) for (let j = i + 1; j < g.length; j++) {
        const x = g[i], y = g[j];
        const same = x.date === y.date && x.time === y.time && x.items === y.items;
        const near = !same && x.date === y.date && Math.abs(y.r.created_at - x.r.created_at) <= 10 * 60000;
        if (!same && !near) continue;
        const gap = Math.round(Math.abs(y.r.created_at - x.r.created_at) / 1000);
        const res = await raise(db, {
          tenantId: f.tenant_id, kind: 'dup_reservation', key: `dup:${x.r.id}:${y.r.id}`,
          title: '同じ方のご予約が重なっているかもしれません',
          lines: [`フォーム：${f.title || f.name}`, `受付番号 ${receiptNo(x.r.id)}（${jst(x.r.created_at)}）と ${receiptNo(y.r.id)}（${jst(y.r.created_at)}）`,
            same ? '中身：受け取り日・時間帯・商品がすべて同じ' : `中身：同じ受け取り日で、${gap < 120 ? `${gap}秒` : `${Math.round(gap / 60)}分`}の間に続けて入っている（商品か時間帯が違う）`,
            `受け取り日：${x.date}`, 'どちらも有効なご予約です。お店に確かめてください。'],
        }, opts);
        if (res.raised) raised++;
      }
    }
  }
  return { raised };
}

const WORRY = /二重|重複|ダブっ|ダブり|身に覚え|覚えがな|心当たりがな|間違|まちが|支払ってな|支払っていな|払ってな|払っていな|まだ払|届いてな|届いていな|届かな|来ていな|来てな|おかしい|エラー|できな|出来な|できません|合っていますか|合ってますか|確認ですけど|確認なのですが|キャンセルして|キャンセルお願い|キャンセルした|キャンセルでき|取り消し|変更した|変更でき|変更お願い/;
const SETTING_KEY = 'watch_inbox_since';

/** お客様から届いた文のうち、不安・行き違いを思わせるものを拾う。 */
async function scanInbox(db, opts = {}) {
  const now = opts.now || Date.now();
  const appsettings = require('./appsettings');
  const saved = Number(appsettings.getValue(db, SETTING_KEY) || 0);
  const since = Math.max(saved, now - 24 * 3600 * 1000); // 止まっていた間の分は、さかのぼっても1日まで
  const rows = db.prepare("SELECT id, tenant_id, text, created_at FROM inbox_messages WHERE direction = 'in' AND created_at > ? AND created_at <= ? ORDER BY created_at LIMIT 300").all(since, now);
  let raised = 0;
  for (const m of rows) {
    const text = String(m.text || '').replace(/\s+/g, ' ').trim();
    if (text.length < 6 || !WORRY.test(text)) continue; // メニューのボタン（短い決まった言葉）は拾わない
    if (raised >= 15) break;
    const res = await raise(db, {
      tenantId: m.tenant_id, kind: 'customer_worry', key: `msg:${m.id}`,
      title: 'お客様から、確かめたほうがよさそうな文が届いています',
      lines: [`時刻：${jst(m.created_at)}`, `文：${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`, 'お店が気づいているか、やりとりを確かめてください。'],
    }, opts);
    if (res.raised) raised++;
  }
  appsettings.setValue(db, SETTING_KEY, String(now));
  return { raised, seen: rows.length };
}

/** 定期の見張り（10分ごと）。 */
async function processWatch(db, opts = {}) {
  if (process.env.WATCH_OFF === '1') return { duplicates: 0, messages: 0, off: true }; // 止める手段（環境変数 WATCH_OFF=1）
  const a = await scanDuplicates(db, opts);
  const b = await scanInbox(db, opts);
  if (a.raised || b.raised) logger.info('watch', { duplicates: a.raised, messages: b.raised });
  return { duplicates: a.raised, messages: b.raised };
}

module.exports = { raise, raiseLater, scanDuplicates, scanInbox, processWatch, WORRY, jst, receiptNo, DAILY_CAP };
