'use strict';

/**
 * 予約一覧（スタッフ用）を使う端末の登録。
 *
 * なぜ要るか（2026-12-04 モンテローザ様）:
 *   お支払いがまだの方に「お支払いを確認しました」が届いた。押した時刻は分かったが、
 *   「誰が・どの端末から」押したかが残っておらず、不正な操作でないことも確かめられなかった。
 *
 * しくみ:
 *   - 予約一覧を初めて開いた端末は、使う方のお名前を1回だけ入れる。端末には署名つきの印（Cookie）を残す。
 *   - 操作の履歴に、お名前と端末を残す。
 *   - 新しい端末が登録されたら、お店の通知先LINE（無ければメール）と運営へ知らせる。
 *     心当たりがなければ、知らせの中のリンクからその端末を止められる（止められるのは知らせを受け取った方だけ）。
 */
const crypto = require('crypto');
const config = require('./config');
const { newId, signToken, verifyToken } = require('./sign');

const COOKIE = 'keiro_sd';
const COOKIE_DAYS = 400;
const MAX_DEVICES = 40;      // 1店舗あたり（止めていない端末）。いたずらの登録で増え続けないように
const STOP_LINK_DAYS = 60;

function clean(s) {
  return String(s == null ? '' : s).replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim();
}

function ipOf(req) { return String((req && req.ip) || '').replace(/^::ffff:/, '').slice(0, 64) || null; }
function uaOf(req) { return String((req && req.headers && req.headers['user-agent']) || '').slice(0, 200) || null; }

/** リクエストの印から、この店の端末を返す（無い・改ざん・別の店なら null）。止めた端末もそのまま返す。 */
function fromReq(db, tenantId, req) {
  const raw = req && req.cookies && req.cookies[COOKIE];
  const p = raw ? verifyToken(config.secret, raw, COOKIE_DAYS * 86400) : null;
  if (!p || p.t !== tenantId || !p.d) return null;
  return db.prepare('SELECT * FROM staff_devices WHERE id = ? AND tenant_id = ?').get(String(p.d), tenantId) || null;
}

function setCookie(res, tenantId, deviceId) {
  res.cookie(COOKIE, signToken(config.secret, { d: deviceId, t: tenantId, iat: Date.now() }), {
    httpOnly: true, sameSite: 'lax', secure: config.isProd, maxAge: COOKIE_DAYS * 86400 * 1000, path: '/staff',
  });
}

/** 端末を登録する。お名前は1〜20文字。 */
function register(db, tenantId, name, req, now = Date.now()) {
  const n = clean(name).slice(0, 20);
  if (!n) return { error: 'お名前を入れてください' };
  const active = db.prepare('SELECT COUNT(*) c FROM staff_devices WHERE tenant_id = ? AND revoked_at IS NULL').get(tenantId).c;
  if (active >= MAX_DEVICES) return { error: '登録できる端末の数を超えています。お店の責任者の方へお知らせください。' };
  const id = newId('sdv');
  db.prepare('INSERT INTO staff_devices (id, tenant_id, name, ua, ip, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(id, tenantId, n, uaOf(req), ipOf(req), now, now);
  return { ok: true, device: db.prepare('SELECT * FROM staff_devices WHERE id = ?').get(id) };
}

function rename(db, device, name) {
  const n = clean(name).slice(0, 20);
  if (!n) return { error: 'お名前を入れてください' };
  db.prepare('UPDATE staff_devices SET name = ? WHERE id = ?').run(n, device.id);
  return { ok: true, device: { ...device, name: n } };
}

/** 最後に使った時刻（10分に1回だけ書く）。 */
function touch(db, device, now = Date.now()) {
  if (!device.last_seen_at || now - device.last_seen_at > 10 * 60000) {
    db.prepare('UPDATE staff_devices SET last_seen_at = ? WHERE id = ?').run(now, device.id);
  }
}

function list(db, tenantId) {
  return db.prepare('SELECT * FROM staff_devices WHERE tenant_id = ? ORDER BY created_at').all(tenantId);
}

/** 端末を止めるリンク（知らせを受け取った方だけが持つ）。 */
function stopToken(device) { return signToken(config.secret, { a: 'sdstop', d: device.id, t: device.tenant_id, iat: Date.now() }); }
function readStopToken(db, token) {
  const p = verifyToken(config.secret, String(token || ''), STOP_LINK_DAYS * 86400);
  if (!p || p.a !== 'sdstop' || !p.d || !p.t) return null;
  return db.prepare('SELECT * FROM staff_devices WHERE id = ? AND tenant_id = ?').get(String(p.d), String(p.t)) || null;
}
function revoke(db, device, now = Date.now()) {
  return db.prepare('UPDATE staff_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(now, device.id).changes > 0;
}

function esc(s) {
  return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const PAGE_CSS = `*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f4f2ef;color:#3a342e;padding:28px 14px;max-width:520px;margin:0 auto}
.card{background:#fff;border-radius:14px;padding:24px 18px}
.shop{font-size:12px;color:#8a8079;margin-bottom:6px}h1{font-size:19px;color:#6c6056;line-height:1.5;margin-bottom:10px}
p{font-size:14px;line-height:1.8;margin-bottom:12px}.sub{font-size:12.5px;color:#8a8079}
label{display:block;font-size:13px;font-weight:bold;color:#6c6056;margin:14px 0 6px}
input[type=text]{width:100%;border:1px solid #ddd6cf;border-radius:10px;padding:13px 12px;font-size:17px;background:#fff}
button{display:block;width:100%;margin-top:16px;border:0;background:#b08554;color:#fff;font-size:16px;font-weight:bold;border-radius:10px;padding:13px}
button.stop{background:#b3402c}.err{background:#fdf0eb;color:#b3402c;border-radius:8px;padding:9px 12px;font-size:13px;margin-bottom:10px}
a.back{display:block;text-align:center;margin-top:14px;font-size:13px;color:#6c6056}`;

function page(title, body) {
  return `<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title><style>${PAGE_CSS}</style></head><body><div class="card">${body}</div></body></html>`;
}

/** お名前を入れる画面（初めての端末・名前を変えるとき）。 */
function renderNamePage({ tenantName, action, back, current, error }) {
  return page('お名前の登録', `<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>${current ? 'お名前を変える' : 'この端末を使う方の<br>お名前を入れてください'}</h1>
${error ? `<div class="err">${esc(error)}</div>` : ''}
<p>${current ? '' : '最初の1回だけです。'}代済・キャンセルなどの操作に、このお名前が残ります。</p>
<form method="POST" action="${esc(action)}">
<input type="hidden" name="back" value="${esc(back || '')}">
<label for="n">お名前（20文字まで）</label>
<input id="n" type="text" name="name" maxlength="20" required autocomplete="off" value="${esc(current || '')}" placeholder="例：岡田　／　レジのiPad">
<button type="submit">${current ? '変更する' : '登録して予約一覧を開く'}</button>
</form>
${current && back ? `<a class="back" href="${esc(back)}">変えずに一覧に戻る</a>` : ''}
${current ? '' : '<p class="sub" style="margin-top:14px">登録すると、お店の責任者の方へ「新しい端末が登録されました」とお知らせが届きます。</p>'}`);
}

function renderStoppedPage({ tenantName }) {
  return page('この端末は使えません', `<div class="shop">${esc(tenantName || '')}　スタッフ用</div>
<h1>この端末では、予約一覧を開けません</h1>
<p>お店の責任者の方が、この端末を止めています。<br>お心当たりがある場合は、責任者の方へお知らせください。</p>`);
}

/** 端末を止める確かめ画面（知らせのリンクから）。 */
function renderStopPage({ tenantName, device, label, action, done }) {
  if (done) {
    return page('端末を止めました', `<div class="shop">${esc(tenantName || '')}</div><h1>この端末を止めました</h1>
<p>「${esc(device.name)}」（${esc(label)}）からは、予約一覧を開けなくなりました。</p>
<p class="sub">まちがえて止めた場合は、しっとるへお知らせください。</p>`);
  }
  return page('端末を止める', `<div class="shop">${esc(tenantName || '')}</div><h1>この端末を止めますか？</h1>
<p>お名前：${esc(device.name)}<br>端末：${esc(label)}</p>
<p>止めると、この端末からは予約一覧を開けなくなります。ほかの端末とご予約はそのままです。</p>
<form method="POST" action="${esc(action)}"><button class="stop" type="submit">この端末を止める</button></form>`);
}

module.exports = {
  COOKIE, MAX_DEVICES, fromReq, setCookie, register, rename, touch, list, stopToken, readStopToken, revoke,
  renderNamePage, renderStoppedPage, renderStopPage, clean,
};
