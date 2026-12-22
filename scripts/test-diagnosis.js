'use strict';
// 診断（体質チェック）のテスト（2026-12-22）。メモリ上のDBと偽のLINEで、実際の受け口（/webhook）を通して確かめる。
// 実際のLINEには何も送らない（fetch を差し替え）。
const assert = require('assert');
const crypto = require('crypto');
const { openDb } = require('../src/db');
const diagnosis = require('../src/diagnosis');

const realFetch = global.fetch;
const lineCalls = [];
global.fetch = async (url, opts) => {
  if (String(url).startsWith('http://127.0.0.1')) return realFetch(url, opts);
  lineCalls.push({ url: String(url), body: opts && opts.body ? JSON.parse(opts.body) : null });
  return { ok: true, status: 200, text: async () => '{}', json: async () => ({ displayName: 'テスト' }), headers: { get: () => null } };
};

const textOf = (m) => (m.type === 'text' ? m.text : JSON.stringify(m.contents || m));

(async () => {
  const db = openDb(':memory:');
  const tenantmod = require('../src/tenant');
  const mk = (email, name) => {
    const t = tenantmod.createTenant(db, { email, password: 'pass1234', name });
    db.prepare("UPDATE tenants SET plan = 'pro', trial_ends_at = ? WHERE id = ?").run(Date.now() + 86400000 * 30, t.id);
    tenantmod.updateTenantSettings(db, t.id, { line_channel_secret: 'secret-' + name, line_channel_access_token: 'token-' + name });
    return db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.id);
  };
  const A = mk('tsugumi-test@test.example', 'つぐみテスト');
  const B = mk('other-test@test.example', 'ほかの店');

  // ---- 1) 設定の検査 ----
  assert.ok(diagnosis.normalizeConfig({}).error, '空の設定は受け付けない');
  const bad = diagnosis.sampleTaishitsuConfig(); bad.questions[0].choices[0].type = 'Z';
  assert.ok(diagnosis.normalizeConfig(bad).error, '無いタイプを指す選択肢は受け付けない');
  const bad2 = diagnosis.sampleTaishitsuConfig(); bad2.buttons = [{ label: 'x', uri: 'javascript:alert(1)' }];
  assert.ok(diagnosis.normalizeConfig(bad2).error, 'https 以外のリンクは受け付けない');
  const bad3 = diagnosis.sampleTaishitsuConfig(); bad3.types[1].tag = bad3.types[0].tag;
  assert.ok(diagnosis.normalizeConfig(bad3).error, '同じタグの重なりは受け付けない');

  // ---- 2) 点数の数え方（同点は1問目のタイプを優先） ----
  const T = diagnosis.normalizeConfig(diagnosis.sampleTaishitsuConfig()).config.types;
  assert.deepStrictEqual(diagnosis.score(T, ['A', 'A', 'B', 'C', 'A']), { counts: { A: 3, B: 1, C: 1 }, main: 'A', also: [] });
  assert.deepStrictEqual(diagnosis.score(T, ['C', 'B', 'B', 'C', 'A']), { counts: { A: 1, B: 2, C: 2 }, main: 'C', also: ['B'] }, '同点は1問目(C)を優先');
  assert.deepStrictEqual(diagnosis.score(T, ['A', 'B', 'B', 'C', 'C']), { counts: { A: 1, B: 2, C: 2 }, main: 'B', also: ['C'] }, '1問目が同点に無ければ設定の順');

  // ---- 3) 実際の受け口で：友だち追加 → 案内 → 5問 → 結果・タグ・ステップ配信 ----
  const quiz = diagnosis.createQuiz(db, A.id, { name: '体質チェック', triggerKeyword: '体質チェック', sendOnFollow: true, active: true, config: diagnosis.sampleTaishitsuConfig() });
  assert.ok(quiz.id && !quiz.error);
  // タイプ別のステップ配信（例：ストレス食べの人へ3日後の動画）
  const steps = require('../src/steps');
  const camp = steps.createCampaign(db, A.id, { name: 'ストレス食べの動画', audienceTag: '体質:ストレス食べ', active: true });
  steps.setSteps(db, A.id, camp.id, [{ delay_minutes: 3 * 24 * 60, text: '動画（ストレス食べ）' }]);
  // 全員向けのシナリオで、通ごとにタイプを分ける形（既存の「この通を送る相手（タグ）」）
  const common = steps.createCampaign(db, A.id, { name: '全員', active: true });
  steps.setSteps(db, A.id, common.id, [
    { delay_minutes: 1, text: '動画A', cond_tag: '体質:ため込み' },
    { delay_minutes: 0, text: '動画B', cond_tag: '体質:ストレス食べ' },
    { delay_minutes: 0, text: '動画C', cond_tag: '体質:エネルギー不足' },
  ]);

  const { createApp } = require('../src/app');
  const server = createApp(db).listen(0);
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  const USER = 'U' + 'a'.repeat(32);
  let tokenN = 0;
  const send = async (tenant, events) => {
    const body = JSON.stringify({ destination: 'x', events: events.map((e) => ({ webhookEventId: 'ev' + (++tokenN), deliveryContext: { isRedelivery: false }, timestamp: Date.now(), replyToken: 'rt' + tokenN, ...e })) });
    const sig = crypto.createHmac('sha256', 'secret-' + tenant.name).update(body).digest('base64');
    const before = lineCalls.length;
    const r = await fetch(`${base}/webhook/${tenant.webhook_token}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-line-signature': sig }, body });
    assert.strictEqual(r.status, 200);
    await new Promise((ok) => setTimeout(ok, 150)); // 返信は応答の後に送られる
    return lineCalls.slice(before).filter((c) => /message\/(reply|push)/.test(c.url));
  };
  const postback = (data) => ({ type: 'postback', source: { type: 'user', userId: USER }, postback: { data } });
  const findData = (calls, re) => {
    const all = JSON.stringify(calls.map((c) => c.body));
    const m = all.match(re);
    return m && m[0];
  };

  try {
    // 友だち追加 → あいさつの後に案内（はじめるボタン）が push で届く
    let calls = await send(A, [{ type: 'follow', source: { type: 'user', userId: USER } }]);
    const startData = findData(calls, /dg:s:dq_[0-9a-f]+/);
    assert.ok(startData, '友だち追加の後に「はじめる」ボタンが届く');
    assert.ok(JSON.stringify(calls).includes('体質チェックをはじめる'));

    // 言葉「体質チェック」でも案内が届く（リッチメニュー用）
    calls = await send(A, [{ type: 'message', source: { type: 'user', userId: USER }, message: { type: 'text', id: 'm1', text: '体質チェック' } }]);
    assert.ok(findData(calls, /dg:s:dq_[0-9a-f]+/), '言葉でも案内が届く');

    // はじめる → 質問1
    calls = await send(A, [postback(startData)]);
    assert.ok(JSON.stringify(calls[0].body).includes('質問 1／5'));
    // 答え：C, B, B, C, A → B=2, C=2 の同点 → 1問目の C（エネルギー不足）が主、B も添える
    const plan = [2, 1, 1, 2, 0];
    let last;
    for (let i = 0; i < 5; i++) {
      const d = findData(calls, new RegExp(`dg:a:ds_[0-9a-f]+:${i}:${plan[i]}`));
      assert.ok(d, `質問${i + 1}のボタンがある`);
      if (i === 2) {
        // 前の質問（質問1）のボタンを後から押しても数えない
        const old = d.replace(/:2:1$/, ':0:0');
        const r = await send(A, [postback(old)]);
        assert.strictEqual(r.length, 0, '前の質問のボタンは無視');
      }
      calls = await send(A, [postback(d)]);
      last = calls;
    }
    const msgs = last[0].body.messages;
    const head = textOf(msgs[0]);
    assert.ok(head.includes('ため込み ●○○○○'), head);
    assert.ok(head.includes('ストレス食べ ●●○○○'), head);
    assert.ok(head.includes('エネルギー不足 ●●○○○'), head);
    assert.ok(head.includes('いちばん多かったのは「エネルギー不足タイプ」'), head);
    assert.ok(head.includes('「ストレス食べタイプ」の傾向も、同じくらい'), head);
    const res = JSON.stringify(msgs[1]);
    assert.ok(res.includes('エネルギー不足タイプ') && res.includes('食べ方のヒント'));
    assert.ok(res.includes('オンライン相談について') && res.includes('もう一度チェックする'));
    let fr = db.prepare('SELECT tags FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(A.id, USER);
    assert.strictEqual(fr.tags, '体質:エネルギー不足', 'タイプのタグが付く');
    const sess = db.prepare("SELECT answers, result_key FROM diag_sessions WHERE tenant_id = ? AND status = 'done'").get(A.id);
    assert.deepStrictEqual({ ...sess }, { answers: 'CBBCA', result_key: 'C' }, '残るのは記号だけ');

    // 終わったチェックの古いボタン → 数えずに「もう一度」の案内
    const oldAns = findData(last, /x/) || null; void oldAns;
    calls = await send(A, [postback(`dg:a:${db.prepare("SELECT id FROM diag_sessions WHERE status='done'").get().id}:4:0`)]);
    assert.ok(JSON.stringify(calls).includes('このチェックは終わっています'));

    // 受け直し：A,A,A,B,C → ため込み。前のタイプのタグは外れ、他のタグは残る
    db.prepare('UPDATE friends SET tags = ? WHERE tenant_id = ? AND line_user_id = ?').run('体質:エネルギー不足,来店済み', A.id, USER);
    calls = await send(A, [postback(startData)]);
    for (const j of [0, 0, 0, 1, 2]) {
      const d = findData(calls, new RegExp(`dg:a:ds_[0-9a-f]+:\\d:${j}`));
      calls = await send(A, [postback(d)]);
    }
    assert.ok(textOf(calls[0].body.messages[0]).includes('ため込み ●●●○○'));
    fr = db.prepare('SELECT tags FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(A.id, USER);
    assert.strictEqual(fr.tags, '来店済み,体質:ため込み', '同じ診断のタグだけ付け替え・ほかのタグは残す');

    // ---- 4) ステップ配信：タイプ別に中身が分かれる ----
    // 受け直し前にエネルギー不足で…ではなく、ストレス食べの人を作って確かめる
    const U2 = 'U' + 'b'.repeat(32);
    const pb2 = (data) => ({ type: 'postback', source: { type: 'user', userId: U2 }, postback: { data } });
    await send(A, [{ type: 'follow', source: { type: 'user', userId: U2 } }]);
    calls = await send(A, [pb2(startData)]);
    for (const j of [1, 1, 1, 0, 2]) {
      const d = findData(calls, new RegExp(`dg:a:ds_[0-9a-f]+:\\d:${j}`));
      calls = await send(A, [pb2(d)]);
    }
    assert.ok(textOf(calls[0].body.messages[0]).includes('「ストレス食べタイプ」'));
    const enr = db.prepare('SELECT campaign_id FROM step_enrollments WHERE tenant_id = ? AND line_user_id = ? ORDER BY campaign_id').all(A.id, U2).map((r) => r.campaign_id);
    assert.ok(enr.includes(camp.id), 'タイプのタグ付きシナリオに入る');
    assert.ok(enr.includes(common.id), '全員向けシナリオにも入っている');
    const sentTexts = [];
    const due = () => steps.processDueSteps(db, { now: Date.now() + 4 * 86400000, sender: async (tok, to, text) => { if (to === U2) sentTexts.push(text); return { ok: true }; } });
    for (let k = 0; k < 6; k++) await due();
    assert.ok(sentTexts.includes('動画B') && !sentTexts.includes('動画A') && !sentTexts.includes('動画C'), '全員向けシナリオではタイプBの通だけ届く: ' + sentTexts);
    assert.ok(sentTexts.includes('動画（ストレス食べ）'), 'タイプ別シナリオが届く');

    // ---- 5) 権限の壁：ほかの店からは読めない・押せない ----
    const login = async (email) => {
      const r = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ email, password: 'pass1234' }) });
      assert.strictEqual(r.status, 200);
      return r.headers.get('set-cookie').split(';')[0];
    };
    const ckB = await login('other-test@test.example');
    let r = await fetch(`${base}/api/diagnoses/${quiz.id}`, { headers: { Cookie: ckB } });
    assert.strictEqual(r.status, 404, 'ほかの店の診断は読めない');
    r = await fetch(`${base}/api/diagnoses/${quiz.id}`, { method: 'PUT', headers: { Cookie: ckB, 'Content-Type': 'application/json' }, body: JSON.stringify({ active: false }) });
    assert.strictEqual(r.status, 404, 'ほかの店の診断は変えられない');
    r = await fetch(`${base}/api/diagnoses`, { headers: { Cookie: ckB } });
    assert.deepStrictEqual(await r.json(), [], 'ほかの店の一覧に出ない');
    r = await fetch(`${base}/api/diagnoses/${quiz.id}`);
    assert.strictEqual(r.status, 401, 'ログインなしは不可');
    // ほかの店の公式LINEに、この店の診断のボタンを送りつけても動かない
    calls = await send(B, [{ type: 'postback', source: { type: 'user', userId: USER }, postback: { data: startData } }]);
    assert.strictEqual(calls.length, 0, 'ほかの店の診断は始まらない');
    // ほかの人の会話IDを使っても動かない
    const sidA = db.prepare("SELECT id FROM diag_sessions WHERE tenant_id = ? AND line_user_id = ? ORDER BY started_at DESC").get(A.id, USER).id;
    const U3 = 'U' + 'c'.repeat(32);
    calls = await send(A, [{ type: 'postback', source: { type: 'user', userId: U3 }, postback: { data: `dg:a:${sidA}:0:0` } }]);
    assert.strictEqual(calls.length, 0, 'ほかの人の会話には答えられない');
    // おかしな形の postback は何もしない
    for (const d of ['dg:', 'dg:a:x', 'dg:a:ds_1:-1:0', 'dg:a:ds_1:abc:0', 'dg:s:', "dg:s:' OR 1=1 --"]) {
      calls = await send(A, [postback(d)]);
      assert.strictEqual(calls.length, 0, d);
    }
    // 管理画面から：保存の検査・止める（消す操作は無い）
    const ckA = await login('tsugumi-test@test.example');
    r = await fetch(`${base}/api/diagnoses/${quiz.id}`, { method: 'PUT', headers: { Cookie: ckA, 'Content-Type': 'application/json' }, body: JSON.stringify({ config: { types: [] } }) });
    assert.strictEqual(r.status, 400);
    r = await fetch(`${base}/api/diagnoses/${quiz.id}`, { method: 'DELETE', headers: { Cookie: ckA } });
    assert.ok(r.status === 404 || r.status === 405, '消す操作は無い');
    r = await fetch(`${base}/api/diagnoses/${quiz.id}`, { method: 'PUT', headers: { Cookie: ckA, 'Content-Type': 'application/json' }, body: JSON.stringify({ active: false }) });
    assert.strictEqual((await r.json()).active, 0);
    calls = await send(A, [postback(startData)]);
    assert.strictEqual(calls.length, 0, '止めた診断は始まらない');

    console.log('test-diagnosis: OK');
  } finally {
    server.close();
  }
})().catch((e) => { console.error(e); process.exit(1); });
