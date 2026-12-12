// 回数券・コースの試験。src/tickets.js と /p/:token/tickets の画面
// 使い方: node scripts/test-tickets.js
// ・メモリ上のDBだけを使う。LINEへの送信は止める（外向きの fetch は呼ばれたら数えて落とす）。
'use strict';

process.env.BASE_URL = 'https://keiro.example.test';
process.env.LOG_LEVEL = 'error';

const assert = require('assert');
const { openDb } = require('../src/db');
const tenantmod = require('../src/tenant');
const tickets = require('../src/tickets');
const templating = require('../src/templating');
const { newId } = require('../src/sign');

const realFetch = global.fetch;
let outbound = 0;
global.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, opts);
  outbound++;
  throw new Error('試験中に外部へ通信しようとしました');
};

const db = openDb(':memory:');
const t = tenantmod.createTenant(db, { email: 'tk@example.test', password: 'pass12345678', name: '試験整体院' });
const t2 = tenantmod.createTenant(db, { email: 'tk2@example.test', password: 'pass12345678', name: '別の院' });
function addFriend(tid, name) {
  const id = newId('frd');
  db.prepare("INSERT INTO friends (id, tenant_id, line_user_id, display_name, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)")
    .run(id, tid, 'U' + id, name, Date.now());
  return db.prepare('SELECT * FROM friends WHERE id=?').get(id);
}
const fA = addFriend(t.id, '山田');
const fB = addFriend(t.id, '佐藤');
const fX = addFriend(t2.id, '他院の人');

let n = 0; const ok = (name) => { n++; console.log('  ok', name); };

// ---- 券の種類 ----
assert.ok(tickets.createPlan(db, t.id, { kind: 'ticket', name: '5回券' }).error); ok('回数券は回数が必須');
assert.ok(tickets.createPlan(db, t.id, { kind: 'course', name: '月2', total_count: 3 }).error); ok('コースは月の上限が必須');
const p5 = tickets.createPlan(db, t.id, { kind: 'ticket', name: '整体 5回券', total_count: 5, valid_days: 90, price: 25000, unit_price: 6000 });
const pc = tickets.createPlan(db, t.id, { kind: 'course', name: '月2回コース', per_month: 2 });
assert.deepStrictEqual(tickets.priceInfo(p5), { price: 25000, per: 5000, off: 17 }); ok('1回あたり5,000円・17%お得');

// ---- 発行 ----
const D0 = Date.UTC(2026, 11, 10, 3, 0); // 2026-12-10 12:00 JST
assert.ok(tickets.issue(db, t.id, { planId: p5.id, friendId: fX.id }).error); ok('別の院の友だちには発行できない');
assert.ok(tickets.issue(db, t2.id, { planId: p5.id, friendId: fX.id }).error); ok('別の院の券の種類は使えない');
const h = tickets.issue(db, t.id, { planId: p5.id, friendId: fA.id, now: D0 }).holding;
const exp = new Date(h.expires_at + 9 * 3600e3);
assert.strictEqual(`${exp.getUTCMonth() + 1}/${exp.getUTCDate()} ${exp.getUTCHours()}:${exp.getUTCMinutes()}`, '3/10 23:59'); ok('期限は90日後の日の終わり（日本時間）');

// ---- 使う ----
let r = tickets.useOnce(db, t.id, h.id, { friendId: fA.id, expect: 0, now: D0 + 1000 });
assert.ok(r.ok); assert.strictEqual(r.state.remaining, 4); ok('1回使うと残り4');
r = tickets.useOnce(db, t.id, h.id, { friendId: fA.id, expect: 0, now: D0 + 2000 });
assert.ok(r.stale); assert.strictEqual(tickets.holdingState(db, h, D0).remaining, 4); ok('同じ画面からの二重押しは止まる');
assert.ok(tickets.useOnce(db, t.id, h.id, { friendId: fB.id, expect: 1, now: D0 }).error); ok('ほかのお客様の画面からは使えない');
assert.ok(tickets.useOnce(db, t2.id, h.id, { now: D0 }).error); ok('別の院からは使えない');

// ---- 取り消し ----
assert.ok(tickets.undoLast(db, t.id, h.id, { friendId: fA.id, now: D0 + 1000 + tickets.UNDO_MS }).error); ok('5分を過ぎると画面からは取り消せない');
assert.ok(tickets.undoLast(db, t.id, h.id, { friendId: fA.id, now: D0 + 60e3 }).ok);
assert.strictEqual(tickets.holdingState(db, h, D0).remaining, 5); ok('5分以内なら取り消せて残り5に戻る');
assert.ok(tickets.cancelHolding(db, t.id, h.id).ok === true); ok('使っていない券は発行を取り消せる');
assert.ok(tickets.useOnce(db, t.id, h.id, { now: D0 }).error); ok('発行を取り消した券は使えない');

// ---- 使い切り・期限切れ ----
const h2 = tickets.issue(db, t.id, { planId: p5.id, friendId: fA.id, now: D0 }).holding;
for (let i = 0; i < 5; i++) assert.ok(tickets.useOnce(db, t.id, h2.id, { by: 'dashboard', now: D0 + i }).ok);
r = tickets.useOnce(db, t.id, h2.id, { now: D0 + 10 });
assert.ok(/使い切り/.test(r.error)); ok('5回使うと使い切り');
assert.ok(tickets.cancelHolding(db, t.id, h2.id).error); ok('使った券は発行を取り消せない');
const h3 = tickets.issue(db, t.id, { planId: p5.id, friendId: fA.id, now: D0 }).holding;
assert.ok(/期限切れ/.test(tickets.useOnce(db, t.id, h3.id, { now: h3.expires_at + 1 }).error)); ok('期限を過ぎると使えない');

// ---- コース（月の区切り） ----
const hc = tickets.issue(db, t.id, { planId: pc.id, friendId: fB.id, now: D0 }).holding;
assert.strictEqual(hc.expires_at, null);
assert.ok(tickets.useOnce(db, t.id, hc.id, { now: D0 }).ok);
assert.ok(tickets.useOnce(db, t.id, hc.id, { now: D0 + 1 }).ok);
assert.ok(/今月/.test(tickets.useOnce(db, t.id, hc.id, { now: D0 + 2 }).error)); ok('コースは月2回で止まる');
const JAN1 = Date.UTC(2026, 11, 31, 15, 0); // 2027-01-01 0:00 JST
assert.ok(tickets.useOnce(db, t.id, hc.id, { now: JAN1 - 1 }).error); ok('12/31 23:59 はまだ12月');
const s1 = tickets.holdingState(db, hc, JAN1);
assert.strictEqual(s1.remaining, 2); assert.strictEqual(s1.used, 2); ok('1月1日0時（日本時間）に月2回へ戻る');

// ---- 種類の削除は発行済みなら停止 ----
const del = tickets.deletePlan(db, t.id, p5.id);
assert.ok(del.deactivated); assert.strictEqual(tickets.getPlan(db, t.id, p5.id).active, 0); ok('発行済みの種類は削除せず停止');
assert.ok(tickets.issue(db, t.id, { planId: p5.id, friendId: fA.id }).error); ok('停止した種類は発行できない');
assert.ok(tickets.useOnce(db, t.id, hc.id, { now: JAN1 }).ok); ok('種類を止めても発行済みの券は使える');

// ---- 「回数券」と送られたときの返事 ----
assert.ok(tickets.isTicketKeyword(' 回数券 ') && !tickets.isTicketKeyword('回数券ください')); ok('「回数券」は完全一致で反応');
assert.ok(/まだありません/.test(tickets.summaryText([]))); ok('券が無い人には「まだありません」');
const sum = tickets.summaryText(tickets.friendHoldings(db, t.id, fB.id, JAN1));
assert.ok(/月2回コース　今月の残り1回/.test(sum) && sum.includes('{tickets}')); ok('残り回数と本人用リンクを返す');

// ---- 差し込み ----
assert.ok(templating.hasPersonalization('▼ {tickets}')); ok('{tickets} は友だち別に送る');

// ---- お客様の画面（実サーバー） ----
(async () => {
  db.prepare("UPDATE tenants SET public_token='pubtk' WHERE id=?").run(t.id);
  const fC = addFriend(t.id, '佐藤');
  tickets.issue(db, t.id, { planId: pc.id, friendId: fC.id });
  const { createApp } = require('../src/app');
  const app = createApp(db);
  const srv = app.listen(0);
  const base = `http://127.0.0.1:${srv.address().port}`;
  const u = templating.userToken(t.id, fC.line_user_id);
  let res = await fetch(`${base}/p/pubtk/tickets?u=${encodeURIComponent(u)}`);
  let html = await res.text();
  assert.strictEqual(res.status, 200);
  assert.ok(html.includes('月2回コース') && html.includes('佐藤様')); ok('お客様の画面に券と名前が出る');
  const expect = html.match(/name="expect" value="(\d+)"/)[1];
  const hid = html.match(/name="holding_id" value="([^"]+)"/)[1];
  const post = (path, body) => fetch(base + path, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  res = await post('/p/pubtk/tickets/use', { u, holding_id: hid, expect });
  assert.strictEqual(res.status, 302); assert.ok(/m=used/.test(res.headers.get('location'))); ok('画面の「1回使う」で使える');
  res = await post('/p/pubtk/tickets/use', { u, holding_id: hid, expect });
  assert.ok(/m=stale/.test(res.headers.get('location'))); ok('同じ画面でもう一度押しても二重に使われない');
  res = await post('/p/pubtk/tickets/use', { u: 'bad.token', holding_id: hid, expect: '1' });
  assert.strictEqual(res.status, 400); ok('本人用リンクでなければ使えない');
  res = await fetch(`${base}/p/pubtk/tickets`); html = await res.text();
  assert.ok(!html.includes('月2回コース')); ok('リンクなしで開くと券は出ない');
  srv.close();
  assert.strictEqual(outbound, 0);
  console.log(`\n回数券の試験: ${n + 1} 件すべて合格（外への送信 0）`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
