'use strict';

// =====================================================================
// 回数券・コース（2026-12-12 三上様「lticketと同じものをKeiroに」）
//
//   券の種類（ticket_plans）
//     kind='ticket' … ○回券。来店ごとに1回減る。total_count 回で終わり
//     kind='course' … 月○回までのコース。毎月1日（日本時間）に回数が戻る（表を書き換えず、その月の利用数を数える）
//     valid_days    … 発行日から何日使えるか（空＝期限なし）
//   お客様が持っている券（ticket_holdings）… お店がレジで代金を受け取ったあと、管理画面から発行する
//   使った記録（ticket_uses）… 1回ごとに1行。取り消し（5分以内）は undone_at を入れる。残りは常にこの表から数える
//
//   お金は預からない（代金はお店のレジのまま）。お客様の画面は来店カードと同じ「本人用の署名つきリンク」（LINEログイン不要）。
//   二重押し・古い画面からの押し直しは、画面に埋めた「今の使用回数（expect）」と照合して止める。
// =====================================================================
const { newId } = require('./sign');

const UNDO_MS = 5 * 60 * 1000;
const DAY = 24 * 3600 * 1000;

/** 日本時間の年月（コースの月の区切り） */
function monthKey(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
/** 日本時間で次の月の1日 0:00 */
function nextMonthStart(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1) - 9 * 3600 * 1000;
}
/** 日本時間でその日の終わり（期限は「○月○日まで」と見せるので、その日いっぱい使える） */
function endOfDayJst(ms) {
  const d = new Date(ms + 9 * 3600 * 1000);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1) - 9 * 3600 * 1000 - 1;
}

const int = (v, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : null; };

// ---------------------------------------------------------------------
// 券の種類
// ---------------------------------------------------------------------
function getPlan(db, tenantId, id) {
  return db.prepare('SELECT * FROM ticket_plans WHERE id=? AND tenant_id=?').get(id, tenantId) || null;
}
function listPlans(db, tenantId) {
  return db.prepare(`SELECT p.*,
      (SELECT COUNT(*) FROM ticket_holdings h WHERE h.plan_id=p.id AND h.canceled_at IS NULL) AS issued
    FROM ticket_plans p WHERE p.tenant_id=? ORDER BY p.created_at DESC`).all(tenantId);
}

function cleanPlan(data, isCreate) {
  const out = {};
  if (isCreate || data.kind !== undefined) out.kind = data.kind === 'course' ? 'course' : 'ticket';
  if (isCreate || data.name !== undefined) {
    const n = String(data.name || '').trim().slice(0, 60);
    if (!n) return { error: '券の名前を入れてください' };
    out.name = n;
  }
  if (data.total_count !== undefined) out.total_count = int(data.total_count, 1, 200);
  if (data.per_month !== undefined) out.per_month = int(data.per_month, 1, 31);
  if (data.valid_days !== undefined) out.valid_days = data.valid_days === '' || data.valid_days === null ? null : int(data.valid_days, 1, 3650);
  if (data.price !== undefined) out.price = data.price === '' || data.price === null ? null : int(data.price, 0, 10000000);
  if (data.unit_price !== undefined) out.unit_price = data.unit_price === '' || data.unit_price === null ? null : int(data.unit_price, 0, 10000000);
  if (data.note !== undefined) out.note = String(data.note || '').trim().slice(0, 300) || null;
  if (data.notify_use !== undefined) out.notify_use = data.notify_use ? 1 : 0;
  if (data.active !== undefined) out.active = data.active ? 1 : 0;
  return out;
}

function createPlan(db, tenantId, data) {
  const p = cleanPlan(data || {}, true);
  if (p.error) return p;
  if (p.kind === 'ticket' && !p.total_count) return { error: '回数券は「何回分か」を入れてください' };
  if (p.kind === 'course' && !p.per_month) return { error: 'コースは「月に何回まで」を入れてください' };
  const id = newId('tpl');
  const now = Date.now();
  db.prepare(`INSERT INTO ticket_plans (id, tenant_id, kind, name, total_count, per_month, valid_days, price, unit_price, note, notify_use, active, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`)
    .run(id, tenantId, p.kind, p.name, p.kind === 'ticket' ? p.total_count : null, p.kind === 'course' ? p.per_month : null,
      p.valid_days || null, p.price == null ? null : p.price, p.unit_price == null ? null : p.unit_price, p.note || null, p.notify_use ? 1 : 0, now);
  return getPlan(db, tenantId, id);
}

/** 名前・説明・料金・有効/停止だけ変えられる。回数や期間は発行済みの券に関わるので変えない（作り直してもらう） */
function updatePlan(db, tenantId, id, data) {
  const plan = getPlan(db, tenantId, id);
  if (!plan) return null;
  const p = cleanPlan(data || {}, false);
  if (p.error) return p;
  const sets = []; const args = [];
  for (const k of ['name', 'price', 'unit_price', 'note', 'notify_use', 'active']) {
    if (p[k] !== undefined) { sets.push(`${k}=?`); args.push(p[k]); }
  }
  if (!sets.length) return plan;
  sets.push('updated_at=?'); args.push(Date.now());
  db.prepare(`UPDATE ticket_plans SET ${sets.join(',')} WHERE id=? AND tenant_id=?`).run(...args, id, tenantId);
  return getPlan(db, tenantId, id);
}

/** 発行済みの券がある種類は消さずに止める（お客様の手元の券が消えると困るため） */
function deletePlan(db, tenantId, id) {
  const plan = getPlan(db, tenantId, id);
  if (!plan) return { deleted: 0 };
  const n = db.prepare('SELECT COUNT(*) AS c FROM ticket_holdings WHERE plan_id=? AND tenant_id=?').get(id, tenantId).c;
  if (n > 0) {
    db.prepare('UPDATE ticket_plans SET active=0, updated_at=? WHERE id=?').run(Date.now(), id);
    return { deleted: 0, deactivated: true, error: 'お客様に発行した券があるため、削除せずに「停止」にしました（発行済みの券はそのまま使えます）' };
  }
  return { deleted: db.prepare('DELETE FROM ticket_plans WHERE id=? AND tenant_id=?').run(id, tenantId).changes };
}

// ---------------------------------------------------------------------
// お客様の券
// ---------------------------------------------------------------------
function getHolding(db, tenantId, id) {
  return db.prepare('SELECT * FROM ticket_holdings WHERE id=? AND tenant_id=?').get(id, tenantId) || null;
}

/** 券を発行する（お店がレジで代金を受け取ったあと） */
function issue(db, tenantId, { planId, friendId, note, now = Date.now() }) {
  const plan = getPlan(db, tenantId, planId);
  if (!plan) return { error: '券の種類が見つかりません' };
  if (!plan.active) return { error: 'この券は停止中です' };
  const friend = db.prepare('SELECT id, line_user_id, display_name FROM friends WHERE id=? AND tenant_id=?').get(friendId, tenantId);
  if (!friend) return { error: '友だちが見つかりません' };
  const id = newId('tkh');
  const expires = plan.valid_days ? endOfDayJst(now + plan.valid_days * DAY) : null;
  db.prepare(`INSERT INTO ticket_holdings (id, tenant_id, plan_id, friend_id, kind, name, total_count, per_month, issued_at, expires_at, note)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, tenantId, plan.id, friend.id, plan.kind, plan.name, plan.total_count, plan.per_month, now, expires,
      note ? String(note).trim().slice(0, 200) : null);
  return { ok: true, holding: getHolding(db, tenantId, id), plan, friend };
}

/** 発行の取り消し（間違えて発行したとき）。使った記録が1つでもあれば取り消せない */
function cancelHolding(db, tenantId, id, now = Date.now()) {
  const h = getHolding(db, tenantId, id);
  if (!h) return { error: '券が見つかりません' };
  if (h.canceled_at) return { error: 'すでに取り消し済みです' };
  const used = db.prepare('SELECT COUNT(*) AS c FROM ticket_uses WHERE holding_id=? AND undone_at IS NULL').get(id).c;
  if (used > 0) return { error: 'すでに使った回があるため、発行を取り消せません' };
  db.prepare('UPDATE ticket_holdings SET canceled_at=? WHERE id=?').run(now, id);
  return { ok: true };
}

/** 券の今の状態（残り回数・今月の残り・期限・使えるか） */
function holdingState(db, h, now = Date.now()) {
  const usedAll = db.prepare('SELECT COUNT(*) AS c FROM ticket_uses WHERE holding_id=? AND undone_at IS NULL').get(h.id).c;
  const expired = !!(h.expires_at && now > h.expires_at);
  const last = db.prepare('SELECT * FROM ticket_uses WHERE holding_id=? AND undone_at IS NULL ORDER BY used_at DESC LIMIT 1').get(h.id) || null;
  const st = {
    id: h.id, kind: h.kind, name: h.name, issued_at: h.issued_at, expires_at: h.expires_at, note: h.note,
    canceled: !!h.canceled_at, expired, used: usedAll, last_use: last,
    can_undo: !!(last && now - last.used_at < UNDO_MS),
  };
  if (h.kind === 'course') {
    const mk = monthKey(now);
    const usedMonth = db.prepare('SELECT COUNT(*) AS c FROM ticket_uses WHERE holding_id=? AND undone_at IS NULL AND month_key=?').get(h.id, mk).c;
    st.per_month = h.per_month;
    st.used_month = usedMonth;
    st.remaining = Math.max(0, h.per_month - usedMonth);
    st.resets_at = nextMonthStart(now);
    st.usable = !st.canceled && !expired && st.remaining > 0;
    st.reason = st.canceled ? '取り消し済み' : expired ? '期限切れ' : st.remaining <= 0 ? '今月の回数を使い切りました' : null;
  } else {
    st.total = h.total_count;
    st.remaining = Math.max(0, h.total_count - usedAll);
    st.usable = !st.canceled && !expired && st.remaining > 0;
    st.reason = st.canceled ? '取り消し済み' : expired ? '期限切れ' : st.remaining <= 0 ? '使い切りました' : null;
  }
  return st;
}

/** その友だちの券（使えるものを上に） */
function friendHoldings(db, tenantId, friendId, now = Date.now(), { includeCanceled = false } = {}) {
  const rows = db.prepare(`SELECT * FROM ticket_holdings WHERE tenant_id=? AND friend_id=? ${includeCanceled ? '' : 'AND canceled_at IS NULL'}
                           ORDER BY issued_at DESC`).all(tenantId, friendId);
  const list = rows.map((h) => holdingState(db, h, now));
  list.sort((a, b) => (b.usable - a.usable) || (b.issued_at - a.issued_at));
  return list;
}

/**
 * 1回使う。
 * @param expect 画面を開いたときの使用回数（二重押し・古い画面からの押し直しを止める）。省略時は照合しない（管理画面の代理消化）
 * @param by 'screen'（お客様の画面で店員が押した）| 'dashboard'（管理画面）
 */
function useOnce(db, tenantId, holdingId, { friendId, expect, by = 'screen', now = Date.now() } = {}) {
  return db.transaction(() => {
    const h = getHolding(db, tenantId, holdingId);
    if (!h || (friendId && h.friend_id !== friendId)) return { error: '券が見つかりません' };
    const st = holdingState(db, h, now);
    if (expect !== undefined && expect !== null && String(expect) !== '' && Number(expect) !== st.used) {
      return { error: 'この画面は古くなっています。画面を開き直してから、もう一度押してください（二重に使われるのを防ぐため）', stale: true };
    }
    if (!st.usable) return { error: `この券は使えません（${st.reason}）` };
    db.prepare('INSERT INTO ticket_uses (id, tenant_id, holding_id, friend_id, used_at, month_key, used_by) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(newId('tku'), tenantId, h.id, h.friend_id, now, monthKey(now), by === 'dashboard' ? 'dashboard' : 'screen');
    return { ok: true, state: holdingState(db, h, now), holding: h };
  })();
}

/** 押し間違いの取り消し（使ってから5分以内。管理画面からは時間の制限なし） */
function undoLast(db, tenantId, holdingId, { friendId, anyTime = false, now = Date.now() } = {}) {
  return db.transaction(() => {
    const h = getHolding(db, tenantId, holdingId);
    if (!h || (friendId && h.friend_id !== friendId)) return { error: '券が見つかりません' };
    const last = db.prepare('SELECT * FROM ticket_uses WHERE holding_id=? AND undone_at IS NULL ORDER BY used_at DESC LIMIT 1').get(h.id);
    if (!last) return { error: '取り消せる利用がありません' };
    if (!anyTime && now - last.used_at >= UNDO_MS) return { error: '取り消せるのは、使ってから5分以内です' };
    db.prepare('UPDATE ticket_uses SET undone_at=? WHERE id=?').run(now, last.id);
    return { ok: true, state: holdingState(db, h, now) };
  })();
}

/** 管理画面の一覧（発行済みの券・新しい順） */
function listHoldings(db, tenantId, { planId, now = Date.now(), limit = 300 } = {}) {
  const rows = db.prepare(`SELECT h.*, f.display_name FROM ticket_holdings h LEFT JOIN friends f ON f.id=h.friend_id
                           WHERE h.tenant_id=? ${planId ? 'AND h.plan_id=?' : ''} ORDER BY h.issued_at DESC LIMIT ?`)
    .all(...(planId ? [tenantId, planId, limit] : [tenantId, limit]));
  return rows.map((h) => Object.assign(holdingState(db, h, now), { friend_id: h.friend_id, display_name: h.display_name, plan_id: h.plan_id }));
}

/** 管理画面の利用履歴 */
function listUses(db, tenantId, { limit = 200 } = {}) {
  return db.prepare(`SELECT u.id, u.used_at, u.undone_at, u.used_by, h.name, h.kind, f.display_name
                     FROM ticket_uses u JOIN ticket_holdings h ON h.id=u.holding_id LEFT JOIN friends f ON f.id=u.friend_id
                     WHERE u.tenant_id=? ORDER BY u.used_at DESC LIMIT ?`).all(tenantId, limit);
}

/** 1回あたりの金額とお得な割合（料金を入れたときだけ） */
function priceInfo(plan) {
  if (!plan || plan.price == null) return null;
  const times = plan.kind === 'ticket' ? plan.total_count : null;
  if (!times) return { price: plan.price };
  const per = Math.round(plan.price / times);
  const off = plan.unit_price && plan.unit_price > per ? Math.round((1 - per / plan.unit_price) * 100) : 0;
  return { price: plan.price, per, off };
}

// ---------------------------------------------------------------------
// LINEに送る文（発行・利用）
// ---------------------------------------------------------------------
const fmtDay = (ms) => { const d = new Date(ms + 9 * 3600 * 1000); return `${d.getUTCFullYear()}年${d.getUTCMonth() + 1}月${d.getUTCDate()}日`; };

function issuedText(plan, holding) {
  const what = plan.kind === 'course' ? `月${plan.per_month}回まで` : `${plan.total_count}回分`;
  const exp = holding.expires_at ? `\n有効期限：${fmtDay(holding.expires_at)}まで` : '';
  return `「${plan.name}」（${what}）をお渡ししました。${exp}\n\nご来店のときに、下の画面を受付でお見せください。\n\n▼ 回数券を見る\n{tickets}`;
}
function usedText(st) {
  const rest = st.kind === 'course' ? `今月の残り：${st.remaining}回（月${st.per_month}回まで）` : `残り：${st.remaining}回（${st.total}回分）`;
  return `「${st.name}」を1回お使いいただきました。\n${rest}\n\n▼ 回数券を見る\n{tickets}`;
}


/** お客様が送る「回数券」などの言葉（完全一致・前後の空白は無視） */
const TICKET_WORDS = ['回数券', '回数券を見る', 'チケット', '回数券の残り', '残り回数'];
function isTicketKeyword(text) { return TICKET_WORDS.includes(String(text || '').trim()); }

/** 「回数券」と送られたときの返事。使える券を上に、使えない券は理由つきで */
function summaryText(list) {
  const usable = list.filter((s) => s.usable);
  if (!list.length) return 'お持ちの回数券・コースはまだありません。\nご購入いただくと、ここから残りの回数を確認できます。\n\n▼ 回数券を見る\n{tickets}';
  const line = (s) => {
    const rest = s.kind === 'course' ? `今月の残り${s.remaining}回（月${s.per_month}回まで）` : `残り${s.remaining}回（${s.total}回分）`;
    const exp = s.expires_at ? `・${fmtDay(s.expires_at)}まで` : '';
    return `・${s.name}　${s.usable ? rest + exp : s.reason}`;
  };
  const head = usable.length ? 'お持ちの回数券です。' : '今お使いいただける回数券はありません。';
  return `${head}\n\n${list.slice(0, 5).map(line).join('\n')}\n\nご来店のときに、下の画面を受付でお見せください。\n▼ 回数券を見る\n{tickets}`;
}

module.exports = {
  UNDO_MS, monthKey, nextMonthStart, endOfDayJst,
  listPlans, getPlan, createPlan, updatePlan, deletePlan,
  issue, cancelHolding, getHolding, holdingState, friendHoldings, useOnce, undoLast,
  listHoldings, listUses, priceInfo, issuedText, usedText, fmtDay, isTicketKeyword, summaryText,
};
