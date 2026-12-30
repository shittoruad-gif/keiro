'use strict';

// 回答フォーム（Lステップの「回答フォーム」相当）。
// 公開ページ /f/:id で回答を受け付け、署名付きURL（{form:ID}差し込み）経由なら
// 回答者の友だちを自動特定してタグ付与＋スコア加点する。
const config = require('./config');
const { newId, verifyToken } = require('./sign');
const slots = require('./slots');
const { escapeHtml } = require('./util');
const friends = require('./friends');

// qty = 商品ごとの数（選択肢は「1台,2台…」）。何も選ばない＝0。qty が1つでも必須なら「qty のどれか1つ以上」を必須とする（2026-10-11 モンテローザ様：1回で複数の種類を予約）
// date = 受け取り日（お店のお休みを除いた営業日だけを選択肢に出す・businessdays.js）2026-10-31
// menu = 写真のカードを押して選ぶ商品の一覧（商品ごとに写真・説明・サイズと値段）。保存は1つの欄だが、受け付け・一覧・集計では
//        「商品 サイズ（補足）値段」の qty の欄に展開して扱う（expandFields）。2026-12-05 モンテローザ様 ホールケーキ
const FIELD_TYPES = new Set(['text', 'textarea', 'select', 'radio', 'checkbox', 'birthday', 'qty', 'date', 'menu', 'slot']);
const MAX_FIELDS = 20;

function cleanStr(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n); }

function normalizeMenu(f) {
  const products = (Array.isArray(f.products) ? f.products : []).slice(0, 12).map((p) => ({
    name: cleanStr(p && p.name, 40),
    image: /^https:\/\/[^\s"'<>]+$/.test(String((p && p.image) || '')) ? String(p.image).slice(0, 500) : '',
    desc: cleanStr(p && p.desc, 200),
    sizes: (Array.isArray(p && p.sizes) ? p.sizes : []).slice(0, 8).map((z) => ({
      label: cleanStr(z && z.label, 20), note: cleanStr(z && z.note, 30),
      price: Math.max(0, Math.min(1000000, parseInt(z && z.price, 10) || 0)),
    })).filter((z) => z.label),
  })).filter((p) => p.name && p.sizes.length);
  const max = Math.max(1, Math.min(20, parseInt(f.max, 10) || 5));
  return { products, max, or: cleanStr(f.or, 100) };
}

/** メニューの1行（商品×サイズ）の名前。値段を入れておくと、代済の確かめで合計が出る（reservations.totalYen）。 */
function menuItemLabel(p, z) {
  return `${p.name} ${z.label}${z.note ? `（${z.note}）` : ''}${z.price ? ` ${z.price.toLocaleString('ja-JP')}円` : ''}`;
}

/** menu の欄を qty の欄に展開する（menu が無ければそのまま返す・展開済みを渡しても同じ）。 */
function expandFields(fields) {
  const out = [];
  (Array.isArray(fields) ? fields : []).forEach((f, gi) => {
    if (!f || f.type !== 'menu') { out.push(f); return; }
    const opts = []; for (let n = 1; n <= (f.max || 5); n++) opts.push(`${n}台`);
    (f.products || []).forEach((p, pi) => (p.sizes || []).forEach((z, si) => out.push({
      label: menuItemLabel(p, z), type: 'qty', options: opts, required: !!f.required,
      menu: { group: gi, p: pi, s: si, title: f.label, or: f.or || '' },
    })));
  });
  return out;
}

function normalizeFields(fields) {
  const out = [];
  for (const f of (Array.isArray(fields) ? fields : []).slice(0, MAX_FIELDS)) {
    const label = (f.label || '').toString().trim().slice(0, 100);
    if (!label) continue;
    const type = FIELD_TYPES.has(f.type) ? f.type : 'text';
    const options = (type === 'select' || type === 'radio' || type === 'checkbox' || type === 'qty')
      ? (Array.isArray(f.options) ? f.options : String(f.options || '').split(','))
          .map((o) => String(o).trim()).filter(Boolean).slice(0, 20)
      : [];
    const closed = f.closed === true ? { closed: true } : {}; // 受付終了（完売）。前の回答は一覧・集計に残す
    if (type === 'menu') { out.push({ label, type, options: [], required: !!f.required, ...closed, ...normalizeMenu(f) }); continue; }
    if (type === 'slot') { // 時間枠の予約。1つのフォームに1つだけ
      if (!out.some((x) => x.type === 'slot')) out.push({ label, type, options: [], required: !!f.required, ...closed, ...slots.normalizeSlot(f) });
      continue;
    }
    // 満席（日にち×時間帯）：この欄の選択肢のうち、ある日にちだけ選べなくする。[{date:'12月24日（木）', option:'16:00〜18:00'}]（2026-12-12 モンテローザ様）
    const full = (type === 'radio' || type === 'select') && Array.isArray(f.full)
      ? f.full.map((x) => ({ date: String((x && x.date) || '').trim().slice(0, 40), option: String((x && x.option) || '').trim() }))
          .filter((x) => x.date && options.includes(x.option)).slice(0, 100)
      : [];
    // このフォームだけ選べない日（お店のお休みとは別）。['2026-12-23', …]（2026-12-14 モンテローザ様：ホールケーキはクリスマス3日間を受けない）
    const off = type === 'date' ? require('./businessdays').parseList(f.off).slice(0, 120) : [];
    out.push({ label, type, options, required: !!f.required, ...closed, ...(full.length ? { full } : {}), ...(off.length ? { off } : {}) });
  }
  return out;
}

function listForms(db, tenantId) {
  return db.prepare(
    `SELECT f.*, (SELECT COUNT(*) FROM form_answers a WHERE a.form_id = f.id) AS answer_count
     FROM forms f WHERE f.tenant_id = ? ORDER BY f.created_at DESC`
  ).all(tenantId).map((f) => ({ ...f, fields: JSON.parse(f.fields_json || '[]'), public_url: `${config.baseUrl}/f/${f.id}` }));
}

function getForm(db, tenantId, id) {
  const f = db.prepare('SELECT * FROM forms WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!f) return null;
  return { ...f, fields: JSON.parse(f.fields_json || '[]'), public_url: `${config.baseUrl}/f/${f.id}` };
}

function createForm(db, tenantId, { name, title, description, fields, tag, active, confirm_text, done_text }) {
  const norm = normalizeFields(fields);
  if (!norm.length) return { error: '質問を1つ以上設定してください' };
  const id = newId('frm');
  db.prepare(
    `INSERT INTO forms (id, tenant_id, name, title, description, fields_json, tag, active, confirm_text, done_text, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, tenantId, String(name || 'フォーム'), title ? String(title).slice(0, 200) : null,
    description ? String(description).slice(0, 2000) : null, JSON.stringify(norm),
    tag ? String(tag).trim() : null, active === false ? 0 : 1, confirm_text ? String(confirm_text).slice(0, 2000) : null, done_text ? String(done_text).slice(0, 1000) : null, Date.now(), Date.now());
  return getForm(db, tenantId, id);
}

/** 広告の成果として送る種類。決まった値以外は「送らない」 */
function normalizeMetaEvent(v) {
  return v === 'Schedule' || v === 'Lead' ? v : null;
}

function updateForm(db, tenantId, id, fields) {
  const f = db.prepare('SELECT id FROM forms WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!f) return null;
  const sets = []; const vals = [];
  if ('name' in fields) { sets.push('name = ?'); vals.push(String(fields.name || '')); }
  if ('title' in fields) { sets.push('title = ?'); vals.push(fields.title ? String(fields.title).slice(0, 200) : null); }
  if ('description' in fields) { sets.push('description = ?'); vals.push(fields.description ? String(fields.description).slice(0, 2000) : null); }
  if ('fields' in fields) {
    const norm = normalizeFields(fields.fields);
    if (!norm.length) return { error: '質問を1つ以上設定してください' };
    sets.push('fields_json = ?'); vals.push(JSON.stringify(norm));
  }
  if ('tag' in fields) { sets.push('tag = ?'); vals.push(fields.tag ? String(fields.tag).trim() : null); }
  if ('confirm_text' in fields) { sets.push('confirm_text = ?'); vals.push(fields.confirm_text ? String(fields.confirm_text).slice(0, 2000) : null); }
  if ('done_text' in fields) { sets.push('done_text = ?'); vals.push(fields.done_text ? String(fields.done_text).slice(0, 1000) : null); }
  if ('opens_at' in fields) { const c = Number(fields.opens_at); sets.push('opens_at = ?'); vals.push(Number.isFinite(c) && c > 0 ? c : null); }
  if ('image_url' in fields) { const u = String(fields.image_url || '').trim(); sets.push('image_url = ?'); vals.push(/^https:\/\/\S+$/.test(u) ? u.slice(0, 500) : null); }
  if ('closes_at' in fields) { const c = Number(fields.closes_at); sets.push('closes_at = ?'); vals.push(Number.isFinite(c) && c > 0 ? c : null); }
  if ('pay_due_at' in fields) { const c = Number(fields.pay_due_at); sets.push('pay_due_at = ?'); vals.push(Number.isFinite(c) && c > 0 ? c : null); }
  if ('remind_dates' in fields) {
    const ds = require('./payreminder').parseDates(fields.remind_dates);
    sets.push('remind_dates = ?'); vals.push(ds.length ? JSON.stringify(ds) : null);
  }
  if ('remind_hour' in fields) { const h = parseInt(fields.remind_hour, 10); sets.push('remind_hour = ?'); vals.push(h >= 0 && h <= 23 ? h : null); }
  if ('remind_text' in fields) { sets.push('remind_text = ?'); vals.push(fields.remind_text ? String(fields.remind_text).slice(0, 1500) : null); }
  if ('active' in fields) { sets.push('active = ?'); vals.push(fields.active ? 1 : 0); }
  if ('meta_event' in fields) { sets.push('meta_event = ?'); vals.push(normalizeMetaEvent(fields.meta_event)); }
  if (sets.length) {
    sets.push('updated_at = ?'); vals.push(Date.now(), id);
    db.prepare(`UPDATE forms SET ${sets.join(', ')} WHERE id = ?`).run(...vals);
  }
  return getForm(db, tenantId, id);
}

function deleteForm(db, tenantId, id) {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM form_answers WHERE form_id = ? AND tenant_id = ?').run(id, tenantId);
    db.prepare('DELETE FROM form_slot_blocks WHERE form_id = ? AND tenant_id = ?').run(id, tenantId);
    db.prepare('DELETE FROM forms WHERE id = ? AND tenant_id = ?').run(id, tenantId);
  });
  tx();
  return { ok: true };
}

function listAnswers(db, tenantId, formId, limit = 500) {
  return db.prepare(
    `SELECT a.*, f2.display_name FROM form_answers a
     LEFT JOIN friends f2 ON f2.tenant_id = a.tenant_id AND f2.line_user_id = a.line_user_id
     WHERE a.tenant_id = ? AND a.form_id = ? ORDER BY a.created_at DESC LIMIT ?`
  ).all(tenantId, formId, limit).map((a) => ({ ...a, answers: JSON.parse(a.answers_json || '{}'), line_user_id: undefined }));
}

/** 送れなかったときの画面（理由と「戻る」）。 */
function renderErrorPage(message, tenantName) {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>入力内容をご確認ください</title>
<style>body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f0f4f8;color:#333;padding:40px 16px;text-align:center}
.card{background:#fff;border-radius:16px;padding:32px 18px;max-width:480px;margin:0 auto;box-shadow:0 2px 8px rgba(0,0,0,.08)}
h2{color:#b3402c;font-size:18px;margin:0 0 14px}p{line-height:1.8;font-size:15px}
a{display:inline-block;margin-top:18px;background:#0f7a6b;color:#fff;border-radius:10px;padding:11px 26px;text-decoration:none;font-weight:700}</style></head><body>
<div class="card"><h2>入力内容をご確認ください</h2><p>${escapeHtml(message)}</p><a href="javascript:history.back()">戻って選び直す</a>
${tenantName ? `<p style="margin-top:14px;color:#888;font-size:13px">${escapeHtml(tenantName)}</p>` : ''}</div></body></html>`;
}

/** 公開フォームページのHTML。 */
/** 写真のカードを押して選ぶ一覧（menu）。select は JS が無いときの予備（JS があれば隠して、カードのボタンで動かす）。 */
function renderMenuBlock(raw, items) {
  const cards = (raw.products || []).map((p, pi) => {
    const rows = (p.sizes || []).map((z, si) => {
      const it = items.find((x) => x.f.menu.p === pi && x.f.menu.s === si);
      if (!it) return '';
      const opts = ['<option value="">－</option>'].concat(it.f.options.map((o) => `<option>${escapeHtml(o)}</option>`)).join('');
      return `<div class="sz" data-i="${it.i}" data-price="${z.price}" data-name="${escapeHtml(`${p.name} ${z.label}`)}">
<span class="szl">${escapeHtml(z.label)}<span class="szn">${z.note ? `（${escapeHtml(z.note)}）` : ''}</span></span><span class="szp">${z.price ? `${z.price.toLocaleString('ja-JP')}円` : ''}</span>
<span class="szc"><button type="button" class="szb" data-d="-1" aria-label="${escapeHtml(`${p.name} ${z.label}を1つ減らす`)}">－</button><b class="szn2">0台</b><button type="button" class="szb" data-d="1" aria-label="${escapeHtml(`${p.name} ${z.label}を1つ増やす`)}">＋</button></span>
<select name="q${it.i}" aria-label="${escapeHtml(it.f.label)}">${opts}</select></div>`;
    }).join('');
    return `<div class="mcard">${p.image ? `<img src="${escapeHtml(p.image)}" alt="${escapeHtml(p.name)}" loading="lazy">` : ''}<div class="mcb"><div class="mname">${escapeHtml(p.name)}</div>${p.desc ? `<div class="mdesc">${escapeHtml(p.desc)}</div>` : ''}${rows}</div></div>`;
  }).join('');
  return `<div class="menu" data-max="${raw.max || 5}"><label class="q">${escapeHtml(raw.label)}${raw.required ? ' <span class="req">1つ以上</span>' : ''}</label>
<div class="mhint">ほしいサイズを押してください</div>${cards}${raw.or ? `<div class="mor">ほかのケーキ・飾りのご希望は、下の「${escapeHtml(raw.or)}」にご記入ください。</div>` : ''}</div><div id="after-menu"></div>`;
}

/** 満席の決まり：欄 i に full があれば、日にちの欄（full の日にちを選択肢に持つ欄、なければ date の欄）の番号と組を返す。 */
function fullRule(fields, i) {
  const f = fields[i];
  if (!f || !Array.isArray(f.full) || !f.full.length) return null;
  const dates = f.full.map((p) => p.date);
  let dateIdx = fields.findIndex((x, j) => j !== i && !x.closed && (x.type === 'radio' || x.type === 'select') && (x.options || []).some((o) => dates.includes(o)));
  if (dateIdx < 0) dateIdx = fields.findIndex((x, j) => j !== i && x.type === 'date');
  return dateIdx < 0 ? null : { dateIdx, pairs: f.full };
}

function renderPublicPage(form, tenantName) {
  const raw = form.fields;
  const ex = expandFields(raw);
  const hasMenu = ex.some((f) => f.menu);
  const qtyIdx = ex.map((f, i) => (f.type === 'qty' && !f.menu && !f.closed ? i : -1)).filter((i) => i >= 0);
  const qtyReq = ex.some((f) => f.type === 'qty' && !f.menu && !f.closed && f.required);
  const fields = ex.map((f, i) => {
    if (f.closed) return ''; // 受付終了（完売）の欄は出さない（番号 q{i} はずらさない）
    if (f.menu) {
      if (f.menu.p !== 0 || f.menu.s !== 0) return '';
      const items = ex.map((x, j) => ({ f: x, i: j })).filter((x) => x.f.menu && x.f.menu.group === f.menu.group);
      return renderMenuBlock(raw[f.menu.group], items);
    }
    if (f.type === 'qty') {
      const head = i === qtyIdx[0] ? `<label class="q">ご希望の数をお選びください${qtyReq ? ' <span class="req">1つ以上</span>' : ''}</label>` : '';
      const opts = ['<option value="">－</option>'].concat(f.options.map((o) => `<option>${escapeHtml(o)}</option>`)).join('');
      return `${head}<div class="qrow"><span class="qn">${escapeHtml(f.label)}</span><select name="q${i}" aria-label="${escapeHtml(f.label)}">${opts}</select></div>`;
    }
    const req = f.required ? ' required' : '';
    const label = `<label class="q">${escapeHtml(f.label)}${f.required ? ' <span class="req">必須</span>' : ''}</label>`;
    if (f.type === 'date') {
      const offs = new Set(f.off || []);
      const days = require('./businessdays').availableDates(form.closed_dates).filter((d) => !offs.has(d.ymd));
      const opts = ['<option value="">選択してください</option>'].concat(days.map((d) => `<option>${escapeHtml(d.label)}</option>`)).join('');
      return `${label}<select name="q${i}"${req}>${opts}</select><div class="multi-hint">※ お休みの日は選べません</div>`;
    }
    if (f.type === 'slot') return slots.renderPublicField(f, i, form.slot_days, escapeHtml);
    if (f.type === 'textarea') return `${label}<textarea name="q${i}"${req} rows="4"></textarea>`;
    if (f.type === 'select') {
      const opts = ['<option value="">選択してください</option>']
        .concat(f.options.map((o) => `<option>${escapeHtml(o)}</option>`)).join('');
      return `${label}<select name="q${i}"${req}>${opts}</select>`;
    }
    if (f.type === 'radio') {
      const opts = f.options.map((o, j) =>
        `<label class="radio"><input type="radio" name="q${i}" value="${escapeHtml(o)}"${j === 0 && f.required ? ' required' : ''}> ${escapeHtml(o)}<span class="fullmk"></span></label>`).join('');
      const fu = fullRule(ex, i);
      const attr = fu ? ` data-full="${escapeHtml(JSON.stringify(fu.pairs))}" data-dateq="q${fu.dateIdx}"` : '';
      return `${label}<div class="radios"${attr}>${opts}</div>`;
    }
    if (f.type === 'birthday') {
      const year = new Date().getFullYear();
      const ys = ['<option value="">年</option>'];
      for (let y = year; y >= year - 100; y--) ys.push(`<option>${y}</option>`);
      const ms = ['<option value="">月</option>'];
      for (let m = 1; m <= 12; m++) ms.push(`<option>${m}</option>`);
      const ds = ['<option value="">日</option>'];
      for (let d = 1; d <= 31; d++) ds.push(`<option>${d}</option>`);
      return `${label}<div class="bday"><select name="q${i}y"${req}>${ys.join('')}</select><select name="q${i}m"${req}>${ms.join('')}</select><select name="q${i}d"${req}>${ds.join('')}</select></div>`;
    }
    if (f.type === 'checkbox') {
      // 複数選択可（必須チェックはサーバー側で「1つ以上」を検証）
      const opts = f.options.map((o) =>
        `<label class="radio"><input type="checkbox" name="q${i}" value="${escapeHtml(o)}"> ${escapeHtml(o)}</label>`).join('');
      return `${label}<div class="radios">${opts}<div class="multi-hint">※ 複数選択できます</div></div>`;
    }
    return `${label}<input type="text" name="q${i}"${req}>`;
  }).join('');
  return `<!DOCTYPE html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(form.title || form.name)}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f0f4f8;color:#333;padding:16px;max-width:560px;margin:0 auto}
h1{font-size:20px;padding:20px 0 6px;color:#0f7a6b}
.hero{display:block;width:100%;border-radius:12px;margin:6px 0 16px}
.desc{color:#555;font-size:14px;line-height:1.7;margin-bottom:18px;white-space:pre-wrap}
form{background:#fff;border-radius:16px;padding:22px 18px;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.q{display:block;font-weight:700;font-size:14px;margin:16px 0 6px}
.q:first-child{margin-top:0}
.req{color:#b3402c;font-size:11px;font-weight:700}
input[type=text],textarea,select{width:100%;padding:10px;border:1px solid #cfd8e3;border-radius:8px;font-size:15px}
.radios{display:flex;flex-direction:column;gap:6px}
.menu{margin:0 -6px 6px}.mhint{font-size:13px;color:#8a1f25;font-weight:700;margin:0 0 10px}
.mcard{display:flex;background:#fbf8f4;border:1px solid #eee4d8;border-radius:12px;overflow:hidden;margin-bottom:10px}
.mcard img{width:92px;object-fit:cover;flex:none;background:#eee}.mcb{flex:1;min-width:0;padding:10px 10px 4px}
.mname{font-family:'Hiragino Mincho ProN',serif;font-weight:700;color:#8a1f25;font-size:17px;margin-bottom:3px}.mdesc{font-size:12px;color:#6e655d;line-height:1.5;margin-bottom:6px}
.sz{display:flex;align-items:center;gap:4px;background:#fff;border:1.5px solid #e6ddd2;border-radius:9px;padding:7px 8px;margin-bottom:6px;cursor:pointer;min-height:42px}
.szl{flex:1;font-size:12px;color:#5a4e46;white-space:nowrap}.szp{font-weight:700;font-size:15px;white-space:nowrap}
.szc{display:none;align-items:center;gap:6px}.szb{width:30px;height:30px;border-radius:50%;border:1.5px solid #12a15a;background:#fff;color:#12a15a;font-size:17px;font-weight:700;line-height:1;padding:0;margin:0;display:inline-block}
.szn2{min-width:34px;text-align:center;color:#12a15a;font-size:14px}
.sz select{width:84px;flex:none;padding:6px}
.mjs .sz select{display:none}.mjs .sz.on{border-color:#12a15a;background:#eefaf3}.mjs .sz.on .szc{display:flex}.mjs .sz.on .szp,.mjs .sz.on .szn{display:none}.mjs .sz.on .szl{font-size:15px;font-weight:700;color:#12a15a}
.mor{font-size:12.5px;color:#6e655d;line-height:1.6;margin:2px 2px 4px}
.mbar{display:none}.mjs .mbar{display:block;position:fixed;left:0;right:0;bottom:0;background:#fff;border-top:1px solid #ddd;padding:9px 16px 12px;box-shadow:0 -4px 14px rgba(0,0,0,.08);z-index:10}
.mbi{max-width:560px;margin:0 auto}.msel{font-size:12.5px;color:#5a4e46;line-height:1.5;max-height:38px;overflow:hidden}.msel.none{color:#999}
.mrow{display:flex;align-items:center;justify-content:space-between;margin-top:5px}.mtot{font-size:13px;color:#666}.mtot b{font-size:21px;color:#333;margin-left:4px}
#mgo{width:auto;margin:0;background:#0f7a6b;color:#fff;border:0;border-radius:10px;padding:10px 18px;font-size:15px;font-weight:700}
.mjs body{padding-bottom:110px}
.bday{display:flex;gap:8px}
.bday select{flex:1}
.radio{font-size:14px}.radio.isfull{color:#aaa}.fullmk{color:#b03a2e;font-weight:700;margin-left:4px}
.qrow{display:flex;align-items:center;gap:10px;padding:8px 0;border-bottom:1px solid #e6ebf0}.qrow .qn{flex:1;font-size:14px;line-height:1.5}.qrow select{width:96px;flex:none}
.multi-hint{font-size:11px;color:#8a949e;margin-top:2px}
button{display:block;width:100%;margin-top:22px;background:#0f7a6b;color:#fff;border:none;border-radius:10px;padding:13px;font-size:16px;font-weight:700;cursor:pointer}
.done{background:#fff;border-radius:16px;padding:40px 18px;text-align:center;box-shadow:0 2px 8px rgba(0,0,0,.08)}
.done h2{color:#0f7a6b;margin-bottom:8px}
.foot{text-align:center;color:#999;font-size:12px;margin:16px 0}
${ex.some((f) => f.type === 'slot') ? slots.PUBLIC_CSS : ''}
</style></head><body>
<h1>${escapeHtml(form.title || form.name)}</h1>
${/^https:\/\//.test(form.image_url || '') ? `<img class="hero" src="${escapeHtml(form.image_url)}" alt="">` : ''}
${form.description ? `<p class="desc">${escapeHtml(form.description)}</p>` : ''}
${form.slot_guest ? '<p class="desc">ご予約は、LINEのトークに届いたご予約のリンクから開いてお送りください。</p>' : ''}
<form method="POST">
<input type="hidden" name="_k" value="${require('crypto').randomBytes(12).toString('hex')}">
${fields}
<button type="submit">送信する</button>
</form>
<p class="foot">${escapeHtml(tenantName || '')}</p>
${hasMenu ? `<div class="mbar" id="mbar"><div class="mbi"><div class="msel" id="msel">まだ選ばれていません</div><div class="mrow"><span class="mtot">合計<b id="mtot">0円</b></span><button type="button" id="mgo">入力へ進む</button></div></div></div>
<script>(function(){var R=document.documentElement;R.classList.add('mjs');
function yen(v){return v.toLocaleString('ja-JP')+'円';}
function draw(){var t=0,L=[];document.querySelectorAll('.sz').forEach(function(z){var s=z.querySelector('select'),n=parseInt(s.value,10)||0;
z.classList.toggle('on',n>0);z.querySelector('.szn2').textContent=n+'台';if(n){t+=n*(Number(z.dataset.price)||0);L.push(z.dataset.name+'×'+n);}});
document.getElementById('mtot').textContent=yen(t);var e=document.getElementById('msel');e.textContent=L.length?L.join('、'):'まだ選ばれていません';e.classList.toggle('none',!L.length);}
function setN(z,n){var s=z.querySelector('select'),max=s.options.length-1;n=Math.max(0,Math.min(max,n));s.value=n?s.options[n].value:'';draw();}
document.querySelectorAll('.sz').forEach(function(z){z.addEventListener('click',function(e){var s=z.querySelector('select'),n=parseInt(s.value,10)||0;
var b=e.target.closest('.szb');if(b){setN(z,n+Number(b.dataset.d));return;}if(e.target.tagName==='SELECT')return;setN(z,n+1);});
z.querySelector('select').addEventListener('change',draw);});
document.getElementById('mgo').addEventListener('click',function(){var a=document.getElementById('after-menu');if(a)window.scrollTo(0,a.getBoundingClientRect().top+window.pageYOffset-8);});
window.addEventListener('pageshow',draw);draw();})();</script>` : ''}
<script>(function(){document.querySelectorAll('[data-full]').forEach(function(box){var P=JSON.parse(box.dataset.full),q=box.dataset.dateq;
function cur(){var e=document.querySelector('[name="'+q+'"]:checked')||document.querySelector('select[name="'+q+'"]');return e?e.value:'';}
function draw(){var d=cur();box.querySelectorAll('input').forEach(function(x){var off=P.some(function(p){return p.date===d&&p.option===x.value;});
x.disabled=off;if(off)x.checked=false;x.parentNode.classList.toggle('isfull',off);x.parentNode.querySelector('.fullmk').textContent=off?'（満席）':'';});}
document.querySelectorAll('[name="'+q+'"]').forEach(function(e){e.addEventListener('change',draw);});window.addEventListener('pageshow',draw);draw();});})();</script>
${ex.some((f) => f.type === 'slot') ? slots.PUBLIC_JS : ''}
<script>(function(){var f=document.querySelector('form'),b=f&&f.querySelector('button[type=submit]');if(!b)return;var t=b.textContent;
f.addEventListener('submit',function(){setTimeout(function(){b.disabled=true;b.textContent='送信中…';},0);});
window.addEventListener('pageshow',function(){b.disabled=false;b.textContent=t;});})();</script>
</body></html>`;
}

function renderDonePage(form, opts = {}) {
  const extra = opts.pushed
    ? `<p style="margin-top:14px;font-weight:bold">受付内容と受付番号（${escapeHtml(String(opts.receiptNo || ''))}）をLINEにお送りしました。<br>LINEのトーク画面をご確認ください。</p>`
    : '';
  // 店舗が設定した完了時の案内文（例: 当日の連絡方法）。改行はそのまま表示
  const note = form && form.done_text
    ? `<p style="margin-top:18px;padding:12px 14px;background:#fff7ec;border:1px solid #f0d9b5;border-radius:10px;text-align:left;white-space:pre-wrap;line-height:1.7">${escapeHtml(String(form.done_text))}</p>`
    : '';
  return `<!DOCTYPE html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>送信完了</title>
<style>body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f0f4f8;color:#333;padding:40px 16px;text-align:center}
.card{background:#fff;border-radius:16px;padding:40px 18px;max-width:480px;margin:0 auto;box-shadow:0 2px 8px rgba(0,0,0,.08)}
h2{color:#0f7a6b;margin-bottom:10px}</style></head><body>
<div class="card"><h2><svg width="26" height="26" viewBox="0 0 24 24" style="vertical-align:-5px;margin-right:6px" aria-hidden="true"><circle cx="12" cy="12" r="11" fill="#12a15a"/><path d="M7 12.5l3.2 3.2L17 9" stroke="#fff" stroke-width="2.4" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>送信しました</h2><p>ご回答ありがとうございました。<br>このページは閉じていただいて構いません。</p>${extra}${note}</div>
</body></html>`;
}

/**
 * 回答を保存。uトークン（{form:ID}差し込みURL）があれば友だちを特定してタグ付与＋スコア加点。
 * @returns {{ok:true}|{error:string}}
 */
function submitAnswer(db, form0, body, uToken) {
  const form = { ...form0, fields: expandFields(form0.fields) };
  let slot = null;
  const answers = {};
  let birthdayMMDD = null; // 生年月日項目があれば MM-DD を控えて友だちに自動登録
  form.fields.forEach((f, i) => {
    if (f.closed) { answers[f.label] = ''; return; } // 受付終了の欄は、古い画面から送られても受け付けない
    if (f.type === 'birthday') {
      const y = parseInt(body[`q${i}y`], 10);
      const m = parseInt(body[`q${i}m`], 10);
      const d = parseInt(body[`q${i}d`], 10);
      const okDate = y >= 1900 && m >= 1 && m <= 12 && d >= 1 && d <= 31;
      if (f.required && !okDate) throw Object.assign(new Error(`「${f.label}」は必須です`), { statusCode: 400 });
      if (okDate) {
        answers[f.label] = `${y}年${m}月${d}日`;
        birthdayMMDD = String(m).padStart(2, '0') + '-' + String(d).padStart(2, '0');
      } else {
        answers[f.label] = '';
      }
      return;
    }
    if (f.type === 'qty') {
      const v = String(body[`q${i}`] || '').trim();
      answers[f.label] = f.options.includes(v) ? v : '';
      return;
    }
    if (f.type === 'date') {
      const v = String(body[`q${i}`] || '').trim();
      if (!v && !f.required) { answers[f.label] = ''; return; }
      const bdm = require('./businessdays');
      if ((f.off || []).some((ymd) => bdm.labelOf(ymd) === v)) {
        throw Object.assign(new Error(`${v}は、このフォームではご予約を承っておりません。別の日をお選びください。`), { statusCode: 400 });
      }
      const chk = bdm.checkDate(v, form.closed_dates);
      if (!chk.ok) throw Object.assign(new Error(chk.error), { statusCode: 400 });
      answers[f.label] = v;
      return;
    }
    if (f.type === 'slot') {
      const v = String(body[`q${i}`] || '').trim();
      if (!v && !f.required) { answers[f.label] = ''; return; }
      if (!v) throw Object.assign(new Error(`「${f.label}」は必須です`), { statusCode: 400 });
      slot = slots.resolve(db, form, f, v); // 満席かどうかは、二重の送信を見分けた後で確かめる
      answers[f.label] = v;
      return;
    }
    let raw = body[`q${i}`];
    // checkbox（複数選択）は同名キーが配列で届く。回答は「、」区切りで1つの文字列に
    if (Array.isArray(raw)) raw = raw.map((x) => String(x)).filter(Boolean).join('、');
    const v = (raw || '').toString().slice(0, 2000);
    if (f.required && !v.trim()) throw Object.assign(new Error(`「${f.label}」は必須です`), { statusCode: 400 });
    answers[f.label] = v;
  });
  // メニュー：何も選ばれていなければ、「ほかのご希望」の欄に書いてあるかを見る（どちらも空なら止める）
  const groups = {};
  for (const f of form.fields) if (f.menu) (groups[f.menu.group] = groups[f.menu.group] || []).push(f);
  for (const g of Object.values(groups)) {
    const m = g[0].menu;
    if (m.or && !g.some((f) => answers[f.label]) && !String(answers[m.or] || '').trim()) {
      throw Object.assign(new Error(`ケーキを選ぶか、「${m.or}」にご記入ください`), { statusCode: 400 });
    }
  }
  // 満席の日にち×時間帯は受け付けない（画面で選べなくしているが、古い画面から送られた場合も止める）
  form.fields.forEach((f, i) => {
    const fu = fullRule(form.fields, i);
    if (!fu) return;
    const d = answers[form.fields[fu.dateIdx].label];
    if (fu.pairs.some((p) => p.date === d && p.option === answers[f.label])) {
      throw Object.assign(new Error(`${d}の${answers[f.label]}は満席になりました。ほかの時間帯をお選びください`), { statusCode: 400 });
    }
  });
  const qtyFields = form.fields.filter((f) => f.type === 'qty');
  if (qtyFields.some((f) => f.required) && !qtyFields.some((f) => answers[f.label])) {
    throw Object.assign(new Error('ご希望の数を1つ以上お選びください'), { statusCode: 400 });
  }
  let lineUserId = null;
  if (uToken) {
    // 友だち自動特定トークンは有効期限を設ける（配布リンクの永久有効化を避ける）。約1年。
    const payload = verifyToken(config.secret, uToken, 365 * 24 * 3600);
    if (payload && payload.t === form.tenant_id && payload.u) lineUserId = payload.u;
  }
  // 同じ送信が二重に入らないようにする（2026-12-04 モンテローザ様：送信後の画面が開き直されて同じ予約が3件入った）。
  // 1) 画面ごとの合言葉（_k）と中身が同じ送信は、前の回答をそのまま返す（戻るボタン・二度押し）
  // 2) 合言葉のない古い画面からの送信は、同じ方・同じ中身・キャンセルでない回答が14日以内にあれば、それを返す
  // 3) 戻って開き直した画面（合言葉が変わる）からでも、同じ方が10分以内に同じ中身を送ったら、前の回答を返す
  // どれも、中身を変えて送り直した場合は新しい回答として受け付ける。
  const json = JSON.stringify(answers);
  const rawKey = String(body._k || '').replace(/[^0-9a-zA-Z]/g, '').slice(0, 48);
  const submitKey = rawKey ? `${rawKey}:${require('crypto').createHash('sha1').update(json).digest('hex').slice(0, 16)}` : null;
  let dup = null;
  if (submitKey) {
    dup = db.prepare('SELECT id FROM form_answers WHERE form_id = ? AND submit_key = ? ORDER BY created_at LIMIT 1').get(form.id, submitKey);
  }
  if (!dup && lineUserId) {
    const windowMs = submitKey ? 10 * 60000 : 14 * 86400000;
    dup = db.prepare(`SELECT id FROM form_answers WHERE form_id = ? AND tenant_id = ? AND line_user_id = ? AND answers_json = ?
      AND cancelled_at IS NULL AND created_at >= ? ORDER BY created_at LIMIT 1`).get(form.id, form.tenant_id, lineUserId, json, Date.now() - windowMs);
  }
  if (dup) return { ok: true, duplicate: true, line_user_id: lineUserId, answers, answer_id: dup.id, receipt_no: receiptNo(dup.id) };
  if (slot) slots.assertBookable(db, form, slot, lineUserId);
  const answerId = newId('fa');
  db.prepare(
    `INSERT INTO form_answers (id, form_id, tenant_id, line_user_id, answers_json, created_at, submit_key, slot_ymd, slot_time) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(answerId, form.id, form.tenant_id, lineUserId, json, Date.now(), submitKey, slot ? slot.ymd : null, slot ? slot.time : null);
  if (lineUserId) {
    friends.addScore(db, form.tenant_id, lineUserId, 5);
    if (birthdayMMDD) {
      // 誕生日配信（birthday_campaigns）の照合対象。回答者を特定できた場合のみ自動登録
      db.prepare('UPDATE friends SET birthday = ? WHERE tenant_id = ? AND line_user_id = ?')
        .run(birthdayMMDD, form.tenant_id, lineUserId);
    }
    if (form.tag) {
      const friend = db.prepare('SELECT id, tags FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(form.tenant_id, lineUserId);
      if (friend) {
        const tags = new Set((friend.tags || '').split(',').map((s) => s.trim()).filter(Boolean));
        tags.add(form.tag);
        friends.setTags(db, form.tenant_id, friend.id, [...tags]);
        // 目印に合う自動メッセージ（例：回答済→「アンケートへのご回答ありがとうございました」）へ登録。
        // 同じシナリオに登録中なら重ねない（steps._enrollOne）
        try { require('./steps').enrollByTag(db, { tenantId: form.tenant_id, lineUserId, tag: form.tag }); } catch { /* 自動メッセージは補助 */ }
      }
    }
  }
  return { ok: true, line_user_id: lineUserId, answers, answer_id: answerId, receipt_no: receiptNo(answerId) };
}

/** 受付番号（回答IDの末尾6文字・英大文字）。LINEの確認文と送信完了画面に表示し、当日の照合に使う。 */
function receiptNo(answerId) {
  return String(answerId || '').replace(/^fa_/, '').slice(-6).toUpperCase();
}

/**
 * 回答者のLINEへ送る受付確認文。フォームの confirm_text（{no}/{answers}/{title} 差し込み）があればそれを使う。
 */
function buildConfirmText(form, result) {
  const answers = result.answers || {};
  const lines = Object.keys(answers).filter((k) => String(answers[k] || '').trim()).map((k) => `・${k}: ${answers[k]}`).join('\n');
  const title = form.title || form.name || 'ご回答';
  const tpl = (form.confirm_text || '').trim() ||
    '「{title}」を受け付けました。\n受付番号: {no}\n\n{answers}\n\n内容を確認のうえ、お店からご連絡します。\n受け取りの際は、この画面をお見せください。';
  return tpl.replace(/\{title\}/g, title).replace(/\{no\}/g, result.receipt_no || '').replace(/\{answers\}/g, lines);
}

module.exports = { normalizeMetaEvent,
  buildConfirmText, receiptNo,
  listForms, getForm, createForm, updateForm, deleteForm, listAnswers,
  renderPublicPage, renderDonePage, submitAnswer, renderErrorPage,
  normalizeFields, expandFields, menuItemLabel,
};
