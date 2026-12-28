'use strict';
// 利用規約への同意のテスト（2026-12-23）。メモリ上のDBだけ。メールもLINEも実際には送らない。
process.env.TERMS_REQUIRED_FROM = '2020-01-01';
process.env.UNIVAPAY_WEBHOOK_SECRET = 'test-hook-secret';
process.env.UNIVAPAY_LINK_URL_BUILD = 'https://example.test/build';
process.env.UNIVAPAY_LINK_URL_PRO_NOW = 'https://example.test/now';
process.env.UNIVAPAY_LINK_URL_PRO = 'https://example.test/pro14';
process.env.UNIVAPAY_LINK_URL_LIGHT_NOW = 'https://example.test/light';
const assert = require('assert');
const mails = [];
require('../src/mailer').sendMail = async (m) => { mails.push(m); return { ok: true }; };
const realFetch = global.fetch;
global.fetch = async (u, o) => (String(u).startsWith('http://127.0.0.1') ? realFetch(u, o) : { ok: true, status: 200, text: async () => '{}', json: async () => ({}), headers: { get: () => null } });
const { openDb } = require('../src/db');
const config = require('../src/config');
const terms = require('../src/terms');
const tenantmod = require('../src/tenant');
const authmod = require('../src/auth');

(async () => {
  const db = openDb(':memory:');
  const server = require('../src/app').createApp(db).listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body, cookie) => fetch(base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, ...(cookie ? { cookie } : {}) }, body: JSON.stringify(body) });
  const count = (t) => db.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
  const before = count('tenants');
  const user = { email: 'a@test.example', password: 'pass12345', name: 'テスト店' };

  for (const bad of [{}, { agree: false }, { agree: 'true' }, { agree: true }, { agree: true, terms_version: 'old' }, { agree: true, terms_version: terms.TERMS_VERSION }, { agree: true, terms_version: terms.TERMS_VERSION, course: 'toString' }]) {
    const r = await post('/auth/signup', { ...user, ...bad });
    assert.strictEqual(r.status, 400, '同意なし・古い版は登録できない');
  }
  assert.strictEqual(count('tenants'), before, '同意なしでは店舗が作られない');

  const sum = await (await fetch(base + '/auth/terms-summary')).json();
  const ok = await post('/auth/signup', { ...user, agree: true, course: 'build', terms_version: sum.version });
  assert.strictEqual(ok.status, 201);
  const row = db.prepare('SELECT * FROM terms_acceptances').get();
  assert.strictEqual(row.version, sum.version); assert.strictEqual(row.source, 'signup'); assert.strictEqual(row.course, 'build'); assert.strictEqual(row.doc_sha256.length, 64);
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(mails.some((m) => m.to === user.email && /控え/.test(m.subject) && /16,500円/.test(m.text)), '控えメール');
  assert.strictEqual((await post('/auth/signup', { ...user, agree: true, course: 'build', terms_version: sum.version })).status, 409);
  assert.strictEqual(count('terms_acceptances'), 1, '重複登録では記録が増えない');

  // 招待された店舗は初回に同意が要る
  const t = tenantmod.createTenant(db, { email: 'b@test.example', password: 'pass12345', name: '招待店' });
  const lr = await post('/auth/login', { email: t.email, password: 'pass12345' });
  const cookie = lr.headers.get('set-cookie').split(';')[0];
  const me = async () => (await fetch(base + '/api/me', { headers: { cookie } })).json();
  assert.strictEqual((await me()).terms_required, true);
  assert.strictEqual((await post('/api/terms/accept', { agree: false }, cookie)).status, 400);
  assert.strictEqual((await post('/api/terms/accept', { agree: true, course: 'build', terms_version: sum.version }, cookie)).status, 200);
  assert.strictEqual((await me()).terms_required, false);
  await post('/api/terms/accept', { agree: true, course: 'build', terms_version: sum.version }, cookie);
  assert.strictEqual(count('terms_acceptances'), 2, '二度押しで増えない');

  // ---- 決済：LINE構築は 16,500円 → 30日無料 → 31日目 9,800円。最初からKeiroは当日 9,800円 ----
  const DAY = 86400000;
  config.univapay.webhookSecret = 'test-hook-secret';
  const hook = (body) => fetch(base + '/webhook/univapay', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'test-hook-secret' }, body: JSON.stringify(body) });
  const login = async (email) => (await post('/auth/login', { email, password: 'pass12345' })).headers.get('set-cookie').split(';')[0];
  const bill = async (c) => (await fetch(base + '/api/billing/status', { headers: { cookie: c } })).json();
  const pays = (id) => db.prepare('SELECT amount FROM payments WHERE tenant_id = ?').all(id).map((x) => x.amount);
  const idOf = (email) => db.prepare('SELECT id FROM tenants WHERE email = ?').get(email).id;

  const ca = await login('a@test.example');
  let b = await bill(ca);
  assert.strictEqual(b.active, false, '支払い前は無料期間が始まらない');
  assert.strictEqual(b.univapay.link_url, 'https://example.test/build');
  assert.strictEqual((await hook({ event: 'charge_finished', data: { id: 'ch1', subscription_id: 's1', status: 'successful', charged_amount: 16500 } })).status, 200);
  assert.strictEqual((await hook({ event: 'subscription_payment', data: { id: 's1', status: 'current', amount: 9800, initial_amount: 16500, metadata: { email: 'a@test.example' } } })).status, 200);
  assert.strictEqual((await hook({ event: 'charge_finished', data: { id: 'ch1', subscription_id: 's1', status: 'successful', charged_amount: 16500, n: 2 } })).status, 200);
  b = await bill(ca);
  assert.ok(b.active && b.in_trial && b.card_registered, '支払い後に30日無料が始まる');
  assert.ok(Math.abs(b.trial_ends_at - Date.now() - 30 * DAY) < 60000, '無料期間は30日');
  assert.deepStrictEqual(pays(idOf('a@test.example')), [], '16,500円は月額の入金に数えない');
  // 修正：LINE構築は月額が始まるまで有料、始まったら月3回まで無料（有料だった分は数えない）
  const cc = require('../src/clientchat');
  const ask = async (email) => (await cc.handleInbound(db, db.prepare('SELECT * FROM tenants WHERE email = ?').get(email), '営業時間を直してください', { notifyOps: async () => ({ ok: true }) })).replyText;
  assert.ok(/修正は有料です/.test(await ask('a@test.example')), '30日無料の間の修正は有料');
  await new Promise((r) => setTimeout(r, 5));
  await hook({ event: 'charge_finished', data: { id: 'ch2', subscription_id: 's1', status: 'successful', charged_amount: 9800 } });
  b = await bill(ca);
  assert.strictEqual(b.status, 'active'); assert.deepStrictEqual(pays(idOf('a@test.example')), [9800], '31日目の9,800円で契約中になる');
  assert.strictEqual(b.univapay.link_url, 'https://example.test/now', '再開のときは16,500円＋30日無料のリンクを出さない');

  for (let i = 1; i <= 3; i++) assert.ok((await ask('a@test.example')).includes(`今月${i}回目`) , '月額の開始後は3回まで無料');
  assert.ok(/無料の3回を超えて/.test(await ask('a@test.example')), '4回目は見積り');

  assert.strictEqual((await post('/auth/signup', { email: 'k@test.example', password: 'pass12345', name: 'K', agree: true, course: 'keiro', terms_version: sum.version })).status, 201);
  const ck = await login('k@test.example');
  b = await bill(ck);
  assert.ok(b.in_trial && Math.abs(b.trial_ends_at - Date.now() - 14 * DAY) < 60000, '最初からKeiroは申込日から14日間無料（2026-12-28）');
  assert.strictEqual(b.univapay.link_url, 'https://example.test/pro14', '無料の間のカード登録は14日後課金のリンク');
  // 無料期間が終わったあとにカードを登録する人は当日課金
  db.prepare('UPDATE tenants SET trial_ends_at = ? WHERE id = ?').run(Date.now() - 1000, idOf('k@test.example'));
  assert.strictEqual((await bill(ck)).univapay.link_url, 'https://example.test/now', '無料期間の終了後は当日課金のリンク');
  db.prepare('UPDATE tenants SET trial_ends_at = ? WHERE id = ?').run(Date.now() + 4 * DAY, idOf('k@test.example'));
  await hook({ event: 'subscription_payment', data: { id: 's2', status: 'current', amount: 9800, metadata: { email: 'k@test.example' } } });
  await hook({ event: 'charge_finished', data: { id: 'ch3', subscription_id: 's2', status: 'successful', charged_amount: 9800 } });
  assert.strictEqual((await bill(ck)).status, 'active');

  assert.ok(/追加の費用はかかりません/.test(await ask('k@test.example')), '最初からKeiroの方は無料');

  // 解約は自動。最低6か月の途中なら、6回目の支払いのあとに止める
  const cancel = require('../src/cancel');
  const uni = require('../src/univapay');
  const billingmod = require('../src/billing');
  const stopped = []; let apiOk = true;
  uni.enabled = () => true;
  uni.cancelSubscription = async (id) => { if (apiOk) stopped.push(id); return { ok: apiOk, status: apiOk ? 204 : 500 }; };
  uni.getSubscription = async () => ({ ok: true, json: { status: 'current' } });
  const kid = idOf('k@test.example');
  const ten = (id) => db.prepare('SELECT * FROM tenants WHERE id = ?').get(id);
  const pay = (i) => hook({ event: 'charge_finished', data: { id: `chk${i}`, subscription_id: 's2', status: 'successful', charged_amount: 9800 } });
  let c = await (await post('/api/cancel-request', { reason: '' }, ck)).json();
  assert.ok(/あと5回のお支払いのあと/.test(c.message), c.message);
  assert.strictEqual((await post('/api/billing/cancel', {}, ck)).status, 400, '最低期間を飛ばす抜け道がない');
  assert.strictEqual((await post('/api/cancel-withdraw', {}, ck)).status, 200); assert.strictEqual((await bill(ck)).cancel_pending, false, '予定は取り消せる');
  await post('/api/cancel-request', {}, ck);
  for (let i = 2; i <= 5; i++) await pay(i);
  await cancel.processPending(db);
  assert.deepStrictEqual(stopped, [], '5回目までは止めない'); assert.strictEqual((await bill(ck)).cancel_remaining, 1);
  await pay(6);
  apiOk = false; const m0 = mails.length;
  await cancel.processPending(db); await cancel.processPending(db);
  assert.strictEqual((await bill(ck)).status, 'active', '止まったと確認できなければ解約済みにしない');
  assert.strictEqual(mails.slice(m0).filter((m) => /自動停止に失敗/.test(m.subject)).length, 1, '運営への知らせは1日1回');
  apiOk = true; await cancel.processPending(db);
  assert.deepStrictEqual(stopped, ['s2'], '6回目のあとに止める');
  b = await bill(ck);
  assert.ok(b.canceled && b.active && !b.cancel_pending && b.paid_until > Date.now() + 27 * DAY, '支払い済みの期間は使える');
  db.prepare('UPDATE tenants SET paid_until = ?, trial_ends_at = ? WHERE id = ?').run(Date.now() - 1, Date.now() - 1, kid); // 6か月後なので無料期間もとうに終わっている
  assert.strictEqual(billingmod.isMeasurementActive(db, ten(kid)), false, '期間が過ぎたら止まる');
  assert.ok(mails.some((m) => m.to === 'k@test.example' && /解約の手続きが完了/.test(m.subject)));

  // LINE構築：最低期間なし。30日無料の間の解約はすぐ止まり、30日目までは使える
  assert.strictEqual((await post('/auth/signup', { email: 'c@test.example', password: 'pass12345', name: 'C', agree: true, course: 'build', terms_version: sum.version })).status, 201);
  const cc2 = await login('c@test.example');
  assert.strictEqual((await post('/api/cancel-request', {}, cc2)).status, 400, '支払い前は止めるものがない');
  await hook({ event: 'subscription_payment', data: { id: 's3', status: 'current', amount: 9800, initial_amount: 16500, metadata: { email: 'c@test.example' } } });
  c = await (await post('/api/cancel-request', {}, cc2)).json();
  assert.ok(/完了しました/.test(c.message)); assert.ok(stopped.includes('s3'));
  b = await bill(cc2); assert.ok(b.canceled && b.active && b.in_trial);
  db.prepare('UPDATE tenants SET trial_ends_at = ? WHERE email = ?').run(Date.now() + 3 * DAY, 'c@test.example');
  const m1 = mails.length; await require('../src/trialnotice').processTrialNotices(db);
  assert.ok(!mails.slice(m1).some((m) => m.to === 'c@test.example'), '解約した方に「月額が始まる」と送らない');
  assert.strictEqual(new Date(cancel.addMonth(Date.UTC(2027, 0, 31))).toISOString().slice(0, 10), '2027-02-28');

  // 店舗を追加しても、30日無料は付かない
  const add = await (await post('/api/stores', { name: '2店舗目' }, ck)).json();
  const st2 = db.prepare('SELECT * FROM tenants WHERE id = ?').get(add.id);
  assert.strictEqual(st2.course, 'keiro'); assert.ok(st2.trial_ends_at <= Date.now());

  // ---- ライト（専用URLだけ）：当日から4,980円・最低6か月・修正は有料 ----
  const inf = async (q) => (await (await fetch(base + '/auth/terms-summary' + q)).json()).courses.map((x) => x.key);
  assert.deepStrictEqual(await inf(''), ['keiro', 'build'], '一般の画面にライトを出さない');
  // 受付は終了（2026-12-27）。専用URLを開いても一般の種類だけが出て、直接送っても登録できない
  assert.deepStrictEqual(await inf('?course=light'), ['keiro', 'build'], '終了後はライトを出さない');
  assert.strictEqual((await post('/auth/signup', { email: 'lx@test.example', password: 'pass12345', name: 'LX', agree: true, course: 'light', terms_version: sum.version })).status, 400);
  assert.ok(!db.prepare('SELECT id FROM tenants WHERE email = ?').get('lx@test.example'));
  process.env.LIGHT_SIGNUP_OPEN = 'true'; // ここから下は、開いているときの動き
  assert.deepStrictEqual(await inf('?course=build'), ['keiro', 'build']); assert.deepStrictEqual(await inf('?course=light'), ['light']);
  assert.strictEqual((await fetch(base + '/terms/light')).status, 200);
  assert.strictEqual((await post('/auth/signup', { email: 'l@test.example', password: 'pass12345', name: 'L', agree: true, course: 'light', terms_version: sum.version })).status, 201);
  const lid = db.prepare('SELECT id FROM tenants WHERE email = ?').get('l@test.example').id;
  assert.strictEqual(ten(lid).plan, 'light');
  assert.strictEqual(terms.latest(db, lid).doc_sha256, terms.termsHash('light')); assert.notStrictEqual(terms.termsHash('light'), terms.termsHash('keiro'));
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(mails.some((m) => m.to === 'l@test.example' && /4,980円/.test(m.text) && /terms\/light/.test(m.text) && !/9,800円/.test(m.text)), 'ライトの控え');
  const lc = await login('l@test.example');
  b = await bill(lc);
  assert.strictEqual(b.active, false); assert.strictEqual(b.univapay.link_url, 'https://example.test/light'); assert.strictEqual(b.plan.amount, 4980);
  const m2 = mails.length;
  const lpay = (i) => hook({ event: 'charge_finished', data: { id: `chl${i}`, subscription_id: 's9', status: 'successful', charged_amount: 4980, metadata: { email: 'l@test.example' } } });
  await hook({ event: 'subscription_payment', data: { id: 's9', status: 'current', amount: 4980, metadata: { email: 'l@test.example' } } });
  await lpay(1);
  b = await bill(lc);
  assert.strictEqual(b.status, 'active'); assert.strictEqual(ten(lid).plan, 'light', '支払ってもライトのまま'); assert.strictEqual(b.cancel_remaining, 5);
  assert.ok(!mails.slice(m2).some((m) => /新規受付を終了したライト/.test(m.subject)), '運営への食い違いの知らせは出ない');
  assert.strictEqual(require('../src/clientchat').changesArePaid(db, ten(lid)), true);
  assert.ok(/あと5回/.test((await (await post('/api/cancel-request', {}, lc)).json()).message));
  for (let i = 2; i <= 5; i++) await lpay(i);
  await cancel.processPending(db); assert.ok(!stopped.includes('s9'));
  await lpay(6); await cancel.processPending(db); assert.ok(stopped.includes('s9'), '6回目のあとに止める');

  // 前からのお客様・未設定のときは出さない
  const old = { id: 'x', role: 'tenant', created_at: Date.parse('2019-01-01') };
  assert.strictEqual(terms.needsAcceptance(db, old), false);
  config.termsRequiredFrom = null;
  assert.strictEqual(terms.needsAcceptance(db, { ...old, created_at: Date.now() }), false);
  server.close();
  console.log('terms: すべて合格');
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
