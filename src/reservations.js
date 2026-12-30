'use strict';

/**
 * 予約の一覧表と前払い（代済／代未）の管理。スタッフがスマホで使う画面。
 *
 * なぜ要るか（2026-10-09 モンテローザ様のご質問）:
 *   クリスマスケーキを「現金前払い制（ポイント2倍）」にしたい。
 *   ・ケーキの種類／日にち／来店時間ごとの表がほしい
 *   ・「代済」「代未」を区別したい
 *   ・お支払い締め切り（12/20）までに「代未」の方へお知らせしたい
 *   ショップカードのQRを読み取った瞬間に代済へ切り替える案もいただいたが、
 *   LINEのショップカードはポイント付与を外部へ知らせる仕組みが無い（APIなし）ため不可。
 *   お会計のときにスタッフがこの画面で「代済にする」を押す形にする。
 *
 * 画面の入口: /staff/<tenants.staff_token>/forms/<formId>
 *   お客様向けの public_token（クーポンページ等で配っている）とは別の鍵にする。
 *   同じ鍵だと、クーポンのURLを知るお客様が全員の名前と電話番号を見られてしまうため。
 */
const crypto = require('crypto');

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

const { newId } = require('./sign');

function receiptNo(answerId) {
  return String(answerId || '').replace(/^fa_/, '').slice(-6).toUpperCase();
}

/** スタッフ用URLの鍵。無ければ作る。 */
function ensureStaffToken(db, tenantId) {
  const t = db.prepare('SELECT staff_token FROM tenants WHERE id = ?').get(tenantId);
  if (t && t.staff_token) return t.staff_token;
  const tok = crypto.randomBytes(18).toString('base64url');
  db.prepare('UPDATE tenants SET staff_token = ? WHERE id = ?').run(tok, tenantId);
  return tok;
}

/** 回答の中から、受け取り日・時間帯・商品の項目を見つける（ラベルの言葉で判定）。 */
function pickKeys(fields) {
  const labels = (fields || []).map((f) => f.label);
  const find = (re) => labels.find((l) => re.test(l)) || null;
  return {
    name: find(/お名前|氏名/),
    phone: find(/電話/),
    date: find(/受け取り日|受取日|お日にち|日にち/),
    time: find(/時間/),
    item: find(/ケーキ|商品|ご希望/),
    qty: find(/^(台数|個数|数量)/),
    qtyFields: (fields || []).filter((f) => f.type === 'qty').map((f) => f.label),
  };
}

/** 「2台」→2。台数の項目が無い・読めないときは1台。 */
function qtyOf(v) {
  const n = parseInt(String(v == null ? '' : v).replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)), 10);
  return Number.isFinite(n) && n > 0 ? Math.min(n, 99) : 1;
}

/** フォームの回答を、一覧で使う形にして返す。受け取り日・時間の順に並べる。 */
function listForForm(db, tenantId, formId) {
  const f = db.prepare('SELECT * FROM forms WHERE id = ? AND tenant_id = ?').get(formId, tenantId);
  if (!f) return null;
  const fields = require('./forms').expandFields(JSON.parse(f.fields_json || '[]')); // menu は商品×サイズの qty に展開
  const keys = pickKeys(fields);
  const rows = db.prepare('SELECT * FROM form_answers WHERE form_id = ? AND tenant_id = ? ORDER BY created_at').all(formId, tenantId)
    .map((a) => {
      let ans = {};
      try { ans = JSON.parse(a.answers_json || '{}'); } catch { ans = {}; }
      return {
        id: a.id, no: receiptNo(a.id), lineUserId: a.line_user_id, createdAt: a.created_at, paidAt: a.paid_at || null,
        slotYmd: a.slot_ymd || null, slotTime: a.slot_time || null, confirmedAt: a.confirmed_at || null,
        cancelledAt: a.cancelled_at || null, pickedUpAt: a.picked_up_at || null,
        name: keys.name ? ans[keys.name] || '' : '', phone: keys.phone ? ans[keys.phone] || '' : '',
        date: keys.date ? ans[keys.date] || '' : '', time: keys.time ? ans[keys.time] || '' : '',
        item: keys.item ? ans[keys.item] || '' : '', answers: ans,
        qty: qtyOf(keys.qty ? ans[keys.qty] : null),
        itemText: (keys.item ? ans[keys.item] || '' : '') + (keys.qty && ans[keys.qty] ? `　${ans[keys.qty]}` : ''),
      };
    });
  // 商品ごとに数を選ぶフォーム（qty）は、選ばれた商品を並べる
  if (keys.qtyFields.length) {
    for (const r of rows) {
      r.items = keys.qtyFields.filter((l) => r.answers[l]).map((l) => ({ name: l, qty: qtyOf(r.answers[l]), text: r.answers[l] }));
      r.lines = r.items.map((it) => `${it.name}　${it.text}`);
      // 選ぶ形に変える前の予約（ケーキを文字で書いていた）や、「ほかのご希望」に書いた分も一覧に出す
      for (const [k, v] of Object.entries(r.answers)) {
        if (keys.qtyFields.includes(k) || !String(v || '').trim() || k === keys.name || k === keys.phone || k === keys.date || k === keys.time) continue;
        if (/ご希望のケーキ|ほかのケーキ|その他のケーキ/.test(k)) r.lines.push(`${k}：${String(v).trim()}`);
      }
      r.itemText = r.lines.join('\n');
      r.item = r.items.map((it) => it.name).join('、');
      r.qty = r.items.reduce((a, it) => a + it.qty, 0);
    }
  }
  const sf = require('./slots').slotField(fields);
  if (sf) for (const r of rows) { r.date = r.slotYmd ? require('./businessdays').labelOf(r.slotYmd) : ''; r.time = r.slotTime || ''; }
  const changed = {};
  try { for (const c of db.prepare('SELECT answer_id, MAX(changed_at) t FROM form_answer_changes WHERE form_id = ? GROUP BY answer_id').all(formId)) changed[c.answer_id] = c.t; } catch { /* 古いDB */ }
  for (const r of rows) r.changedAt = changed[r.id] || null;
  const sent = require('./payreminder').sentDatesByAnswer(db, formId);
  for (const r of rows) r.remindedDates = sent[r.id] || [];
  if (sf) { const k = (r) => `${r.slotYmd || '9'} ${(r.slotTime || '').padStart(5, '0')}`; rows.sort((x, y) => k(x).localeCompare(k(y)) || x.createdAt - y.createdAt); }
  else rows.sort((x, y) => (x.date + x.time).localeCompare(y.date + y.time, 'ja') || x.createdAt - y.createdAt);
  return { form: { ...f, fields }, keys, rows };
}

/** 日にち×時間帯×商品の台数。商品が自由記入の間は「件数」で数える。 */
function summarize(rows) {
  const dates = [...new Set(rows.map((r) => r.date).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
  const entries = (r) => (r.items ? r.items.map((it) => [it.name, it.qty]) : [[r.item, r.qty || 1]]);
  const items = [...new Set(rows.flatMap((r) => entries(r).map((e) => e[0])).filter(Boolean))];
  const table = {};
  for (const r of rows) {
    const k = `${r.date}|${r.time}`;
    table[k] = table[k] || {};
    for (const [name, n] of entries(r)) table[k][name] = (table[k][name] || 0) + n;
  }
  return { dates, items, table };
}

function markPaid(db, tenantId, answerId, now) {
  const info = db.prepare('UPDATE form_answers SET paid_at = ? WHERE id = ? AND tenant_id = ? AND paid_at IS NULL').run(now, answerId, tenantId);
  return info.changes > 0;
}

/** 代済を取り消す（押し間違え用）。 */
function unmarkPaid(db, tenantId, answerId) {
  return db.prepare('UPDATE form_answers SET paid_at = NULL WHERE id = ? AND tenant_id = ?').run(answerId, tenantId).changes > 0;
}

/**
 * 来店済みにする（2026-11-12 岡田さん「お渡し当日に受け取りに来られたかを把握したい」）。
 * お客様へのLINEは送らない。キャンセルの予約には付けない。押し間違えは unmarkPickedUp で戻せる。
 */
function markPickedUp(db, tenantId, answerId, now) {
  return db.prepare('UPDATE form_answers SET picked_up_at = ? WHERE id = ? AND tenant_id = ? AND picked_up_at IS NULL AND cancelled_at IS NULL').run(now, answerId, tenantId).changes > 0;
}

function unmarkPickedUp(db, tenantId, answerId) {
  return db.prepare('UPDATE form_answers SET picked_up_at = NULL WHERE id = ? AND tenant_id = ?').run(answerId, tenantId).changes > 0;
}

/**
 * キャンセルにする（2026-11-01 岡田さん「キャンセルがあったときの処理ができない」）。
 * 予約は消さずに残し、一覧の「キャンセル」に移すだけ。押し間違えは uncancel で戻せる。
 */
function markCancelled(db, tenantId, answerId, now) {
  return db.prepare('UPDATE form_answers SET cancelled_at = ? WHERE id = ? AND tenant_id = ? AND cancelled_at IS NULL').run(now, answerId, tenantId).changes > 0;
}

function unmarkCancelled(db, tenantId, answerId) {
  return db.prepare('UPDATE form_answers SET cancelled_at = NULL WHERE id = ? AND tenant_id = ?').run(answerId, tenantId).changes > 0;
}

/** お客様への文面に入れる商品の行（「・〇〇　2台」を1行ずつ）。 */
function itemLinesText(row) {
  const lines = row.lines || [row.itemText || row.item].filter(Boolean);
  return lines.map((l) => `・${l}\n`).join('');
}

/** 代済にしたとき、そのお客様にだけ送る文面。 */
function buildPaidText(row) {
  return (
    'お支払いを確認しました。ありがとうございます。\n\n'
    + `受付番号: ${row.no}\n`
    + itemLinesText(row)
    + (row.date || row.time ? `・${row.date}　${row.time}\n` : '')
    + '\n当日は、この画面をお見せください。ご来店をお待ちしております。'
  );
}

/** キャンセルにしたとき、そのお客様にだけ送る文面。 */
function buildCancelledText(row) {
  if (row.slotYmd) return require('./slots').cancelledText(row);
  return (
    'ご予約のキャンセルを承りました。\n\n'
    + `受付番号: ${row.no}\n`
    + itemLinesText(row)
    + (row.date || row.time ? `・${row.date}　${row.time}\n` : '')
    + '\nまたのご利用をお待ちしております。'
  );
}

/** 受付開始前か（forms.opens_at）。 */
function isNotOpenYet(form, now = Date.now()) {
  return Boolean(form && form.opens_at && now < Number(form.opens_at));
}

/** フォームが締め切り済みか。 */
function isClosed(form, now = Date.now()) {
  return Boolean(form && form.closes_at && now >= Number(form.closes_at));
}

const OP_LABEL = { paid: '代済にした', unpaid: '代未に戻した', cancel: 'キャンセルにした', uncancel: 'キャンセルを取り消した', came: '来店済みにした', notcame: '来店未に戻した', edit: '内容を変更した', confirm: '確定にした', slot_close: '満席にした', slot_open: '受付を再開した' };

/** 予約一覧での操作を履歴に残す。失敗しても操作そのものは止めない。 */
function logOp(db, { tenantId, formId, answerId, action, at, req }) {
  try {
    const ip = req ? String(req.ip || '').replace(/^::ffff:/, '').slice(0, 64) || null : null;
    const ua = req ? String((req.headers && req.headers['user-agent']) || '').slice(0, 200) || null : null;
    const dev = (req && req.staffDevice) || null;
    db.prepare('INSERT INTO form_answer_ops (id, tenant_id, form_id, answer_id, action, at, ip, ua, device_id, staff_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(newId('fop'), tenantId, formId, answerId, action, at || Date.now(), ip, ua, dev ? dev.id : null, dev ? dev.name : null);
  } catch { /* 履歴は補助 */ }
}

/** 端末の見分け：機種の種類＋記号（同じ端末・同じ回線なら同じ記号）。IPそのものは出さない。 */
function deviceLabel(ip, ua) {
  if (!ip && !ua) return '記録の開始前';
  const u = String(ua || '');
  const kind = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Macintosh/.test(u) ? 'パソコン（Mac）' : /Windows/.test(u) ? 'パソコン（Windows）' : 'その他の端末';
  const tag = require('crypto').createHash('sha1').update(`${ip || ''}|${u}`).digest('hex').slice(0, 3).toUpperCase();
  return `${kind}・${tag}`;
}

/** 操作の履歴（新しい順）。 */
function listOps(db, tenantId, formId, limit = 100) {
  return db.prepare('SELECT answer_id, action, at, ip, ua, staff_name FROM form_answer_ops WHERE tenant_id = ? AND form_id = ? ORDER BY at DESC, rowid DESC LIMIT ?')
    .all(tenantId, formId, limit)
    .map((o) => ({ answerId: o.answer_id, action: o.action, at: o.at, label: OP_LABEL[o.action] || o.action, device: deviceLabel(o.ip, o.ua), who: o.staff_name || null }));
}

function fmtTime(ms) {
  const d = new Date(Number(ms) + 9 * 3600 * 1000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
}

/** スタッフ用の一覧画面（スマホ前提）。 */
function renderStaffPage({ tenantName, form, rows: allRows, actionBase, notice, ops, me, devices, deviceUrl }) {
  // キャンセルの予約は、件数・代済／代未・集計に入れない（「キャンセル」の札で見られる）
  const rows = allRows.filter((r) => !r.cancelledAt);
  const cancelled = allRows.filter((r) => r.cancelledAt);
  const paid = rows.filter((r) => r.paidAt).length;
  const unpaid = rows.length - paid;
  const came = rows.filter((r) => r.pickedUpAt).length;
  const dates = [...new Set(rows.map((r) => r.date).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ja'));
  const sum = summarize(rows);
  const hasItems = sum.items.length > 0;
  const unit = rows.some((r) => r.itemText && r.itemText !== r.item) || (form && (pickKeys(form.fields).qty || pickKeys(form.fields).qtyFields.length)) ? '台' : '件';
  const sumRows = sum.dates.map((dt) => {
    const times = [...new Set(rows.filter((r) => r.date === dt).map((r) => r.time))].sort();
    return times.map((tm) => {
      const cell = sum.table[`${dt}|${tm}`] || {};
      const total = Object.values(cell).reduce((a, b) => a + b, 0);
      const detail = hasItems ? Object.entries(cell).map(([k, v]) => `${esc(k)}：${v}${unit}`).join('<br>') : '';
      return `<tr><td class="nw">${esc(dt)}<br><span class="tm">${esc(tm)}</span></td><td class="n">${total}${unit}</td>${hasItems ? `<td class="it">${detail}</td>` : ''}</tr>`;
    }).join('');
  }).join('');
  const byId = {}; for (const r of allRows) byId[r.id] = r;
  const opRows = (ops || []).map((o) => {
    const r = byId[o.answerId];
    return `<div class="op"><span class="ot">${fmtTime(o.at)}</span><span class="oa">${esc(o.label)}</span><span class="on">${r ? `${esc(r.no)}　${esc(r.name || '（お名前なし）')} 様` : '（一覧にないご予約）'}</span><span class="od">${o.who ? `${esc(o.who)}（${esc(o.device)}）` : esc(o.device)}</span></div>`;
  }).join('');
  const devRows = (devices || []).map((d) => `<div class="op"><span class="oa">${esc(d.name)}</span><span class="ot">${esc(deviceLabel(d.ip, d.ua))}</span>${d.revoked_at ? '<span class="b cxl">止めた端末</span>' : ''}${me && d.id === me.id ? '<span class="b came">この端末</span>' : ''}<span class="od">登録 ${fmtTime(d.created_at)}　最後に使った ${d.last_seen_at ? fmtTime(d.last_seen_at) : '—'}</span></div>`).join('');
  const cards = rows.map((r) => {
    const q = esc(`${r.no} ${r.name} ${r.phone} ${r.itemText || r.item} ${r.date} ${r.time}`.toLowerCase());
    const badge = (r.pickedUpAt ? `<span class="b came">来店済</span>` : '') + (r.paidAt ? `<span class="b paid">代済</span>` : `<span class="b unpaid">代未</span>`);
    const act = r.paidAt
      ? `<div class="paidline">${fmtTime(r.paidAt)} にお支払い確認
           <form method="POST" action="${actionBase}/answers/${esc(r.id)}/unpaid" onsubmit="return confirm('代未に戻します。よろしいですか？')"><button class="undo">戻す</button></form></div>`
      : `<a class="pay" href="${actionBase}/answers/${esc(r.id)}/paid">代済にする</a>`;
    const visit = r.pickedUpAt
      ? `<div class="paidline cameline">${fmtTime(r.pickedUpAt)} に来店（お渡し済み）
           <form method="POST" action="${actionBase}/answers/${esc(r.id)}/notcame" onsubmit="return confirm('来店未に戻します。よろしいですか？')"><button class="undo">戻す</button></form></div>`
      : `<form method="POST" action="${actionBase}/answers/${esc(r.id)}/came" onsubmit="return confirm('${esc(r.name || r.no)} 様を来店済みにします。${r.paidAt ? '' : 'まだ代未です。'}お客様へのLINEは送りません。')"><button class="came">来店済みにする</button></form>`;
    return `<div class="card${r.pickedUpAt ? ' done' : ''}" data-q="${q}" data-paid="${r.paidAt ? 1 : 0}" data-came="${r.pickedUpAt ? 1 : 0}" data-date="${esc(r.date)}">
      <div class="top"><span class="no">${esc(r.no)}</span><span class="nm">${esc(r.name || '（お名前なし）')} 様</span>${badge}</div>
      <div class="meta">${esc(r.itemText || r.item || '').replace(/\n/g, '<br>')}</div>
      <div class="meta">${esc(r.date)}　${esc(r.time)}</div>
      ${!r.paidAt && r.remindedDates && r.remindedDates.length ? `<div class="meta rem">お支払いのお知らせ済み：${r.remindedDates.map((d) => esc(d.slice(5).replace('-', '/'))).join('・')}</div>` : ''}
      ${r.phone ? `<div class="meta tel"><a href="tel:${esc(String(r.phone).replace(/[^0-9+]/g, ''))}">${esc(r.phone)}</a></div>` : ''}
      ${r.changedAt ? `<div class="meta chg">内容を変更しました（${fmtTime(r.changedAt)}）</div>` : ''}
      ${act}
      ${visit}
      <div class="acts"><a class="edit" href="${actionBase}/answers/${esc(r.id)}/edit">内容を変更</a><a class="edit cx" href="${actionBase}/answers/${esc(r.id)}/cancel">キャンセルにする</a></div></div>`;
  }).join('') + cancelled.map((r) => {
    const q = esc(`${r.no} ${r.name} ${r.phone} ${r.itemText || r.item} ${r.date} ${r.time}`.toLowerCase());
    return `<div class="card off" data-q="${q}" data-paid="c" data-came="c" data-date="${esc(r.date)}" style="display:none">
      <div class="top"><span class="no">${esc(r.no)}</span><span class="nm">${esc(r.name || '（お名前なし）')} 様</span><span class="b cxl">キャンセル</span></div>
      <div class="meta">${esc(r.itemText || r.item || '').replace(/\n/g, '<br>')}</div>
      <div class="meta">${esc(r.date)}　${esc(r.time)}</div>
      ${r.phone ? `<div class="meta tel"><a href="tel:${esc(String(r.phone).replace(/[^0-9+]/g, ''))}">${esc(r.phone)}</a></div>` : ''}
      ${r.paidAt ? `<div class="meta rem">代済のままキャンセル（${fmtTime(r.paidAt)} にお支払い確認）</div>` : ''}
      <div class="paidline cxline">${fmtTime(r.cancelledAt)} にキャンセル
        <form method="POST" action="${actionBase}/answers/${esc(r.id)}/uncancel" onsubmit="return confirm('キャンセルを取り消して、ご予約に戻します。お客様へのLINEは送りません。よろしいですか？')"><button class="undo">取り消す</button></form></div></div>`;
  }).join('');
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>予約一覧｜${esc(form.title || form.name)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f4f2ef;color:#3a342e;padding:14px;max-width:640px;margin:0 auto}
h1{font-size:17px;color:#6c6056;margin:4px 0 2px}.shop{font-size:12px;color:#8a8079}
.kpi{display:flex;gap:8px;margin:12px 0}.kpi div{flex:1;background:#fff;border-radius:10px;padding:10px;text-align:center;font-size:12px;color:#8a8079}
.kpi b{display:block;font-size:22px;color:#3a342e}.kpi .u b{color:#c0562f}.kpi .p b{color:#12a15a}.kpi .c b{color:#2f5e9e}.kpi div{padding:10px 4px}
.notice{background:#eaf7ef;color:#12804a;border-radius:8px;padding:9px 12px;font-size:13px;margin-bottom:10px}
.tabs{display:flex;gap:6px;margin-bottom:8px}.tabs button{flex:1;border:1px solid #ddd6cf;background:#fff;border-radius:8px;padding:8px 2px;font-size:13px;white-space:nowrap}.tabs button.cxt{font-size:12px}
.tabs button.on{background:#b08554;color:#fff;border-color:#b08554}
.tabs.v button.on{background:#2f5e9e;border-color:#2f5e9e}
select.d{width:100%;border:1px solid #ddd6cf;border-radius:9px;padding:9px 10px;font-size:15px;margin-bottom:8px;background:#fff;color:#3a342e}
input.s{width:100%;border:1px solid #ddd6cf;border-radius:9px;padding:10px 12px;font-size:15px;margin-bottom:10px;background:#fff}
.card{background:#fff;border-radius:11px;padding:11px 12px;margin-bottom:9px}
.top{display:flex;align-items:center;gap:8px}.no{font-family:Menlo,monospace;font-size:13px;color:#8a8079}.nm{font-weight:bold;flex:1}
.b{font-size:12px;font-weight:bold;border-radius:10px;padding:2px 9px}.b.came{background:#e8eff9;color:#2f5e9e}.card.done{box-shadow:inset 4px 0 0 #2f5e9e}.b.paid{background:#eaf7ef;color:#12a15a}.b.unpaid{background:#fdf0eb;color:#c0562f}
.acts{display:flex;gap:8px;margin-top:8px}.acts a.edit{flex:1;margin-top:0}a.edit.cx{color:#b3402c;border-color:#efc9bd}
.card.off{background:#efebe7;color:#8a8079}.b.cxl{background:#e4ded8;color:#6c6056}.cxline{color:#8a8079}
.meta{font-size:13.5px;margin-top:3px;line-height:1.5}.tel a{color:#2f5e9e}.rem{font-size:12px;color:#c0562f}.chg{font-size:12px;color:#2f5e9e}a.edit{display:block;text-align:center;margin-top:8px;font-size:13px;color:#6c6056;border:1px solid #ddd6cf;border-radius:8px;padding:7px;text-decoration:none;background:#fff}
button.came{display:block;width:100%;margin-top:8px;border:0;background:#2f5e9e;color:#fff;font-size:15px;font-weight:bold;border-radius:8px;padding:10px}
.paidline.cameline{color:#2f5e9e}
a.pay{display:block;width:100%;margin-top:9px;border:0;background:#12a15a;color:#fff;font-size:15px;font-weight:bold;border-radius:8px;padding:10px;text-align:center;text-decoration:none}
.paidline{display:flex;justify-content:space-between;align-items:center;margin-top:8px;font-size:12.5px;color:#12a15a}
.paidline.cxline{color:#8a8079}
button.undo{border:1px solid #ddd6cf;background:#fff;color:#8a8079;border-radius:6px;padding:4px 10px;font-size:12px}
h2{font-size:14px;color:#6c6056;margin:16px 0 6px}
table{width:100%;border-collapse:collapse;background:#fff;border-radius:10px;overflow:hidden;font-size:13px}
th,td{padding:7px 9px;border-bottom:1px solid #eee7df;text-align:left;vertical-align:top}th{background:#fdfaf6;color:#6c6056}
td.n,th.n{text-align:right;white-space:nowrap}td.nw{white-space:nowrap}.tm{font-size:12px;color:#8a8079}td.it{font-size:12px;color:#6e655d}
.empty{text-align:center;color:#8a8079;padding:30px 0;font-size:14px}
details.ops{background:#fff;border-radius:10px;padding:10px 12px;font-size:13px}details.ops summary{color:#6c6056;font-weight:bold;cursor:pointer}
.op{display:flex;flex-wrap:wrap;gap:2px 10px;padding:8px 0;border-bottom:1px solid #eee7df}.op .ot{color:#8a8079;white-space:nowrap}.op .oa{font-weight:bold}.op .on{flex-basis:100%}.op .od{flex-basis:100%;font-size:12px;color:#8a8079}
.opnote{font-size:12px;color:#8a8079;line-height:1.6;margin-top:8px}
.me{font-size:12.5px;color:#6c6056;margin:2px 0 0}.me a{color:#2f5e9e}details.ops+details.ops{margin-top:8px}
@media print{a.pay,.me,details.ops,h2.oph,.tabs,input.s,select.d,button,form,a.edit,.card.off{display:none!important}body{background:#fff}}
</style></head><body>
<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>${esc(form.title || form.name)}</h1>
${me ? `<div class="me">この端末：<b>${esc(me.name)}</b> さん${deviceUrl ? `　<a href="${esc(deviceUrl)}">名前を変える</a>` : ''}</div>` : ''}
<div class="kpi"><div>ご予約<b>${rows.length}</b></div><div class="p">代済<b>${paid}</b></div><div class="u">代未<b>${unpaid}</b></div><div class="c">来店済<b>${came}</b></div></div>
${notice ? `<div class="notice">${esc(notice)}</div>` : ''}
<div class="tabs p"><button class="on" data-f="all">すべて</button><button data-f="0">代未だけ</button><button data-f="1">代済だけ</button>${cancelled.length ? `<button class="cxt" data-f="c">キャンセル${cancelled.length}</button>` : ''}</div>
<div class="tabs v"><button class="on" data-v="all">来店：すべて</button><button data-v="0">来店未</button><button data-v="1">来店済</button></div>
${dates.length > 1 ? `<select class="d" id="d"><option value="">受け取り日：すべて</option>${dates.map((d) => `<option value="${esc(d)}">${esc(d)}だけ</option>`).join('')}</select>` : ''}
<input class="s" type="search" placeholder="受付番号・お名前・電話番号でさがす" id="q">
<div id="list">${rows.length ? cards : `<div class="empty">まだご予約はありません</div>${cards}`}</div>
<h2>日にち・時間帯ごとの${unit === '台' ? '台数' : '件数'}</h2>
<table><tr><th>日にち・時間帯</th><th class="n">${unit === '台' ? '台数' : '件数'}</th>${hasItems ? '<th>内訳</th>' : ''}</tr>${sumRows || '<tr><td colspan="3" class="empty">—</td></tr>'}</table>
${ops ? `<h2 class="oph">操作の履歴</h2>
<details class="ops"><summary>直近${ops.length}件を見る（新しい順）</summary>${opRows || '<div class="empty">まだ操作はありません</div>'}
<p class="opnote">代済・キャンセル・来店済み・内容の変更を、押した時刻・お名前・端末といっしょに残しています。端末の記号（例：iPhone・3F2）が同じなら、同じ端末・同じ回線からの操作です。回線（Wi-Fiと携帯の電波）が変わると記号も変わります。「記録の開始前」は、この履歴を取り始める前の操作です。</p></details>` : ''}
${devices ? `<details class="ops"><summary>この一覧を使っている端末（${devices.filter((d) => !d.revoked_at).length}台）</summary>${devRows || '<div class="empty">まだ登録はありません</div>'}
<p class="opnote">新しい端末が登録されると、お店の通知先のLINEへお知らせが届きます。見覚えのない端末は、そのお知らせの中のリンクから止められます。</p></details>` : ''}
<script>
(function(){var f='all',g='all',q=document.getElementById('q'),d=document.getElementById('d');
function ap(){var v=(q.value||'').toLowerCase(),dv=d?d.value:'';document.querySelectorAll('.card').forEach(function(c){
var ok=(f==='all'?c.dataset.paid!=='c':c.dataset.paid===f)&&(f==='c'||g==='all'||c.dataset.came===g)&&(!dv||c.dataset.date===dv)&&(!v||c.dataset.q.indexOf(v)>=0);c.style.display=ok?'':'none';});}
q.addEventListener('input',ap);if(d)d.addEventListener('change',ap);
function tab(sel,set){document.querySelectorAll(sel+' button').forEach(function(b){b.addEventListener('click',function(){
document.querySelectorAll(sel+' button').forEach(function(x){x.classList.remove('on')});b.classList.add('on');set(b);ap();});});}
tab('.tabs.p',function(b){f=b.dataset.f;});tab('.tabs.v',function(b){g=b.dataset.v;});})();
</script></body></html>`;
}

/** 締め切り後に予約フォームを開いた方へ出す画面。 */
function renderClosedPage(form, tenantName, { notOpen = false } = {}) {
  const opens = notOpen && form.opens_at ? require('./payreminder').fmtDue(form.opens_at) : '';
  const msg = notOpen
    ? `ご予約の受付は${esc(opens)}から始まります。<br>もうしばらくお待ちください。`
    : '受付は終了しました。<br>たくさんのご予約をありがとうございました。';
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${notOpen ? '受付開始前です' : '受付は終了しました'}</title>
<style>body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f0f4f8;color:#333;padding:40px 16px;text-align:center}
.card{background:#fff;border-radius:16px;padding:40px 18px;max-width:480px;margin:0 auto;box-shadow:0 2px 8px rgba(0,0,0,.08)}h2{color:#6c6056;margin-bottom:12px}</style></head><body>
<div class="card"><h2>${esc(form.title || form.name)}</h2><p>${msg}</p>
${notOpen && /^https:\/\//.test(form.image_url || '') ? `<img src="${esc(form.image_url)}" alt="" style="width:100%;border-radius:12px;margin-top:18px;display:block">` : ''}
${tenantName ? `<p style="margin-top:14px;color:#888;font-size:13px">${esc(tenantName)}</p>` : ''}</div></body></html>`;
}

/** 予約内容の変更画面。今の内容を入れた状態で、フォームと同じ項目を出す。 */
function renderEditPage({ tenantName, form, row, actionBase, error }) {
  const fields = form.fields || [];
  const cur = row.answers || {};
  const items = fields.map((f, i) => {
    if (f.type === 'birthday') return '';
    const v = cur[f.label] == null ? '' : String(cur[f.label]);
    const label = `<label class="q">${esc(f.label)}${f.closed ? '（受付終了）' : ''}</label>`;
    if (f.type === 'qty') {
      const opts = (f.options || []).slice();
      if (v && !opts.includes(v)) opts.unshift(v);
      return label + `<select name="q${i}"><option value="">－（なし）</option>${opts.map((o) => `<option${o === v ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
    }
    if (f.type === 'radio' || f.type === 'select') {
      const opts = (f.options || []).slice();
      if (v && !opts.includes(v)) opts.unshift(v); // 今の値が選択肢から消えていても残す
      return label + `<select name="q${i}">${f.required ? '' : '<option value="">（なし）</option>'}${opts.map((o) => `<option${o === v ? ' selected' : ''}>${esc(o)}</option>`).join('')}</select>`;
    }
    if (f.type === 'slot') { // 今の枠と、空いている枠だけ
      const free = (form.slot_days || []).map((d) => ({ l: d.label, o: d.times.filter((t) => !t.full).map((t) => `${d.label} ${t.time}`).filter((o) => o !== v) })).filter((d) => d.o.length);
      return label + `<select name="q${i}">${v ? `<option selected>${esc(v)}</option>` : '<option value="">（なし）</option>'}${free.map((d) => `<optgroup label="${esc(d.l)}">${d.o.map((o) => `<option>${esc(o)}</option>`).join('')}</optgroup>`).join('')}</select>`;
    }
    if (f.type === 'checkbox') {
      const sel = v.split(/[、,]\s*/).filter(Boolean);
      return label + `<div class="cb">${(f.options || []).map((o) => `<label><input type="checkbox" name="q${i}" value="${esc(o)}"${sel.includes(o) ? ' checked' : ''}> ${esc(o)}</label>`).join('')}</div>`;
    }
    if (f.type === 'textarea') return label + `<textarea name="q${i}" rows="3">${esc(v)}</textarea>`;
    return label + `<input type="text" name="q${i}" value="${esc(v)}">`;
  }).join('');
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>ご予約内容の変更</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f4f2ef;color:#3a342e;padding:14px;max-width:560px;margin:0 auto}
.shop{font-size:12px;color:#8a8079}h1{font-size:17px;color:#6c6056;margin:4px 0 10px}
.box{background:#fff;border-radius:12px;padding:14px}
.no{font-family:Menlo,monospace;font-size:13px;color:#8a8079;margin-bottom:6px}
.q{display:block;font-size:13px;font-weight:bold;margin:12px 0 5px;color:#6c6056}
input[type=text],select,textarea{width:100%;font-size:16px;border:1px solid #ddd6cf;border-radius:8px;padding:9px 10px;background:#fff}
.cb label{display:block;font-size:15px;margin:4px 0}
.notify{display:flex;gap:8px;align-items:flex-start;margin-top:16px;font-size:14px;line-height:1.5}
.notify input{margin-top:3px;width:18px;height:18px}
button{display:block;width:100%;margin-top:16px;border:0;background:#12a15a;color:#fff;font-size:16px;font-weight:bold;border-radius:9px;padding:12px}
a.back{display:block;text-align:center;margin-top:12px;font-size:14px;color:#6c6056}
.err{background:#fdf0eb;color:#c0562f;border-radius:8px;padding:9px 12px;font-size:13px;margin-bottom:10px}
</style></head><body>
<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>ご予約内容の変更</h1>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<form method="POST" action="${actionBase}/answers/${esc(row.id)}/edit" class="box">
<div class="no">受付番号 ${esc(row.no)}</div>
${items}
<label class="notify"><input type="checkbox" name="notify" value="1"${row.lineUserId ? ' checked' : ' disabled'}>
<span>${row.lineUserId ? 'お客様に、変更後の内容をLINEでお知らせする' : 'この方はLINEのお相手が分からないため、LINEでのお知らせはできません（お電話でお伝えください）'}</span></label>
<button>この内容で変更する</button>
</form>
<a class="back" href="${actionBase}">一覧に戻る</a>
</body></html>`;
}

/** キャンセルの確かめ画面。押し間違えを防ぐため、一覧から1画面はさむ。 */
/** 商品名に入っている金額×台数の合計（例：「フレジェ 15cm角 5,720円」×1台）。金額が読めない商品があれば null。 */
function totalYen(row) {
  const items = row.items || [];
  if (!items.length) return null;
  let sum = 0;
  for (const it of items) {
    const m = /([0-9][0-9,]*)円/.exec(String(it.name || ''));
    if (!m) return null;
    sum += Number(m[1].replace(/,/g, '')) * (it.qty || 1);
  }
  return sum;
}

/**
 * 「代済にする」の確かめ画面（2026-12-04 モンテローザ様：お支払いがまだの方に「お支払いを確認しました」が届いた）。
 * 一覧では、同じケーキ・同じ受け取り日の予約が並ぶ。押したらすぐ確定せず、お名前・内容・合計を大きく出して確かめる。
 * sameRows = 受け取り日・時間帯・商品が同じ、ほかの有効な代未の予約。
 */
function renderPaidPage({ tenantName, row, actionBase, sameRows, ownerEntered }) {
  const total = totalYen(row);
  const same = sameRows || [];
  const lineNote = !row.lineUserId ? 'LINEと結び付いていないご予約です。お客様へのLINEは送りません。'
    : ownerEntered ? 'お店の方のLINEから入力したご予約です。「お支払いを確認しました」は、お客様ではなく、入力した方のLINEに届きます。'
      : '押すと、お客様に「お支払いを確認しました」とLINEが届きます。';
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>代済の確かめ</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f4f2ef;color:#3a342e;padding:14px;max-width:560px;margin:0 auto}
.shop{font-size:12px;color:#8a8079}h1{font-size:17px;color:#6c6056;margin:4px 0 10px}
.box{background:#fff;border-radius:12px;padding:16px 14px}
.no{font-family:Menlo,monospace;font-size:15px;color:#6c6056;margin-bottom:4px}
.nm{font-weight:bold;font-size:26px;line-height:1.35;margin-bottom:10px;word-break:break-all}
.meta{font-size:16px;line-height:1.6;margin-top:3px}
.sum{margin-top:12px;padding-top:10px;border-top:1px solid #eee7df;font-size:15px;color:#6c6056}.sum b{font-size:24px;color:#3a342e;margin-left:6px}
.warn{background:#fff4d6;color:#7a5200;border:1px solid #ecd28a;border-radius:8px;padding:10px 12px;font-size:14px;margin-top:12px;line-height:1.6}
.note{font-size:13px;color:#6e655d;margin-top:12px;line-height:1.6}
button{display:block;width:100%;margin-top:16px;border:0;background:#12a15a;color:#fff;font-size:17px;font-weight:bold;border-radius:9px;padding:14px}
a.back{display:block;text-align:center;margin-top:12px;font-size:15px;color:#6c6056;border:1px solid #ddd6cf;border-radius:9px;padding:12px;background:#fff;text-decoration:none}
button .bs{display:block;font-size:13px;font-weight:normal;margin-top:2px}
</style></head><body>
<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>この方を代済にしますか？</h1>
<form method="POST" action="${actionBase}/answers/${esc(row.id)}/paid" class="box">
<div class="no">受付番号 ${esc(row.no)}</div>
<div class="nm">${esc(row.name || '（お名前なし）')} 様</div>
<div class="meta">${esc(row.itemText || row.item || '').replace(/\n/g, '<br>')}</div>
<div class="meta">${esc(row.date)}　${esc(row.time)}</div>
${total != null ? `<div class="sum">お支払いの合計<b>${total.toLocaleString('ja-JP')}円</b></div>` : ''}
${same.length ? `<div class="warn">同じ内容のご予約が、ほかに${same.length}件あります（${same.slice(0, 4).map((r) => `${esc(r.name || r.no)} 様`).join('、')}${same.length > 4 ? ' ほか' : ''}）。<br>お名前と受付番号を、お客様の画面とお確かめください。</div>` : ''}
<div class="note">${lineNote}<br>押し間違えたときは、一覧の「戻す」で代未に戻せます（お客様に届いたLINEは取り消せません）。</div>
<button>代済にする<span class="bs">お支払いを受け取りました</span></button>
</form>
<a class="back" href="${actionBase}">押さずに一覧に戻る</a>
</body></html>`;
}

function renderCancelPage({ tenantName, row, actionBase }) {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>ご予約のキャンセル</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f4f2ef;color:#3a342e;padding:14px;max-width:560px;margin:0 auto}
.shop{font-size:12px;color:#8a8079}h1{font-size:17px;color:#6c6056;margin:4px 0 10px}
.box{background:#fff;border-radius:12px;padding:14px}
.no{font-family:Menlo,monospace;font-size:13px;color:#8a8079;margin-bottom:6px}.nm{font-weight:bold;font-size:16px;margin-bottom:6px}
.meta{font-size:14px;line-height:1.6;margin-top:2px}
.warn{background:#fdf0eb;color:#b3402c;border-radius:8px;padding:9px 12px;font-size:13px;margin-top:12px;line-height:1.6}
.note{font-size:13px;color:#6e655d;margin-top:12px;line-height:1.6}
.notify{display:flex;gap:8px;align-items:flex-start;margin-top:14px;font-size:14px;line-height:1.5}
.notify input{margin-top:3px;width:18px;height:18px;flex:none}
button{display:block;width:100%;margin-top:16px;border:0;background:#b3402c;color:#fff;font-size:16px;font-weight:bold;border-radius:9px;padding:12px}
a.back{display:block;text-align:center;margin-top:14px;font-size:14px;color:#6c6056}
</style></head><body>
<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>ご予約のキャンセル</h1>
<form method="POST" action="${actionBase}/answers/${esc(row.id)}/cancel" class="box">
<div class="no">受付番号 ${esc(row.no)}</div>
<div class="nm">${esc(row.name || '（お名前なし）')} 様</div>
<div class="meta">${esc(row.itemText || row.item || '').replace(/\n/g, '<br>')}</div>
<div class="meta">${esc(row.date)}　${esc(row.time)}</div>
${row.paidAt ? `<div class="warn">この方は代済です（${fmtTime(row.paidAt)} にお支払い確認）。お預かりした代金のお返しは、お店でご対応ください。</div>` : ''}
<div class="note">キャンセルにすると、一覧と台数の集計から外れ、「キャンセル」の札に移ります。予約は消えません。押し間違えたときは、「キャンセル」の札から取り消せます。</div>
<label class="notify"><input type="checkbox" name="notify" value="1"${row.lineUserId ? ' checked' : ' disabled'}>
<span>${row.lineUserId ? 'お客様に「ご予約のキャンセルを承りました」とLINEでお知らせする' : 'この方はLINEのお相手が分からないため、LINEでのお知らせはできません（お電話でお伝えください）'}</span></label>
<button>キャンセルにする</button>
</form>
<a class="back" href="${actionBase}">キャンセルせずに一覧に戻る</a>
</body></html>`;
}

/**
 * 予約内容を変更する。変更前の内容は form_answer_changes に残す（あとから確かめられるように）。
 * @returns {{ok:boolean, changed?:string[], row?:object, error?:string}}
 */
function closedDatesOf(db, tenantId) { const t = db.prepare('SELECT closed_dates FROM tenants WHERE id = ?').get(tenantId); return t && t.closed_dates; }

function applyEdit(db, tenantId, formId, answerId, body, now = Date.now()) {
  const data = listForForm(db, tenantId, formId);
  if (!data) return { ok: false, error: 'フォームが見つかりません' };
  const row = data.rows.find((r) => r.id === answerId);
  if (!row) return { ok: false, error: 'ご予約が見つかりません' };
  const before = { ...row.answers };
  const after = { ...row.answers };
  const changed = [];
  let slot = null;
  data.form.fields.forEach((f, i) => {
    if (f.type === 'birthday') return;
    const key = `q${i}`;
    let v;
    if (f.type === 'checkbox') {
      const raw = body[key];
      v = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((x) => String(x).trim()).filter(Boolean).join('、');
    } else {
      if (!(key in body)) return; // 画面に無い項目は変えない
      v = String(body[key] == null ? '' : body[key]).trim().slice(0, 1000);
    }
    if ((f.type === 'radio' || f.type === 'select' || f.type === 'qty') && v && !(f.options || []).includes(v) && v !== String(before[f.label] || '')) {
      throw Object.assign(new Error(`「${f.label}」の選択肢にない値です`), { statusCode: 400 });
    }
    if (f.required && !v && f.type !== 'qty') throw Object.assign(new Error(`「${f.label}」は空にできません`), { statusCode: 400 });
    if (String(before[f.label] == null ? '' : before[f.label]) !== v) {
      if (f.type === 'slot' && v) {
        slot = require('./slots').resolve(db, { ...data.form, closed_dates: closedDatesOf(db, tenantId) }, f, v, { now, exceptId: answerId });
        if (slot.full) throw Object.assign(new Error(`${v}は満席です。ほかの日時をお選びください`), { statusCode: 400 });
      }
      after[f.label] = v;
      changed.push(f.label);
    }
  });
  const qf = data.form.fields.filter((f) => f.type === 'qty');
  if (qf.some((f) => f.required) && !qf.some((f) => after[f.label])) {
    throw Object.assign(new Error('ご希望の数を1つ以上お選びください'), { statusCode: 400 });
  }
  if (!changed.length) return { ok: true, changed: [], row };
  const tx = db.transaction(() => {
    db.prepare('UPDATE form_answers SET answers_json = ? WHERE id = ? AND tenant_id = ?').run(JSON.stringify(after), answerId, tenantId);
    if (slot) db.prepare('UPDATE form_answers SET slot_ymd = ?, slot_time = ? WHERE id = ? AND tenant_id = ?').run(slot.ymd, slot.time, answerId, tenantId);
    db.prepare(`INSERT INTO form_answer_changes (id, tenant_id, form_id, answer_id, before_json, after_json, changed_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(`fac_${crypto.randomBytes(9).toString('hex')}`, tenantId, formId, answerId, JSON.stringify(before), JSON.stringify(after), now);
  });
  tx();
  const fresh = listForForm(db, tenantId, formId).rows.find((r) => r.id === answerId);
  return { ok: true, changed, row: fresh };
}

/** 変更後にお客様へ送る文面。 */
function buildChangedText(row) {
  if (row.slotYmd) return require('./slots').changedText(row);
  return (
    'ご予約内容を変更いたしました。\n\n'
    + `受付番号: ${row.no}\n`
    + itemLinesText(row)
    + (row.date || row.time ? `・${row.date}　${row.time}\n` : '')
    + '\nお受け取りの際は、このメッセージをお見せください。\n'
    + '内容に誤りがございましたら、このLINEでお知らせください。'
  );
}

module.exports = {
  closedDatesOf, fmtTime, esc,
  ensureStaffToken, listForForm, summarize, markPaid, unmarkPaid, buildPaidText, isClosed,
  renderStaffPage, renderClosedPage, pickKeys, receiptNo,
  renderEditPage, applyEdit, buildChangedText, isNotOpenYet, qtyOf, itemLinesText,
  markCancelled, unmarkCancelled, buildCancelledText, renderCancelPage,
  markPickedUp, unmarkPickedUp, logOp, listOps, deviceLabel, renderPaidPage, totalYen,
};
