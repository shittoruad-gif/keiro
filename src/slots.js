'use strict';

/**
 * 予約の時間枠（フォームの項目の種類 slot）。
 *
 * なぜ要るか（2026-12-30 しん整骨院様：ほかの配信ツールの予約フォームからの切り替え）:
 *   日にち（date）と時間（radio）を別々に選ぶ形では、曜日で違う診療時間を出し分けられず、
 *   予約が入った時間を自動で満席に出来なかった。
 *
 * しくみ:
 *   - 曜日ごとの開始時刻（hours）・同じ時間に受けられる人数（capacity）を項目に持つ。
 *   - 出す日は businessdays と同じ（明日から・お店のお休みを除く）。
 *   - 満席＝お店が止めた枠（form_slot_blocks）、または、キャンセルでない予約が capacity に達した枠。
 *   - LINEのお相手が分かる方だけ受け付ける（枠だけ埋める、いたずらの送信を防ぐ）。
 */
const bd = require('./businessdays');

const WEEK = '日月火水木金土';
const MAX_PER_PERSON = 3; // 1人が同時に持てる、これからの予約の数
const CLOSE_ALL = '*';    // その日を全部止める

const pad = (t) => t.padStart(5, '0');
const cleanTime = (t) => { const m = /^(\d{1,2}):([0-5]\d)$/.exec(String(t || '').trim()); return m && Number(m[1]) < 24 ? `${Number(m[1])}:${m[2]}` : null; };
const int = (v, def, min, max) => { const n = parseInt(v, 10); return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : def; };

/** "月火木金 9:00 10:00 / 土 9:00" → {1:[…],…}（管理画面の入力用） */
function parseHours(text) {
  const out = {};
  for (const part of String(text || '').split(/[\/／\n]/)) {
    const words = part.trim().split(/[\s,、，　]+/).filter(Boolean);
    const days = [...(words.shift() || '')];
    if (!days.length || !days.every((d) => WEEK.includes(d))) continue;
    for (const d of days) out[WEEK.indexOf(d)] = words;
  }
  return out;
}

function normalizeSlot(f) {
  const src = f.hours && typeof f.hours === 'object' ? f.hours : parseHours(Array.isArray(f.options) ? f.options.join(' ') : f.options);
  const hours = {};
  for (let d = 0; d < 7; d++) {
    const ts = [...new Set((Array.isArray(src[d]) ? src[d] : []).map(cleanTime).filter(Boolean))].sort((a, b) => pad(a).localeCompare(pad(b))).slice(0, 48);
    if (ts.length) hours[d] = ts;
  }
  return { hours, capacity: int(f.capacity, 1, 1, 50), lead: int(f.lead, 1, 1, 30), range: int(f.range, 60, 1, 60),
    confirmed_text: String(f.confirmed_text || '').slice(0, 1000) };
}

const slotField = (fields) => (fields || []).find((f) => f && f.type === 'slot' && !f.closed) || null;
const valueOf = (ymd, time) => `${bd.labelOf(ymd)} ${time}`;
const weekday = (ymd) => new Date(`${ymd}T00:00:00Z`).getUTCDay();

/** 出せる枠の一覧。[{ymd,label,times:[{time,count,blocked,full}]}]。exceptId の予約は数えない（内容の変更用）。 */
function openDays(db, form, field, { now = Date.now(), exceptId = '' } = {}) {
  const used = {}; const blocked = new Set();
  for (const r of db.prepare(`SELECT slot_ymd y, slot_time t, COUNT(*) n FROM form_answers
    WHERE form_id = ? AND slot_ymd >= ? AND cancelled_at IS NULL AND id <> ? GROUP BY slot_ymd, slot_time`).all(form.id, bd.ymdOf(now), exceptId)) used[`${r.y} ${r.t}`] = r.n;
  for (const r of db.prepare('SELECT ymd, time FROM form_slot_blocks WHERE form_id = ? AND ymd >= ?').all(form.id, bd.ymdOf(now))) blocked.add(`${r.ymd} ${r.time}`);
  return bd.availableDates(form.closed_dates, now, { lead: field.lead, range: field.range })
    .filter((d) => (field.hours[weekday(d.ymd)] || []).length)
    .map((d) => ({ ...d, times: field.hours[weekday(d.ymd)].map((time) => {
      const count = used[`${d.ymd} ${time}`] || 0;
      const b = blocked.has(`${d.ymd} ${time}`) || blocked.has(`${d.ymd} ${CLOSE_ALL}`);
      return { time, count, blocked: b, full: b || count >= field.capacity };
    }) }));
}

const bad = (m) => Object.assign(new Error(m), { statusCode: 400 });

/** 送られてきた値が、出している枠かを確かめる（満席かどうかは見ない）。 */
function findSlot(days, value) {
  for (const d of days) for (const t of d.times) if (`${d.label} ${t.time}` === value) return { ymd: d.ymd, time: t.time, full: t.full };
  return null;
}
function resolve(db, form, field, value, opt) {
  const s = findSlot(openDays(db, form, field, opt), String(value || '').trim());
  if (!s) throw bad('選べない日時です。一覧から、もう一度お選びください');
  return s;
}
/** 満席と、1人あたりの数を確かめる。登録の直前に、同じ処理の中で呼ぶ（間に他の予約は入らない）。 */
function assertBookable(db, form, slot, lineUserId, now = Date.now()) {
  if (!lineUserId) throw bad('ご予約は、LINEのトークに届いたご予約のリンクから開いてお送りください');
  if (slot.full) throw bad(`${valueOf(slot.ymd, slot.time)}は満席になりました。ほかの日時をお選びください`);
  const n = db.prepare('SELECT COUNT(*) n FROM form_answers WHERE form_id = ? AND line_user_id = ? AND slot_ymd >= ? AND cancelled_at IS NULL').get(form.id, lineUserId, bd.ymdOf(now)).n;
  if (n >= MAX_PER_PERSON) throw bad(`一度にお取りいただけるご予約は${MAX_PER_PERSON}件までです。追加のご希望は、LINEのトークでお知らせください`);
}

/** お店が枠を止める・開ける。time が '*' なら、その日の全部。 */
function setBlock(db, form, { ymd, time, close, now = Date.now() }) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(ymd || ''))) return false;
  const t = time === CLOSE_ALL ? CLOSE_ALL : cleanTime(time);
  if (!t) return false;
  if (close) return db.prepare('INSERT OR IGNORE INTO form_slot_blocks (form_id, tenant_id, ymd, time, created_at) VALUES (?, ?, ?, ?, ?)').run(form.id, form.tenant_id, ymd, t, now).changes > 0;
  return db.prepare('DELETE FROM form_slot_blocks WHERE form_id = ? AND tenant_id = ? AND ymd = ? AND time = ?').run(form.id, form.tenant_id, ymd, t).changes > 0;
}

/* ---- お客様の画面 ---- */
function renderPublicField(field, i, days, esc) {
  const data = JSON.stringify((days || []).map((d) => [d.label, d.times.map((t) => [t.time, t.full ? 1 : 0])])).replace(/</g, '\\u003c');
  return `<label class="q" for="sd${i}">${esc(field.label)}${field.required ? ' <span class="req">必須</span>' : ''}</label>
<div class="slotf" data-req="${field.required ? 1 : ''}"><script type="application/json">${data}</script>
<select id="sd${i}"><option value="">日にちを選択してください</option></select><div class="slott" role="group" aria-label="時間"></div>
<input type="hidden" name="q${i}"><div class="slote" role="alert"></div></div>`;
}
const PUBLIC_CSS = `.slott{display:grid;grid-template-columns:repeat(auto-fill,minmax(92px,1fr));gap:8px;margin-top:10px}
.slott button{margin:0;padding:11px 4px;font-size:15px;background:#fff;color:#0f7a6b;border:1.5px solid #0f7a6b}.slott button.on{background:#0f7a6b;color:#fff}
.slott button:disabled{background:#f1f3f5;color:#767d84;border-color:#dfe4e8;font-weight:400;cursor:default}.slote{color:#b3402c;font-size:13px;margin-top:6px}`;
const PUBLIC_JS = `<script>(function(){document.querySelectorAll('.slotf').forEach(function(box){var D=JSON.parse(box.querySelector('script').textContent),
s=box.querySelector('select'),g=box.querySelector('.slott'),h=box.querySelector('input'),e=box.querySelector('.slote');
D.forEach(function(d,i){var o=document.createElement('option'),full=d[1].every(function(t){return t[1];});o.value=i;o.textContent=d[0]+(full?'　満席':'');o.disabled=full;s.appendChild(o);});
if(!D.length)e.textContent='ただいま選べる日時がありません。LINEのトークでお知らせください。';
function draw(){h.value='';g.textContent='';if(s.value==='')return;var d=D[s.value];d[1].forEach(function(t){var b=document.createElement('button');b.type='button';
b.textContent=t[0]+(t[1]?' 満席':'');b.disabled=!!t[1];b.setAttribute('aria-pressed','false');b.addEventListener('click',function(){g.querySelectorAll('button').forEach(function(x){x.classList.remove('on');x.setAttribute('aria-pressed','false');});
b.classList.add('on');b.setAttribute('aria-pressed','true');h.value=d[0]+' '+t[0];e.textContent='';});g.appendChild(b);});}
s.addEventListener('change',draw);window.addEventListener('pageshow',draw);
box.closest('form').addEventListener('submit',function(ev){if(box.dataset.req&&!h.value){ev.preventDefault();ev.stopImmediatePropagation();e.textContent='日にちと時間をお選びください';s.focus();}});});})();</script>`;

/* ---- お客様へのLINEの文 ---- */
function lines(row) { return Object.entries(row.answers || {}).filter(([, v]) => String(v || '').trim()).map(([k, v]) => `${k}：${v}`).join('\n'); }
function confirmedText(field, row) {
  const slot = valueOf(row.slotYmd, row.slotTime);
  const tpl = (field && field.confirmed_text) || 'ご予約を確定しました。\n\n{slot}\n\n変更やキャンセルは、このトークでお知らせください。\nお待ちしております。';
  return tpl.replace(/\{slot\}/g, () => slot).replace(/\{answers\}/g, () => lines(row)).replace(/\{no\}/g, () => row.no);
}
const changedText = (row) => `ご予約の内容を変更しました。\n\n${lines(row)}\n\n内容に誤りがございましたら、このトークでお知らせください。`;
const cancelledText = (row) => `ご予約のキャンセルを承りました。\n\n${valueOf(row.slotYmd, row.slotTime)}\n\nまたのご予約をお待ちしております。`;

/* ---- お店の画面 ---- */
function renderStaffPage({ tenantName, form, field, days, rows, base, notice, day, today, ops, me, deviceUrl, esc, fmtTime, showAll }) {
  const up = rows.filter((r) => !r.slotYmd || r.slotYmd >= today || showAll);
  const live = up.filter((r) => !r.cancelledAt); const off = up.filter((r) => r.cancelledAt);
  const wait = live.filter((r) => !r.confirmedAt).length;
  const card = (r) => {
    const a = `${base}/answers/${encodeURIComponent(r.id)}`;
    const body = Object.entries(r.answers).filter(([, v]) => String(v || '').trim()).map(([k, v]) => `<div>${esc(k)}：${esc(v)}</div>`).join('');
    const act = r.cancelledAt
      ? `<form method="POST" action="${a}/uncancel" onsubmit="return confirm('キャンセルを取り消して、ご予約に戻します。よろしいですか？')"><button class="sub">ご予約に戻す</button></form>`
      : `${r.confirmedAt ? '' : `<form method="POST" action="${a}/confirm" onsubmit="return confirm('ご予約を確定します。${r.lineUserId ? 'お客様にLINEでお知らせします。' : ''}よろしいですか？')"><button>確定してお知らせする</button></form>`}
<div class="two"><a class="sub" href="${a}/edit">内容を変更</a><a class="sub" href="${a}/cancel">キャンセルにする</a></div>`;
    return `<div class="card${r.cancelledAt ? ' off' : ''}"><div class="top"><b>${esc(r.slotYmd ? valueOf(r.slotYmd, r.slotTime) : '日時なし')}</b><span class="st ${r.cancelledAt ? 'c' : r.confirmedAt ? 'k' : 'w'}">${r.cancelledAt ? 'キャンセル' : r.confirmedAt ? '確定済み' : '確定待ち'}</span></div>
<div class="who">${esc(r.name || 'お名前なし')} 様　<span>受付番号 ${esc(r.no)}</span></div><div class="body">${body}</div>${act}</div>`;
  };
  const d = days.find((x) => x.ymd === day) || days[0];
  const post = (time, close, label, cls) => `<form method="POST" action="${base}/slots"><input type="hidden" name="ymd" value="${d.ymd}"><input type="hidden" name="time" value="${time}"><input type="hidden" name="close" value="${close ? 1 : ''}"><button class="${cls}">${label}</button></form>`;
  const allOff = d && d.times.every((t) => t.blocked) && d.allBlocked;
  const grid = !d ? '<p class="note">選べる日がありません。診療時間かお休みの設定をご確認ください。</p>'
    : `<form method="GET" action="${base}"><label for="d">日にち</label><select id="d" name="d" onchange="this.form.submit()">${days.map((x) => `<option value="${x.ymd}"${x === d ? ' selected' : ''}>${esc(x.label)}${x.times.every((t) => t.full) ? '　満席' : ''}</option>`).join('')}</select></form>
<div class="grid">${d.times.map((t) => `<div class="cell"><span><b>${t.time}</b>　予約 ${t.count}／${field.capacity}</span>${allOff ? '<span class="stop">止めています</span>' : t.blocked ? post(t.time, false, '受付を再開', 'sub') : t.full ? '<span class="stop">満席</span>' : post(t.time, true, '満席にする', 'sub')}</div>`).join('')}</div>
${allOff ? post(CLOSE_ALL, false, 'この日の受付を再開する', 'sub') : post(CLOSE_ALL, true, 'この日を全部止める', 'sub')}
<p class="note">お電話などで埋まった時間は「満席にする」を押してください。お客様の画面でも、すぐに満席と出ます。</p>`;
  const label = { confirm: '確定した', cancel: 'キャンセルにした', uncancel: 'キャンセルを取り消した', edit: '内容を変更した', slot_close: '満席にした', slot_open: '受付を再開した' };
  const byId = {}; for (const r of rows) byId[r.id] = r;
  const hist = (ops || []).map((o) => { const r = byId[o.answerId];
    const what = r ? `${r.no} ${r.name || ''} 様` : /^\d{4}-/.test(o.answerId) ? o.answerId.replace(CLOSE_ALL, '全部') : '';
    return `<div class="op">${esc(fmtTime(o.at))}　${esc(label[o.action] || o.label || o.action)}　${esc(what)}${o.who ? `　${esc(o.who)}` : ''}</div>`; }).join('');
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>ご予約の一覧</title><style>*{box-sizing:border-box;margin:0;padding:0}body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f3f5f6;color:#2b3238;padding:14px;max-width:640px;margin:0 auto;line-height:1.6}
.shop,.me{font-size:13px;color:#5d676f}h1{font-size:19px;margin:2px 0 8px}h2{font-size:16px;margin:24px 0 8px}.notice{background:#e6f4ee;color:#0b5d47;border-radius:8px;padding:10px 12px;font-size:14px;margin:8px 0}
.card,.box{background:#fff;border-radius:10px;padding:12px 14px;margin-bottom:10px}.card.off{background:#e9ecee;color:#5d676f}.top{display:flex;justify-content:space-between;gap:8px;font-size:16px}
.st{font-size:12px;border-radius:6px;padding:3px 8px;white-space:nowrap;align-self:center}.st.w{background:#fdeedd;color:#8a4b00}.st.k{background:#e0f2ea;color:#0b5d47}.st.c{background:#d5dade;color:#444c53}
.who{font-size:15px;margin-top:4px}.who span{font-size:12px;color:#5d676f}.body{font-size:14px;color:#49535b;margin-top:6px;overflow-wrap:anywhere}
button,a.sub{display:block;width:100%;min-height:44px;margin-top:10px;border:0;border-radius:8px;background:#0f7a6b;color:#fff;font:700 15px/1.4 inherit;font-family:inherit;padding:10px;text-align:center;text-decoration:none;cursor:pointer}
button.sub,a.sub{background:#fff;color:#33505f;border:1px solid #b9c5cc;font-weight:400;font-size:14px}.two{display:flex;gap:8px}
select{width:100%;font-size:16px;padding:10px;border:1px solid #b9c5cc;border-radius:8px;background:#fff;margin-top:4px}label{font-size:13px;color:#5d676f}
.cell{display:flex;justify-content:space-between;align-items:center;border-bottom:1px solid #e4e8eb;padding:4px 0;min-height:52px;font-size:15px}.cell button{width:auto;margin:0;padding:8px 14px}.stop{color:#8a4b00;font-size:14px}
.note{font-size:13px;color:#5d676f;margin-top:10px}.op{font-size:13px;border-bottom:1px solid #e4e8eb;padding:6px 0}summary{cursor:pointer;font-size:14px;padding:6px 0}a{color:#0f5f8a}</style></head><body>
<div class="shop">${esc(tenantName || '')}　スタッフ用</div><h1>${esc(form.title || form.name)}</h1>
${me ? `<div class="me">この端末：${esc(me.name)} さん　<a href="${esc(deviceUrl || '')}">名前を変える</a></div>` : ''}${notice ? `<div class="notice">${esc(notice)}</div>` : ''}
<h2>これからのご予約（${live.length}件・確定待ち ${wait}件）</h2>${live.map(card).join('') || '<div class="box">まだご予約はありません</div>'}
<p class="note"><a href="${base}${showAll ? '' : '?all=1'}">${showAll ? 'これからのご予約だけを見る' : '過ぎたご予約も見る'}</a></p>
<h2>空き枠</h2><div class="box">${grid}</div>
${off.length ? `<details><summary>キャンセル（${off.length}件）</summary>${off.map(card).join('')}</details>` : ''}
<details><summary>操作の履歴</summary><div class="box">${hist || 'まだ操作はありません'}</div></details></body></html>`;
}

/** 「この日を全部止める」が入っている日に印を付ける（お店の画面用） */
function markAllBlocked(db, formId, days) {
  const s = new Set(db.prepare('SELECT ymd FROM form_slot_blocks WHERE form_id = ? AND time = ?').all(formId, CLOSE_ALL).map((r) => r.ymd));
  for (const d of days) d.allBlocked = s.has(d.ymd);
  return days;
}

module.exports = { normalizeSlot, parseHours, slotField, valueOf, openDays, findSlot, resolve, assertBookable, setBlock, markAllBlocked,
  renderPublicField, PUBLIC_CSS, PUBLIC_JS, confirmedText, changedText, cancelledText, renderStaffPage, CLOSE_ALL, MAX_PER_PERSON };
