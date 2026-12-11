// お客様レポート（週ごと・毎月25日）の試験。src/clientreports.js
// 使い方: node scripts/test-client-reports.js
//
// ・通知ハブへの送信はすべてモック。実際には1通も送らない（外向きの fetch は呼ばれたら試験を落とす）。
// ・メモリ上のDBだけを使う。data/ や本番DBには触らない。
'use strict';

// 通知ハブの本物の設定が環境に入っていても、絶対に使わない
delete process.env.NOTIFY_HUB_URL;
delete process.env.NOTIFY_HUB_KEY;
delete process.env.KEIRO_REPORTS_PAUSED;
delete process.env.REPORTS_PAUSED;
process.env.BASE_URL = 'https://keiro.example.test';
process.env.LOG_LEVEL = 'error';

const assert = require('assert');
const { openDb } = require('../src/db');
const tenantmod = require('../src/tenant');
const authmod = require('../src/auth');
const cr = require('../src/clientreports');

// 外へ出る通信を全部止める（127.0.0.1 の自分の試験サーバーだけ通す）
const realFetch = global.fetch;
let outboundCalls = 0;
global.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, opts);
  outboundCalls++;
  throw new Error('試験中に外部へ通信しようとしました: ' + String(url).replace(/\?.*/, ''));
};

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log('  ok  ' + name); }
  catch (e) { fail++; console.error('  NG  ' + name + '\n      ' + (e && e.stack || e)); }
}

const DAY = 86400000, WEEK = 7 * DAY;
const jst = (y, m, d, h = 0, mi = 0) => Date.UTC(y, m - 1, d, h, mi) - 9 * 3600000;
const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function setup() {
  const db = openDb(':memory:');
  const mk = (email, name, extra = {}) => {
    const t = tenantmod.createTenant(db, { email, password: 'x'.repeat(12), name });
    db.prepare('UPDATE tenants SET created_at=?, trial_ends_at=? WHERE id=?')
      .run(extra.created_at || Date.now() - 400 * DAY, extra.trial_ends_at || Date.now() + 365 * DAY, t.id);
    if (extra.status) db.prepare('UPDATE tenants SET status=? WHERE id=?').run(extra.status, t.id);
    if (extra.code) db.prepare('UPDATE tenants SET notify_code=? WHERE id=?').run(extra.code, t.id);
    return db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id);
  };
  const A = mk('a@example.test', 'A院', { code: 'SHOP-AAAA' });
  const B = mk('b@example.test', 'B院', { code: 'SHOP-BBBB' });
  const S = mk('s@example.test', '停止中の院', { status: 'suspended', code: 'SHOP-SSSS' });
  const X = mk('x@example.test', '無料期間切れの院', { trial_ends_at: Date.now() - DAY, code: 'SHOP-XXXX' });
  let seq = 0;
  const addFriend = (tid, at, media, name) => {
    db.prepare(`INSERT INTO friends (id, tenant_id, line_user_id, display_name, source_media, status, created_at)
                VALUES (?, ?, ?, ?, ?, 'active', ?)`).run('frd_' + (++seq), tid, 'Uline' + seq, name || ('山田太郎' + seq), media || null, at);
  };
  return { db, A, B, S, X, addFriend };
}

/** 通知ハブのモック。呼ばれた内容を記録するだけで、どこにも送らない */
function mockHub(behavior = {}) {
  const calls = { notify: [], drafts: [], ensure: 0 };
  return {
    calls,
    enabled: () => true,
    ensureRecipient: async () => { calls.ensure++; return { ok: false }; },
    notify: async (t, text, dedupeKey) => {
      calls.notify.push({ tenant_id: t.id, code: t.notify_code, text, dedupeKey });
      if (behavior.notify) return behavior.notify(t);
      return { sent: true };
    },
    submitDraft: async (body) => {
      calls.drafts.push(JSON.parse(JSON.stringify(body)));
      if (behavior.draft) return behavior.draft(body);
      return { ok: true, status: 201 };
    },
  };
}

async function main() {
  await check('週の区切り: 日本時間の月曜0:00〜日曜24:00（サーバーのTZに左右されない）', () => {
    // 2026-11-30 は月曜
    assert.strictEqual(cr.ymdOf(cr.weekStart(jst(2026, 11, 30, 0, 0))), '2026-11-30');
    assert.strictEqual(cr.ymdOf(cr.weekStart(jst(2026, 11, 29, 23, 59))), '2026-11-23', '日曜23:59は前の週');
    assert.strictEqual(cr.ymdOf(cr.weekStart(jst(2026, 12, 6, 23, 59))), '2026-11-30');
    assert.strictEqual(cr.parseYmd('2026-02-31'), null, 'ない日付は弾く');
    assert.strictEqual(cr.parseYmd("2026-01-01' OR 1=1"), null);
  });

  await check('25日の期間: 前月25日〜当月24日（設定で当月1日〜24日にも変えられる）', () => {
    const p = cr.monthlyPeriod(jst(2026, 12, 25, 7, 0));
    assert.strictEqual(p.from, '2026-11-25'); assert.strictEqual(p.to, '2026-12-24');
    assert.strictEqual(p.prevEnd, p.start); assert.strictEqual(p.end - p.start, p.prevEnd - p.prevStart, '比べる相手は同じ長さ');
    const j = cr.monthlyPeriod(jst(2027, 1, 25, 7, 0));
    assert.strictEqual(j.from, '2026-12-25'); assert.strictEqual(j.to, '2027-01-24', '年をまたぐ');
    const m1 = cr.monthlyPeriod(jst(2026, 12, 25, 7, 0), 'month1');
    assert.strictEqual(m1.from, '2026-12-01'); assert.strictEqual(m1.to, '2026-12-24');
  });

  await check('週ごとのレポート: 友だち追加・前週比・媒体別・結び付き率（他院の数字は混ざらない）', () => {
    const { db, A, B, addFriend } = setup();
    const now = jst(2026, 12, 2, 12);           // 水曜
    const last = jst(2026, 11, 23);             // 先週の月曜
    addFriend(A.id, last + DAY, 'meta'); addFriend(A.id, last + 2 * DAY, 'meta'); addFriend(A.id, last + 3 * DAY, null);
    addFriend(A.id, last - 3 * DAY, 'meta');   // 前の週に1人
    for (let i = 0; i < 9; i++) addFriend(B.id, last + DAY, 'tiktok'); // 他院
    db.prepare(`INSERT INTO form_answers (id, form_id, tenant_id, answers_json, created_at) VALUES ('fa1','f1',?, '{}', ?)`).run(A.id, last + DAY);
    const r = cr.buildWeeklyReport(db, A, null, now);
    assert.strictEqual(r.week.from, '2026-11-23'); assert.strictEqual(r.week.to, '2026-11-29');
    assert.strictEqual(r.stats.friends_added, 3);
    assert.strictEqual(r.prev.friends_added, 1);
    assert.strictEqual(r.friends_diff, 2);
    assert.ok(Math.abs(r.stats.match_rate - 2 / 3) < 1e-9);
    assert.strictEqual(r.stats.form_answers, 1);
    assert.deepStrictEqual(r.media.map((m) => [m.media, m.n, m.prev]), [['meta', 2, 1], ['不明', 1, 0]]);
    assert.ok(!r.media.some((m) => m.media === 'tiktok'), 'B院の媒体が出ない');
    assert.strictEqual(r.next_week, '2026-11-30');
    assert.ok(!JSON.stringify(r).includes('山田'), '友だちの名前を返さない');
    assert.ok(!JSON.stringify(r).includes('Uline'), 'LINEのIDを返さない');
    // 過去の週へ遡れる・未来の週は出さない
    assert.strictEqual(cr.buildWeeklyReport(db, A, '2026-11-18', now).week.from, '2026-11-16', '週の途中の日でも月曜にそろえる');
    assert.strictEqual(cr.buildWeeklyReport(db, A, '2026-12-14', now).status, 400);
    assert.strictEqual(cr.buildWeeklyReport(db, A, 'abc', now).status, 400);
  });

  await check('画面のAPI: ログイン中の院の数字だけ。他院のIDに差し替えても見えない', async () => {
    const { db, A, B, addFriend } = setup();
    const last = cr.weekStart(Date.now()) - WEEK;
    addFriend(A.id, last + DAY, 'meta'); addFriend(A.id, last + DAY, 'meta');
    for (let i = 0; i < 5; i++) addFriend(B.id, last + DAY, 'google');
    const { createApp } = require('../src/app');
    const server = createApp(db).listen(0);
    try {
      const port = server.address().port;
      const get = (q, tok, extra = {}) => realFetch(`http://127.0.0.1:${port}/api/reports/weekly${q}`, { headers: Object.assign(tok ? { Authorization: 'Bearer ' + tok } : {}, extra) });
      const tokA = authmod.signJwt({ sub: A.id, role: 'tenant' }, 600);
      const tokB = authmod.signJwt({ sub: B.id, role: 'tenant' }, 600);
      assert.strictEqual((await get('', null)).status, 401, 'ログインなしは拒否');
      const ra = await (await get('', tokA)).json();
      assert.strictEqual(ra.stats.friends_added, 2);
      // 他院の番号をあらゆる所に差し込んでも、A院の数字のまま
      const tries = [
        `?tenant_id=${B.id}`, `?tenantId=${B.id}`, `?id=${B.id}&week=${cr.ymdOf(last)}`, `?week=${cr.ymdOf(last)}&tenant=${B.id}`,
      ];
      for (const q of tries) {
        const r = await (await get(q, tokA, { 'X-Tenant-Id': B.id })).json();
        assert.strictEqual(r.stats.friends_added, 2, 'B院の数字が見えてはいけない: ' + q);
        assert.ok(!r.media.some((m) => m.media === 'google'));
      }
      const rb = await (await get('', tokB)).json();
      assert.strictEqual(rb.stats.friends_added, 5, 'B院はB院の数字');
      // 偽の署名（他院IDで自作したトークン）は拒否
      const forged = tokA.split('.').slice(0, 2).join('.') + '.AAAA';
      assert.strictEqual((await get('', forged)).status, 401);
      assert.strictEqual((await get('?week=2026-13-40', tokA)).status, 400);
    } finally { server.close(); }
  });

  await check('月曜9:00のお知らせ: 9:00前は送らない・契約中の院だけ・宛先キーと本文の形', async () => {
    const { db, A, B } = setup();
    const hub = mockHub();
    const r0 = await cr.processWeeklyNotices(db, { now: jst(2026, 11, 30, 8, 59), hub });
    assert.strictEqual(r0.reason, 'not_due'); assert.strictEqual(hub.calls.notify.length, 0);
    const r1 = await cr.processWeeklyNotices(db, { now: jst(2026, 11, 30, 9, 0), hub });
    assert.strictEqual(r1.sent, 2, JSON.stringify(r1));
    const ids = hub.calls.notify.map((c) => c.tenant_id).sort();
    assert.deepStrictEqual(ids, [A.id, B.id].sort(), '停止中・無料期間切れの院には送らない');
    for (const c of hub.calls.notify) {
      assert.strictEqual(c.dedupeKey, 'keiro:weekly:2026-11-23');
      assert.ok(c.text.startsWith('お世話になっております。'));
      assert.ok(c.text.endsWith('よろしくお願いいたします。'));
      assert.ok(c.text.includes('今週のレポートができました'));
      assert.ok(c.text.includes('https://keiro.example.test/app?week=2026-11-23#home'));
      assert.ok(!EMOJI.test(c.text), '絵文字なし');
      assert.ok(!/様\n/.test(c.text), '宛名なし');
    }
    // 同じ週は二度送らない
    await cr.processWeeklyNotices(db, { now: jst(2026, 11, 30, 9, 10), hub });
    await cr.processWeeklyNotices(db, { now: jst(2026, 12, 3, 9, 10), hub });
    assert.strictEqual(hub.calls.notify.length, 2, '1院1週1通');
    const rows = db.prepare("SELECT * FROM weekly_report_notices WHERE status='sent'").all();
    assert.strictEqual(rows.length, 2);
  });

  await check('月曜9:00のお知らせ: 止まっていた分は同じ週のうちなら送り直す・週が変わったら送らない', async () => {
    const { db } = setup();
    const hub = mockHub();
    // 月曜はサーバーが止まっていた → 水曜に動き出した
    const r = await cr.processWeeklyNotices(db, { now: jst(2026, 12, 2, 15, 0), hub });
    assert.strictEqual(r.sent, 2); assert.strictEqual(r.week, '2026-11-23');
    // 次の週の月曜8時（まだ9時前）は、前の週の分を後から送らない
    const hub2 = mockHub();
    const { db: db2 } = setup();
    const r2 = await cr.processWeeklyNotices(db2, { now: jst(2026, 12, 7, 8, 0), hub: hub2 });
    assert.strictEqual(r2.reason, 'not_due'); assert.strictEqual(hub2.calls.notify.length, 0);
  });

  await check('月曜9:00のお知らせ: 失敗・未連携は6時間あけて再試行、上限8回', async () => {
    const { db } = setup();
    let mode = 'error';
    const hub = mockHub({ notify: () => (mode === 'error' ? { sent: false, reason: 'エラー', status: 500 } : { sent: true }) });
    const mon9 = jst(2026, 11, 30, 9, 0);
    await cr.processWeeklyNotices(db, { now: mon9, hub });
    assert.strictEqual(hub.calls.notify.length, 2);
    await cr.processWeeklyNotices(db, { now: mon9 + 3600000, hub });
    assert.strictEqual(hub.calls.notify.length, 2, '6時間たつまで再試行しない');
    mode = 'ok';
    const r = await cr.processWeeklyNotices(db, { now: mon9 + 6 * 3600000, hub });
    assert.strictEqual(r.sent, 2);
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM weekly_report_notices WHERE status='sent' AND attempts=2").get().n, 2);
    // 上限
    const { db: db3 } = setup();
    const hub3 = mockHub({ notify: () => ({ sent: false, reason: '未連携' }) });
    for (let i = 0; i < 20; i++) await cr.processWeeklyNotices(db3, { now: mon9 + i * 6 * 3600000, hub: hub3 }); // 月曜9時〜木曜まで（同じ週）
    assert.strictEqual(hub3.calls.notify.length, 2 * cr.SETTINGS.maxAttempts, '1院あたり上限8回まで: ' + hub3.calls.notify.length);
  });

  await check('止める設定: KEIRO_REPORTS_PAUSED=1 / REPORTS_PAUSED=1 で週のお知らせも25日の登録も止まる', async () => {
    for (const name of ['KEIRO_REPORTS_PAUSED', 'REPORTS_PAUSED']) {
      const { db } = setup();
      const hub = mockHub();
      process.env[name] = '1';
      try {
        const a = await cr.processWeeklyNotices(db, { now: jst(2026, 11, 30, 9, 30), hub });
        const b = await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 25, 7, 30), hub });
        assert.ok(a.paused && b.paused, name);
        assert.strictEqual(hub.calls.notify.length + hub.calls.drafts.length, 0);
      } finally { delete process.env[name]; }
    }
  });

  await check('25日7:00の下書き: 時刻・仕様の形・改善の種は最大3つ・個人情報なし', async () => {
    const { db, A, addFriend } = setup();
    const hub = mockHub();
    assert.strictEqual((await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 24, 23, 0), hub })).reason, 'not_due');
    assert.strictEqual((await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 25, 6, 59), hub })).reason, 'not_due');
    // A院: 前の期間20人 → この期間8人（大きく減った）、クリック多いのに結び付きが少ない、配信0、フォーム回答0
    const per = cr.monthlyPeriod(jst(2026, 12, 25, 7, 0));
    for (let i = 0; i < 20; i++) addFriend(A.id, per.prevStart + DAY + i, 'meta', '個人名テスト' + i);
    for (let i = 0; i < 8; i++) addFriend(A.id, per.start + DAY + i, i < 2 ? 'meta' : null, '個人名テスト' + i);
    db.prepare(`INSERT INTO forms (id, tenant_id, name, fields_json, active, created_at) VALUES ('frm1', ?, '問診', '[]', 1, ?)`).run(A.id, Date.now());
    // 計測リンクのクリック（保存期間内であることが前提。期間が未来日付なので保存期間の判定は now で行う）
    db.prepare(`INSERT INTO links (id, tenant_id, name, oa_add_url, media, created_at) VALUES ('lnk', ?, 'テスト', 'https://lin.ee/x', 'meta', ?)`).run(A.id, Date.now());
    const ins = db.prepare(`INSERT INTO clicks (id, tenant_id, link_id, ip, matched, created_at) VALUES (?, ?, 'lnk', '203.0.113.9', 0, ?)`);
    for (let i = 0; i < 30; i++) ins.run('clk' + i, A.id, per.start + 2 * DAY + i);
    const r = await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 25, 7, 0), hub });
    assert.strictEqual(r.registered, 2, JSON.stringify(r));
    const body = hub.calls.drafts.find((b) => b.code === 'SHOP-AAAA');
    assert.strictEqual(body.service, 'keiro');
    assert.deepStrictEqual(body.period, { from: '2026-11-25', to: '2026-12-24' });
    assert.strictEqual(body.title, 'Keiro 1か月のレポート（11/25〜12/24）');
    assert.ok(body.reportUrl.startsWith('https://keiro.example.test/app'));
    const fr = body.metrics.find((m) => m.label === '友だち追加');
    assert.deepStrictEqual([fr.value, fr.prev, fr.unit], [8, 20, '人']);
    assert.ok(body.findings.length <= 3 && body.findings.length >= 1);
    const fids = body.findings.map((f) => f.id);
    assert.deepStrictEqual(fids, ['keiro.low_match_rate', 'keiro.friends_drop', 'keiro.no_delivery'], '決まった順で最大3つ: ' + fids);
    for (const f of body.findings) assert.ok(f.fact && f.suggestion);
    const json = JSON.stringify(hub.calls.drafts);
    for (const bad of ['個人名テスト', 'Uline', '@example.test', '203.0.113.9', 'A院', 'B院']) assert.ok(!json.includes(bad), '下書きに個人情報・店名以外の識別子を入れない: ' + bad);
    assert.ok(!EMOJI.test(json));
    // 同じ期間は1院1件（2回目は呼ばない）
    await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 26, 8, 0), hub });
    assert.strictEqual(hub.calls.drafts.length, 2);
    // 28日になったら取りこぼしでも出さない
    const { db: db2 } = setup();
    const hub2 = mockHub();
    assert.strictEqual((await cr.processMonthlyDrafts(db2, { now: jst(2026, 12, 28, 7, 0), hub: hub2 })).reason, 'not_due');
    // サーバーが止まっていた → 26日に取りこぼしを拾う
    const r3 = await cr.processMonthlyDrafts(db2, { now: jst(2026, 12, 26, 10, 0), hub: hub2 });
    assert.strictEqual(r3.registered, 2);
  });

  await check('25日7:00の下書き: 通知ハブが409（登録済み）なら上書きせず済みにする・宛先なしは送らない', async () => {
    const { db, A } = setup();
    db.prepare('UPDATE tenants SET notify_code=NULL WHERE id=?').run(A.id);
    const hub = mockHub({ draft: () => ({ ok: false, status: 409 }) });
    const r = await cr.processMonthlyDrafts(db, { now: jst(2026, 12, 25, 7, 5), hub });
    assert.strictEqual(r.registered, 0);
    const st = Object.fromEntries(r.results.map((x) => [x.tenant_id, x.status]));
    assert.strictEqual(st[A.id], 'no_recipient');
    assert.ok(Object.values(st).includes('already'));
    assert.strictEqual(hub.calls.drafts.length, 1, '宛先コードのない院は下書きを登録しない');
  });

  await check('改善の種の判定: 何も当てはまらなければ空', () => {
    const cur = { clicks: 5, friends_added: 10, match_rate: 0.9, delivered: 30, form_answers: 3 };
    const prev = { friends_added: 9 };
    assert.deepStrictEqual(cr.selectFindings(cur, prev, { friendsTotal: 100, activeForms: 1 }), []);
  });

  await check('notifyhub.submitDraft: POST /drafts に Bearer で送る・409 はそのまま返す（fetchはモック）', async () => {
    const config = require('../src/config');
    const hubmod = require('../src/notifyhub');
    const saveCfg = { ...config.notifyHub };
    const saveFetch = global.fetch;
    const seen = [];
    config.notifyHub.url = 'https://hub.invalid'; config.notifyHub.key = 'test-key-not-real';
    global.fetch = async (url, opts) => { seen.push({ url: String(url), opts }); return new Response('{"error":"exists"}', { status: seen.length === 1 ? 201 : 409 }); };
    try {
      const a = await hubmod.submitDraft({ code: 'SHOP-T', service: 'keiro' });
      const b = await hubmod.submitDraft({ code: 'SHOP-T', service: 'keiro' });
      assert.deepStrictEqual([a.ok, b.ok, b.status], [true, false, 409]);
      assert.strictEqual(seen[0].url, 'https://hub.invalid/drafts');
      assert.strictEqual(seen[0].opts.method, 'POST');
      assert.strictEqual(seen[0].opts.headers.Authorization, 'Bearer test-key-not-real');
    } finally { Object.assign(config.notifyHub, saveCfg); global.fetch = saveFetch; }
  });

  await check('外部への通信は1回も起きていない', () => {
    assert.strictEqual(outboundCalls, 0);
  });

  console.log(`\n結果: ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
