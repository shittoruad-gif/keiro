'use strict';

// 実機（LINE/広告API）なしで紐づけロジックを検証する。
// すべての検証に通れば PASS を出力して exit 0、失敗があれば exit 1。
//   node scripts/selftest.js

const assert = require('assert');
const { openDb } = require('../src/db');
const { findMatch, applyMatch, applyFollowHint } = require('../src/match');
const { signToken, verifyToken, verifyLineSignature } = require('../src/sign');
const { purgeOldData } = require('../src/retention');
const { dispatchPostbacks, retryDuePostbacks } = require('../src/postback');
const { deleteLinkCascade } = require('../src/links');
const cryptobox = require('../src/cryptobox');
const authmod = require('../src/auth');
const univapay = require('../src/univapay');
const billing = require('../src/billing');
const reconcile = require('../src/reconcile');
const steps = require('../src/steps');
const friends = require('../src/friends');
const broadcast = require('../src/broadcast');
const autoreply = require('../src/autoreply');
const richmenu = require('../src/richmenu');
const presets = require('../src/presets');
const inbox = require('../src/inbox');
const reminders = require('../src/reminders');
const forms = require('../src/forms');
const trackurl = require('../src/trackurl');
const templating = require('../src/templating');
const aisetup = require('../src/aisetup');
const pwreset = require('../src/pwreset');
const tenantmod = require('../src/tenant');
const support = require('../src/support');
const usage = require('../src/usage');
const report = require('../src/report');
const preview = require('../src/preview');
const linetoken = require('../src/linetoken');
const quotanotice = require('../src/quotanotice');
const crypto = require('crypto');

let pass = 0;
let fail = 0;
async function check(name, fn) {
  try {
    await fn();
    pass++;
    console.log('  ✓ ' + name);
  } catch (e) {
    fail++;
    console.error('  ✗ ' + name + '\n      ' + (e && e.message));
  }
}

const WINDOW = 1800; // 秒
const NOW = 1_700_000_000_000; // 固定時刻(ms)
const TENANT = 'tnt_test';

function freshDb() {
  const db = openDb(':memory:');
  db.prepare(
    `INSERT INTO tenants (id, email, password_hash, name, role, status, webhook_token, trial_ends_at, created_at)
     VALUES (?, 'a@test.example', 'x', 'テスト院', 'tenant', 'active', 'whtok_test', ?, ?)`
  ).run(TENANT, Date.now() + 365 * 24 * 3600 * 1000, NOW - 20_000_000);
  db.prepare(
    `INSERT INTO links (id, tenant_id, name, oa_add_url, media, created_at)
     VALUES ('lnk_test', ?, 'テスト', 'https://lin.ee/x', 'meta', ?)`
  ).run(TENANT, NOW - 10_000_000);
  return db;
}

function addClick(db, { id, ip, atMsAgo, matched, tenant, ua }) {
  db.prepare(
    `INSERT INTO clicks (id, tenant_id, link_id, ip, ua, fbclid, matched, created_at)
     VALUES (?, ?, 'lnk_test', ?, ?, 'fbcl_1', ?, ?)`
  ).run(id, tenant || TENANT, ip || null, ua || 'UA-click', matched ? 1 : 0, NOW - (atMsAgo || 0));
}

function addFollow(db, id, tenant) {
  db.prepare(
    `INSERT INTO follows (id, tenant_id, line_user_id, status, created_at)
     VALUES (?, ?, ?, 'pending', ?)`
  ).run(id, tenant || TENANT, 'U' + id, NOW);
  return db.prepare('SELECT * FROM follows WHERE id = ?').get(id);
}

async function main() {

  await check('転送の合言葉: 設定が空なら常に拒否・一致だけ許可', async () => {
    const { verifyForwardToken } = require('../src/sign');
    assert.strictEqual(verifyForwardToken('', 'abc'), false, '設定なし=拒否');
    assert.strictEqual(verifyForwardToken('abc', ''), false, 'ヘッダなし=拒否');
    assert.strictEqual(verifyForwardToken('abc', 'abd'), false, '不一致=拒否');
    assert.strictEqual(verifyForwardToken('abc', 'abcd'), false, '長さ違い=拒否');
    assert.strictEqual(verifyForwardToken('abc', 'abc'), true, '一致=許可');
  });
console.log('Keiro selftest');
console.log('— 紐づけ優先順位 —');

// 1) claim: Cookieのクリックが未紐づけなら最優先（PC同一ブラウザ）
  await check('claim優先: Cookieのclick_idで紐づく (method=claim)', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_cookie', ip: '10.0.0.1', atMsAgo: 60_000 });
  const f = addFollow(db, 'flw1');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: 'clk_cookie', ip: '10.0.0.1', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'claim');
  assert.strictEqual(r.clickId, 'clk_cookie');
  const row = db.prepare('SELECT * FROM follows WHERE id=?').get('flw1');
  assert.strictEqual(row.status, 'matched');
  assert.strictEqual(row.match_method, 'claim');
});

// 2) ip: Cookieなし、同一IPの直近クリック（スマホ主力経路）
  await check('ip優先: Cookieなしで同一IPの最新クリックに紐づく (method=ip)', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_old', ip: '10.0.0.2', atMsAgo: 600_000 });
  addClick(db, { id: 'clk_new', ip: '10.0.0.2', atMsAgo: 120_000 });
  const f = addFollow(db, 'flw2');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.2', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'ip');
  assert.strictEqual(r.clickId, 'clk_new', '同一IPでは最新クリックを選ぶ');
});

// 3) time: IPが取れない場合のみ時間窓で紐づけ
  await check('time最終手段: IPなしのとき時間窓の最新クリックに紐づく (method=time)', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_t1', ip: '10.0.0.3', atMsAgo: 300_000 });
  addClick(db, { id: 'clk_t2', ip: '10.0.0.4', atMsAgo: 100_000 });
  const f = addFollow(db, 'flw3');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: null, nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'time');
  assert.strictEqual(r.clickId, 'clk_t2', '時間窓では最新クリックを選ぶ');
});

console.log('— 誤紐づけ防止 / 境界 —');

// 4) IPはあるが該当クリックが無い → 未紐づけ（timeにフォールバックしない）
  await check('IPありで候補なし: timeにフォールバックせず unmatched', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_other', ip: '10.9.9.9', atMsAgo: 60_000 });
  const f = addFollow(db, 'flw4');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.99', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, false);
  const row = db.prepare('SELECT * FROM follows WHERE id=?').get('flw4');
  assert.strictEqual(row.status, 'unmatched');
  // 別IPのクリックは消費されない
  assert.strictEqual(db.prepare('SELECT matched FROM clicks WHERE id=?').get('clk_other').matched, 0);
});

// 5) 時間窓の外 → 紐づかない
  await check('時間窓の外: 同一IPでも窓外なら unmatched', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_stale', ip: '10.0.0.5', atMsAgo: (WINDOW + 60) * 1000 });
  const f = addFollow(db, 'flw5');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.5', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, false);
});

// 6) Cookieのクリックが既に紐づけ済 → claimは使えずipにフォールバック
  await check('Cookieのclickが消費済: claim不可→ip候補にフォールバック', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_used', ip: '10.0.0.6', atMsAgo: 60_000, matched: true });
  addClick(db, { id: 'clk_free', ip: '10.0.0.6', atMsAgo: 90_000 });
  const f = addFollow(db, 'flw6');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: 'clk_used', ip: '10.0.0.6', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'ip');
  assert.strictEqual(r.clickId, 'clk_free');
});

// 7) UAが違っても紐づく（デバイス指紋に依存しない）
  await check('UA非依存: クリックとclaimでUAが違っても同一IPで紐づく', () => {
  const db = freshDb();
  // クリックのUAは 'UA-click' 固定。claim側UAは渡さない（=判定に使わない）
  addClick(db, { id: 'clk_ua', ip: '10.0.0.7', atMsAgo: 60_000 });
  const f = addFollow(db, 'flw7');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.7', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'ip');
});

// 8) 二重紐づけ防止: 1つのクリックを2つのfollowが奪い合っても1件のみ
  await check('二重紐づけ防止: 同一クリックは1followのみ消費', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_one', ip: '10.0.0.8', atMsAgo: 60_000 });
  const fa = addFollow(db, 'flwA');
  const fb = addFollow(db, 'flwB');
  const ra = applyMatch(db, fa, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.8', nowMs: NOW, windowSec: WINDOW });
  const rb = applyMatch(db, fb, { tenantId: TENANT, cookieClickId: null, ip: '10.0.0.8', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(ra.matched, true);
  assert.strictEqual(rb.matched, false, '2件目は同一クリックを使えない');
});

// 8.5) 計測専用モード(silent_mode)のtime突合: botのクリックは候補にしない
  await check('time突合: 直前がbotのクリックでも人のクリックに紐づく', () => {
  const db = freshDb();
  // 人のタップ → その直後にSNSのプレビュー取得が走った、という実際に多い並び
  addClick(db, { id: 'clk_human', atMsAgo: 120_000, ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_5 like Mac OS X) Safari' });
  addClick(db, { id: 'clk_bot', atMsAgo: 30_000, ua: 'facebookexternalhit/1.1 (+http://www.facebook.com/externalhit_uatext.php)' });
  const f = addFollow(db, 'flwS1');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: null, nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.method, 'time');
  assert.strictEqual(r.clickId, 'clk_human', 'botではなく人のクリックに紐づくこと');
  assert.strictEqual(db.prepare("SELECT matched FROM clicks WHERE id='clk_bot'").get().matched, 0, 'botのクリックは消費しない');
});

// 8.6) 候補がbotだけなら紐づけない（誤った経路を記録しない）
  await check('time突合: 候補がbotだけなら未紐づけのまま', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_bot1', atMsAgo: 30_000, ua: 'facebookexternalhit/1.1' });
  addClick(db, { id: 'clk_bot2', atMsAgo: 10_000, ua: 'meta-externalagent/1.1' });
  const f = addFollow(db, 'flwS2');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: null, nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, false);
  assert.strictEqual(db.prepare("SELECT status FROM follows WHERE id='flwS2'").get().status, 'unmatched');
});

// 8.7) time突合は時間窓の外まで遡らない
  await check('time突合: 時間窓の外のクリックは拾わない', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_old', atMsAgo: WINDOW * 1000 + 60_000, ua: 'Mozilla/5.0 (iPhone) Safari' });
  const f = addFollow(db, 'flwS3');
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: null, nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, false);
});

// 8.8) 友だち追加の時点の推定（applyFollowHint）: 直前の人のクリックが1種類のリンクだけなら紐づける
  await check('follow推定: 直前の人のクリックが1種類のリンクなら紐づく', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_h1', ip: '1.73.0.1', atMsAgo: 40_000, ua: 'Mozilla/5.0 (iPhone) Instagram' });
  addClick(db, { id: 'clk_h2', ip: '1.73.0.2', atMsAgo: 20_000, ua: 'Mozilla/5.0 (iPhone) Instagram' });
  addClick(db, { id: 'clk_meta', ip: '173.252.1.1', atMsAgo: 10_000, ua: 'Mozilla/5.0 (iPhone) Instagram' });
  const f = addFollow(db, 'flwH1');
  const r = applyFollowHint(db, f, { tenantId: TENANT, nowMs: NOW, windowSec: 180 });
  assert.strictEqual(r.matched, true);
  assert.strictEqual(r.clickId, 'clk_h2', 'MetaのIPを除いた最新の人のクリック');
  const row = db.prepare("SELECT status, match_method FROM follows WHERE id='flwH1'").get();
  assert.strictEqual(row.status, 'matched'); assert.strictEqual(row.match_method, 'follow');
  assert.strictEqual(db.prepare("SELECT matched FROM clicks WHERE id='clk_meta'").get().matched, 0);
});

  await check('follow推定: 別々のリンクが混ざるときは決めない（pendingのまま）', () => {
  const db = freshDb();
  db.prepare("INSERT INTO links (id, tenant_id, name, oa_add_url, media, created_at) VALUES ('lnk_other', ?, 'other', 'https://line.me/R/ti/p/@x', 'web', ?)").run(TENANT, NOW);
  addClick(db, { id: 'clk_a', ip: '1.73.0.3', atMsAgo: 40_000, ua: 'Mozilla/5.0 (iPhone)' });
  db.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, matched, created_at) VALUES ('clk_b', ?, 'lnk_other', '1.73.0.4', 'Mozilla/5.0 (iPhone)', 0, ?)").run(TENANT, NOW - 20_000);
  const f = addFollow(db, 'flwH2');
  const r = applyFollowHint(db, f, { tenantId: TENANT, nowMs: NOW, windowSec: 180 });
  assert.strictEqual(r.matched, false); assert.strictEqual(r.reason, 'mixed_links');
  assert.strictEqual(db.prepare("SELECT status FROM follows WHERE id='flwH2'").get().status, 'pending');
});

  await check('follow推定: 窓の外・botだけなら紐づけない', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_old2', ip: '1.73.0.5', atMsAgo: 200_000, ua: 'Mozilla/5.0 (iPhone)' });
  addClick(db, { id: 'clk_bot3', ip: '1.73.0.6', atMsAgo: 5_000, ua: 'facebookexternalhit/1.1' });
  const f = addFollow(db, 'flwH3');
  const r = applyFollowHint(db, f, { tenantId: TENANT, nowMs: NOW, windowSec: 180 });
  assert.strictEqual(r.matched, false);
  assert.strictEqual(db.prepare("SELECT status FROM follows WHERE id='flwH3'").get().status, 'pending');
});

// 9) follow時点では推定しない: pendingのままで紐づけは発生しない
  await check('follow時点では推定紐づけしない（pendingのまま）', () => {
  const db = freshDb();
  addClick(db, { id: 'clk_p', ip: '10.0.0.9', atMsAgo: 60_000 });
  addFollow(db, 'flwP'); // applyMatchを呼ばない=Webhookのfollow処理に相当
  const row = db.prepare('SELECT * FROM follows WHERE id=?').get('flwP');
  assert.strictEqual(row.status, 'pending');
  assert.strictEqual(row.click_id, null);
  assert.strictEqual(db.prepare('SELECT matched FROM clicks WHERE id=?').get('clk_p').matched, 0);
});

console.log('— データ保持 / ポストバック —');

const DAY = 24 * 3600 * 1000;

// 14) 保持期間: 古い個人情報を削除し、新しいものは残す
  await check('retention: 保持期間超過のclick/follow/postbackを削除', () => {
  const db = freshDb();
  // 古い(100日前)と新しい(1日前)
  db.prepare(`INSERT INTO clicks (id, link_id, ip, matched, created_at) VALUES ('c_old','lnk_test','1.1.1.1',0,?)`).run(NOW - 100 * DAY);
  db.prepare(`INSERT INTO clicks (id, link_id, ip, matched, created_at) VALUES ('c_new','lnk_test','2.2.2.2',0,?)`).run(NOW - 1 * DAY);
  db.prepare(`INSERT INTO follows (id, line_user_id, status, created_at) VALUES ('f_old','Uold','unmatched',?)`).run(NOW - 100 * DAY);
  db.prepare(`INSERT INTO follows (id, line_user_id, status, created_at) VALUES ('f_new','Unew','pending',?)`).run(NOW - 1 * DAY);

  const r = purgeOldData(db, 90, NOW);
  assert.strictEqual(r.clicks, 1, '古いclickのみ削除');
  assert.strictEqual(r.follows, 1, '古いfollowのみ削除');
  assert.ok(db.prepare("SELECT 1 FROM clicks WHERE id='c_new'").get());
  assert.ok(!db.prepare("SELECT 1 FROM clicks WHERE id='c_old'").get());
  assert.ok(db.prepare("SELECT 1 FROM follows WHERE id='f_new'").get());
  assert.ok(!db.prepare("SELECT 1 FROM follows WHERE id='f_old'").get());
});

// 15) 保持期間: 新しいfollowが参照する古いclickはFK整合性のため保持
  await check('retention: 現存followが参照する古いclickは保持（FK整合）', () => {
  const db = freshDb();
  db.prepare(`INSERT INTO clicks (id, link_id, ip, matched, created_at) VALUES ('c_ref','lnk_test','3.3.3.3',1,?)`).run(NOW - 100 * DAY);
  // 新しいfollowが古いclickを紐づけ参照
  db.prepare(`INSERT INTO follows (id, line_user_id, click_id, match_method, status, created_at, matched_at)
              VALUES ('f_ref','Uref','c_ref','ip','matched',?,?)`).run(NOW - 1 * DAY, NOW - 1 * DAY);
  const r = purgeOldData(db, 90, NOW);
  assert.strictEqual(r.clicks, 0, '参照中のclickは削除しない');
  assert.ok(db.prepare("SELECT 1 FROM clicks WHERE id='c_ref'").get());
});

// 16) ポストバック: 未設定媒体はskip扱いで記録され、リトライ予約されない(done=1)
  await check('postback: 未設定媒体はdone=1で記録・リトライ予約なし', async () => {
  const db = freshDb();
  db.prepare(`INSERT INTO clicks (id, link_id, ip, fbclid, matched, created_at)
              VALUES ('c_pb','lnk_test','4.4.4.4','fbX',1,?)`).run(NOW);
  const f = addFollow(db, 'f_pb');
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const click = db.prepare("SELECT * FROM clicks WHERE id='c_pb'").get();
  const link = db.prepare("SELECT * FROM links WHERE id='lnk_test'").get(); // media='meta'
  await dispatchPostbacks(db, { tenant, follow: f, click, link, ip: '4.4.4.4', ua: 'UA' });
  const rows = db.prepare("SELECT * FROM postbacks WHERE follow_id='f_pb'").all();
  assert.strictEqual(rows.length, 1, 'meta宛に1件記録');
  assert.strictEqual(rows[0].platform, 'meta');
  assert.strictEqual(rows[0].ok, 0);
  assert.strictEqual(rows[0].done, 1, 'スキップはリトライしない');
  assert.strictEqual(rows[0].next_retry_at, null);
  // リトライworkerは対象0件
  const rr = await retryDuePostbacks(db);
  assert.strictEqual(rr.retried, 0);
});

// 17) リンク削除: clickがあってもFKエラーにならずカスケード削除される
  await check('link削除: 依存click/follow/postbackごとカスケード削除（FKエラーなし）', () => {
  const db = freshDb();
  db.prepare(`INSERT INTO clicks (id, link_id, ip, fbclid, matched, created_at)
              VALUES ('c_del','lnk_test','5.5.5.5','fbD',1,?)`).run(NOW);
  db.prepare(`INSERT INTO follows (id, line_user_id, click_id, match_method, status, created_at, matched_at)
              VALUES ('f_del','Udel','c_del','ip','matched',?,?)`).run(NOW, NOW);
  db.prepare(`INSERT INTO postbacks (id, follow_id, platform, ok, created_at) VALUES ('p_del','f_del','meta',1,?)`).run(NOW);
  const r = deleteLinkCascade(db, 'lnk_test');
  assert.strictEqual(r.deleted, 1);
  assert.strictEqual(r.clicks, 1);
  assert.ok(!db.prepare("SELECT 1 FROM links WHERE id='lnk_test'").get());
  assert.ok(!db.prepare("SELECT 1 FROM clicks WHERE id='c_del'").get());
  assert.ok(!db.prepare("SELECT 1 FROM follows WHERE id='f_del'").get());
  assert.ok(!db.prepare("SELECT 1 FROM postbacks WHERE id='p_del'").get());
});

console.log('— マルチテナント / 認証 / 課金 —');

// 18) テナント分離: 別院の同一IPクリックには紐づかない
  await check('テナント分離: 別院の同一IPクリックは紐づかない', () => {
  const db = freshDb();
  // 別院のクリックのみ（同一IP）。TENANTのfollowからは見えてはいけない
  db.prepare(`INSERT INTO tenants (id, email, password_hash, role, status, webhook_token, created_at)
              VALUES ('tnt_b','b@test.example','x','tenant','active','wh_b',?)`).run(NOW - 20 * DAY);
  db.prepare(`INSERT INTO links (id, tenant_id, name, oa_add_url, created_at) VALUES ('lnk_b','tnt_b','B','https://lin.ee/b',?)`).run(NOW - DAY);
  db.prepare(`INSERT INTO clicks (id, tenant_id, link_id, ip, matched, created_at) VALUES ('c_b','tnt_b','lnk_b','7.7.7.7',0,?)`).run(NOW - 60_000);
  const f = addFollow(db, 'f_a'); // TENANT
  const r = applyMatch(db, f, { tenantId: TENANT, cookieClickId: null, ip: '7.7.7.7', nowMs: NOW, windowSec: WINDOW });
  assert.strictEqual(r.matched, false, '別院のクリックは突合対象外');
  assert.strictEqual(db.prepare("SELECT matched FROM clicks WHERE id='c_b'").get().matched, 0, '別院のクリックは消費されない');
});

// 19) 暗号化: 往復で復元、改ざんはnull
  await check('cryptobox: 暗号化往復＆改ざん検出', () => {
  const enc = cryptobox.encrypt('LINE_SECRET_xyz');
  assert.ok(enc.startsWith('v1:'));
  assert.strictEqual(cryptobox.decrypt(enc), 'LINE_SECRET_xyz');
  assert.strictEqual(cryptobox.decrypt(enc.slice(0, -2) + 'AA'), null, '改ざんは復号失敗');
  assert.strictEqual(cryptobox.decrypt('plain-not-encrypted'), 'plain-not-encrypted', '非暗号文はそのまま');
});

// 20) パスワード: scryptハッシュ検証
  await check('auth: パスワードハッシュ検証（正/誤）', () => {
  const h = authmod.hashPassword('s3cretpass');
  assert.ok(h.startsWith('scrypt:'));
  assert.strictEqual(authmod.verifyPassword('s3cretpass', h), true);
  assert.strictEqual(authmod.verifyPassword('wrong', h), false);
});

// 21) JWT: 署名/検証/失効/改ざん
  await check('auth: JWT 署名・検証・失効・改ざん', () => {
  const t = authmod.signJwt({ sub: 'tnt_x', role: 'tenant' }, 60);
  const p = authmod.verifyJwt(t);
  assert.strictEqual(p.sub, 'tnt_x');
  assert.strictEqual(p.role, 'tenant');
  assert.strictEqual(authmod.verifyJwt(t.slice(0, -2) + 'xx'), null, '改ざんは無効');
  assert.strictEqual(authmod.verifyJwt(authmod.signJwt({ sub: 'a' }, -10)), null, '失効は無効');
});

// 22) UnivaPay: Webhook署名検証（HMAC-SHA256, 生ボディ）
  await check('univapay: Webhook署名検証', () => {
  const config = require('../src/config');
  const { hmac } = require('../src/sign');
  const savedSecret = config.univapay.webhookSecret;
  config.univapay.webhookSecret = 'test-secret';
  try {
    const body = '{"event":"charge.finish","data":{"amount":9800}}';
    const sig = hmac('test-secret', body).toString('hex');
    assert.strictEqual(univapay.verifyWebhook(body, { 'x-univapay-signature': sig }), true, '正しい署名は検証OK');
    assert.strictEqual(univapay.verifyWebhook(body, { 'x-univapay-signature': 'deadbeef' }), false, '不正な署名は拒否');
    assert.strictEqual(univapay.verifyWebhook(body, {}), false, '署名ヘッダーなしは拒否');
  } finally {
    config.univapay.webhookSecret = savedSecret;
  }
});

// 23) 課金状態: トライアル中はactive、終了かつ未契約は停止、契約中はactive
  await check('billing: トライアル/失効/契約 の課金状態', () => {
  const db = freshDb();
  // トライアル判定は実時間(Date.now)で行われるため、相対時刻はDate.now基準で作る
  const RN = Date.now();
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,created_at) VALUES ('t_trial','t1@x','x','tenant','active','w1',?)").run(RN - 1 * DAY);
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,created_at) VALUES ('t_exp','t2@x','x','tenant','active','w2',?)").run(RN - 100 * DAY);

  const tTrial = db.prepare("SELECT * FROM tenants WHERE id='t_trial'").get();
  const tExp = db.prepare("SELECT * FROM tenants WHERE id='t_exp'").get();
  assert.strictEqual(billing.subscriptionState(db, tTrial, ).active, true, 'トライアル中はactive');
  assert.strictEqual(billing.subscriptionState(db, tExp).active, false, 'トライアル終了・未契約は停止');

  // 契約を付与すると active
  billing.upsertSubscription(db, { tenantId: 't_exp', univapaySubId: 'us_1', status: 'active' });
  assert.strictEqual(billing.subscriptionState(db, tExp).active, true, '契約中はactive');
});

// 23b) 課金の日次照合: UnivaPayの実状態とのずれ・無料期間の失効を拾う
  await check('reconcile: ステータス対応・失効院の検出', () => {
  const db = freshDb();
  const RN = Date.now();
  // 無料期間が切れて未契約の院／トライアル中の院／運営
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('r_exp','r1@x','x','tenant','active','rw1','失効院',?)").run(RN - 100 * DAY);
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('r_trial','r2@x','x','tenant','active','rw2','試用中',?)").run(RN - 1 * DAY);
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('r_op','r3@x','x','operator','active','rw3','運営',?)").run(RN - 100 * DAY);

  // UnivaPayのステータス→Keiroのステータス
  assert.strictEqual(reconcile.mapStatus('current'), 'active', 'current=課金中');
  assert.strictEqual(reconcile.mapStatus('canceled'), 'canceled', 'canceled=解約');
  assert.strictEqual(reconcile.mapStatus('unpaid'), 'past_due', 'unpaid=支払い遅延');
  assert.strictEqual(reconcile.mapStatus('unconfirmed'), 'trialing', 'unconfirmed=登録直後');
  assert.strictEqual(reconcile.mapStatus('なにこれ'), null, '未知の値はnull');

  // 失効院だけが拾われる（トライアル中・運営は対象外）
  const lapsed = reconcile.findLapsedTenants(db, RN);
  assert.deepStrictEqual(lapsed.map((l) => l.tenantId), ['r_exp'], '失効院のみ検出');
  assert.ok(lapsed[0].lapsedDays >= 85, '経過日数が入る');

  // 契約が有効になれば対象から外れる
  billing.upsertSubscription(db, { tenantId: 'r_exp', univapaySubId: 'us_r1', status: 'active' });
  assert.strictEqual(reconcile.findLapsedTenants(db, RN).length, 0, '契約中は対象外');

  // 手動停止（manual_hold）の院は運営が意図して止めているので通知しない
  billing.upsertSubscription(db, { tenantId: 'r_exp', univapaySubId: 'us_r1', status: 'canceled' });
  assert.strictEqual(reconcile.findLapsedTenants(db, RN).length, 1, '解約に戻すと再び対象');
  db.prepare("UPDATE tenants SET manual_hold = 1 WHERE id = 'r_exp'").run();
  assert.strictEqual(reconcile.findLapsedTenants(db, RN).length, 0, 'manual_holdは対象外');
});

// 23c) 照合は既定でテナントを停止しない（運営の判断に委ねる）
  await check('reconcile: 既定では自動停止しない・APIが無ければ安全に空振り', async () => {
  const db = freshDb();
  const RN = Date.now();
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('r2_exp','q1@x','x','tenant','active','qw1','失効院',?)").run(RN - 100 * DAY);
  billing.upsertSubscription(db, { tenantId: 'r2_exp', univapaySubId: 'us_q1', status: 'canceled' });

  // UnivaPay未設定でも例外を投げず、失効院の検出だけは行う
  const r = await reconcile.processBillingReconcile(db, { now: RN, notify: false });
  assert.strictEqual(r.checked, 0, 'API未設定なら契約照合はスキップ');
  assert.strictEqual(r.lapsed.length, 1, '失効院は検出される');

  const t = db.prepare("SELECT * FROM tenants WHERE id='r2_exp'").get();
  assert.strictEqual(t.status, 'active', '既定ではテナントを自動停止しない');
  // 計測自体は契約状態から止まっている（自動停止しなくても機能は提供されない）
  assert.strictEqual(billing.isMeasurementActive(db, t), false, '失効院の計測は止まる');
});

// 23d) 「この決済はKeiroのものか」の判定（共用ストア対策の要）
await check('univapay: 継続課金の通知（メールなし）は契約IDで店舗を特定し、入金を記録する（2026-10-13 モンテローザ様の初回課金）', async () => {
  const config = require('../src/config');
  const { createApp } = require('../src/app');
  const db = freshDb();
  const SUB = '11f1af30-0000-0000-0000-sub000000001';
  billing.upsertSubscription(db, { tenantId: TENANT, univapaySubId: SUB, status: 'active', currentPeriodEnd: Date.parse('2026-10-13') });
  // 実物と同じ形（電話番号などは除いた）
  const subPayment = { event: 'subscription_payment', data: { id: SUB, amount: 9800, amount_formatted: 9800, initial_amount: 0, status: 'current', metadata: { 'univapay-link-id': '11f17f7a-a19d-cebe-995f-33065c867859' }, mode: 'live', cyclical_period: 'P1M' } };
  const charge = { event: 'charge_finished', data: { id: 'chg_0001', transaction_token_type: 'subscription', subscription_id: SUB, requested_amount: 9800, charged_amount: 9800, status: 'successful', error: null, metadata: { 'univapay-link-id': '11f17f7a-a19d-cebe-995f-33065c867859' }, mode: 'live' } };

  const c1 = univapay.classifyEvent(charge);
  assert.strictEqual(c1.chargeAmount, 9800, 'charged_amount を金額として読む');
  assert.strictEqual(c1.chargeId, 'chg_0001'); assert.strictEqual(c1.univapaySubId, SUB);
  assert.ok(c1.isPaidCharge, 'charge_finished・successful は入金');
  const c2 = univapay.classifyEvent(subPayment);
  assert.ok(!c2.isPaidCharge && c2.isSubscriptionStart, 'subscription_payment では入金を記録しない（二重防止）');
  assert.strictEqual(billing.findTenantBySubscriptionId(db, SUB).id, TENANT);
  assert.strictEqual(billing.findTenantBySubscriptionId(db, 'nope'), null);

  const saved = config.univapay.webhookSecret;
  config.univapay.webhookSecret = 'test-secret';
  const server = createApp(db).listen(0);
  try {
    const port = server.address().port;
    const post = (b) => fetch(`http://127.0.0.1:${port}/webhook/univapay`, { method: 'POST', headers: { Authorization: 'test-secret', 'Content-Type': 'application/json' }, body: JSON.stringify(b) });
    assert.strictEqual((await post(subPayment)).status, 200);
    assert.strictEqual((await post(charge)).status, 200);
    const pays = db.prepare('SELECT * FROM payments WHERE tenant_id = ?').all(TENANT);
    assert.strictEqual(pays.length, 1, '入金が1件記録される');
    assert.strictEqual(pays[0].amount, 9800); assert.strictEqual(pays[0].univapay_charge_id, 'chg_0001');
    // 同じチャージがもう一度来ても二重にしない（本文を変えて重複判定をすり抜けた場合も）
    await post({ ...charge, data: { ...charge.data, mode: 'live ' } });
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM payments WHERE tenant_id = ?').get(TENANT).c, 1, '同じチャージIDは1件のまま');
    // 継続課金の失敗（メールなし）では店舗を止めない
    await post({ event: 'charge_finished', data: { ...charge.data, id: 'chg_0002', status: 'failed', error: { message: 'declined' } } });
    assert.strictEqual(billing.latestSubscription(db, TENANT).status, 'active', '1回の失敗で契約を止めない（照合に任せる）');
    assert.strictEqual(db.prepare('SELECT status FROM tenants WHERE id = ?').get(TENANT).status, 'active');
    // どの店舗にも紐づかない契約IDでメールも無い通知は、今までどおり受け流す
    const r = await post({ event: 'charge_finished', data: { ...charge.data, id: 'chg_9', subscription_id: 'other' } });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM payments').get().c, 1);
  } finally {
    server.close();
    config.univapay.webhookSecret = saved;
  }
});

await check('照合: 状態が同じでも、次回の請求日が進んでいれば契約の期限を合わせる（2026-10-13）', async () => {
  const reconcile = require('../src/reconcile');
  const db = freshDb();
  billing.upsertSubscription(db, { tenantId: TENANT, univapaySubId: 'us_p1', status: 'active', currentPeriodEnd: Date.parse('2026-10-13') });
  const saveE = univapay.enabled, saveG = univapay.getSubscription;
  univapay.enabled = () => true;
  univapay.getSubscription = async () => ({ ok: true, status: 200, json: { status: 'current', amount: 9800, next_payment: { due_date: '2026-11-13' } } });
  try {
    const r = await reconcile.reconcileSubscriptions(db);
    assert.strictEqual(r.updated.length, 0, '状態の変更としては報告しない');
    assert.strictEqual(r.periodUpdated, 1);
    assert.strictEqual(billing.latestSubscription(db, TENANT).current_period_end, Date.parse('2026-11-13'), '期限が11/13に進む');
    const r2 = await reconcile.reconcileSubscriptions(db);
    assert.ok(!r2.periodUpdated, '同じなら何もしない');
  } finally { univapay.enabled = saveE; univapay.getSubscription = saveG; }
});

await check('univapay: Keiroの決済かどうかはリンクIDで判定し、取れなければ金額で代替', () => {
  const ids = new Set(['11f17f7a-a19d-cebe-995f-33065c867859']); // プロ30日後課金のリンク
  assert.strictEqual(univapay.belongsToKeiro(ids, '11f17f7a-a19d-cebe-995f-33065c867859', 9800), true, '自分のリンク＝Keiro');
  // リンクを全部は解決できていないとき（complete でない）: 金額で判断する
  assert.strictEqual(univapay.belongsToKeiro(ids, '11ee9ad6-e1de-7c3e-8bbf-37f3ddb699c5', 9800), true, '9,800円はKeiroの月額');
  // 全部解決できているとき: 金額が同じでも、他事業のリンク（Threads Studio の9,800円など）は除く
  const full = new Set(ids); full.complete = true;
  assert.strictEqual(univapay.belongsToKeiro(full, '11ee9ad6-e1de-7c3e-8bbf-37f3ddb699c5', 9800), false, '他事業の9,800円は除く');
  assert.strictEqual(univapay.belongsToKeiro(full, '11ee9ad6-e1de-7c3e-8bbf-37f3ddb699c5', 4980), false, '他事業の4,980円は除く');
  assert.strictEqual(univapay.belongsToKeiro(full, '11f17f7a-a19d-cebe-995f-33065c867859', 9800), true, '自分のリンクの9,800円');
  assert.strictEqual(univapay.belongsToKeiro(full, null, 9800), true, 'リンクが分からなければ金額で');
  assert.strictEqual(univapay.belongsToKeiro(ids, '11f17f7a-a19d-cebe-995f-33065c867859', 16500), false, '16,500円は公式LINE構築代なので月額契約ではない');
  assert.strictEqual(univapay.belongsToKeiro(ids, null, 11000), false, '交通事故の11,000円は非該当');
  assert.strictEqual(univapay.belongsToKeiro(ids, '11f17f7a-a19d-cebe-995f-33065c867859', null), true, '金額が取れないときは自分のリンクで判断');
  assert.strictEqual(univapay.belongsToKeiro(ids, '11ee9ad6-e1de-7c3e-8bbf-37f3ddb699c5', null), false, '金額が取れず他事業のリンクなら除外');
  // リンクIDが取れない／未解決のときは金額で代替
  assert.strictEqual(univapay.belongsToKeiro(new Set(), null, 9800), true, 'プロの金額は該当');
  assert.strictEqual(univapay.belongsToKeiro(new Set(), null, 4980), true, 'ライトの金額は該当');
  assert.strictEqual(univapay.belongsToKeiro(new Set(), null, 16500), false, '交通事故の金額は非該当');
  assert.strictEqual(univapay.belongsToKeiro(new Set(), null, 660000), false, '24回払いの総額は非該当');
  assert.strictEqual(univapay.linkIdOf({ metadata: { 'univapay-link-id': 'AbC123' } }), 'abc123', 'リンクIDを取り出す');
  assert.strictEqual(univapay.linkIdOf({}), null, '無ければnull');
});

// 23e) 決済会社にあってDBに無い契約を拾う（Webhook未登録期間の取りこぼし救済）
//      ⚠️ストアは全事業で共用。しかも同じ方が他事業の契約も持っていることがある
//      （実例: でみず鍼灸整骨院の出水様＝Keiroのテナントかつ交通事故のお客様）
await check('reconcile: DBに無い契約を拾う／同じメールでも他事業の契約は拾わない', async () => {
  const db = freshDb();
  const RN = Date.now();
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,plan,trial_ends_at,created_at) VALUES ('o_new','montero@x','x','tenant','active','ow1','洋菓子店','pro',?,?)")
    .run(RN + 29 * DAY, RN - DAY);
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('o_old','known@x','x','tenant','active','ow2','既知の院',?)").run(RN - 100 * DAY);
  // 停止中のテナント（＝Keiroは解約済みだが、交通事故の契約は生きている方）
  db.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,name,created_at) VALUES ('o_sus','demizu@x','x','tenant','suspended','ow3','でみず',?)").run(RN - 200 * DAY);
  billing.upsertSubscription(db, { tenantId: 'o_old', univapaySubId: 'us_known', status: 'active' });

  const saved = { enabled: univapay.enabled, list: univapay.listSubscriptions, resolve: univapay.resolveLinkIds };
  univapay.enabled = () => true;
  univapay.resolveLinkIds = async () => new Set(['link_keiro_pro', 'link_keiro_light']);
  univapay.listSubscriptions = async () => ({
    ok: true,
    status: 200,
    items: [
      // ① Keiroのテナントに一致・Keiroのリンク・DBに無い → 拾う
      { id: 'us_orphan', status: 'current', amount: 9800, next_payment_date: '2026-10-13',
        schedule_settings: { start_on: '2026-10-13' }, user_data: { email: 'montero@x' },
        metadata: { 'univapay-link-id': 'link_keiro_pro' } },
      // ② テナントに一致しない他事業の契約 → 拾わない
      { id: 'us_other', status: 'current', amount: 27500, user_data: { email: 'jiko@x' } },
      // ③ すでに把握している契約 → 二重に作らない
      { id: 'us_known', status: 'current', amount: 4980, user_data: { email: 'known@x' },
        metadata: { 'univapay-link-id': 'link_keiro_light' } },
      // ④ 終わった契約 → 拾わない
      { id: 'us_done', status: 'canceled', amount: 9800, user_data: { email: 'montero@x' },
        metadata: { 'univapay-link-id': 'link_keiro_pro' } },
      // ⑤ ★ メールはKeiroのテナントと一致するが、交通事故のリンク → 拾わない
      //    （拾うと停止中のでみず様のテナントが復活してしまう）
      { id: 'us_jiko_1', status: 'current', amount: 16500, user_data: { email: 'demizu@x' },
        metadata: { 'univapay-link-id': 'link_jiko_room' } },
      { id: 'us_jiko_2', status: 'current', amount: 660000, user_data: { email: 'demizu@x' },
        metadata: { 'univapay-link-id': 'link_jiko_consult' } },
    ],
  });
  try {
    const r = await reconcile.adoptOrphanSubscriptions(db);
    assert.strictEqual(r.ok, true, 'API有効なら実行される');
    assert.deepStrictEqual(r.adopted.map((a) => a.tenantId), ['o_new'], 'Keiroの契約1件だけ拾う');
    assert.strictEqual(r.adopted[0].firstChargeOn, '2026-10-13', '初回請求日が入る');

    const rows = db.prepare('SELECT univapay_subscription_id AS id, status FROM subscriptions ORDER BY id').all();
    assert.deepStrictEqual(rows.map((x) => x.id), ['us_known', 'us_orphan'], '他事業・解約済みは入らない');
    assert.strictEqual(rows.find((x) => x.id === 'us_orphan').status, 'active', 'current は active で取り込む');

    const sus = db.prepare("SELECT status FROM tenants WHERE id='o_sus'").get();
    assert.strictEqual(sus.status, 'suspended', '交通事故の入金で停止中のテナントが復活しない');

    // 冪等: もう一度流しても増えない
    const again = await reconcile.adoptOrphanSubscriptions(db);
    assert.strictEqual(again.adopted.length, 0, '2回目は拾うものが無い');
    assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM subscriptions').get().n, 2, '行は増えない');
  } finally {
    univapay.enabled = saved.enabled;
    univapay.listSubscriptions = saved.list;
    univapay.resolveLinkIds = saved.resolve;
  }
});

console.log('— LINE無料通数の残りわずかのお知らせ —');

await check('無制限プランと余裕のある院には送らない', () => {
  assert.strictEqual(quotanotice.levelToSend({ used: 9999, limit: null }, null, NOW), 0, '無制限プランは対象外');
  assert.strictEqual(quotanotice.levelToSend({ used: 100, limit: 200 }, null, NOW), 0, '5割では送らない');
  assert.strictEqual(quotanotice.levelToSend(null, null, NOW), 0, '取得できなければ送らない');
});

await check('8割で1段階目、9割5分で2段階目', () => {
  assert.strictEqual(quotanotice.levelToSend({ used: 160, limit: 200 }, null, NOW), 1, 'ちょうど8割');
  assert.strictEqual(quotanotice.levelToSend({ used: 190, limit: 200 }, null, NOW), 2, 'ちょうど9割5分');
  assert.strictEqual(quotanotice.levelToSend({ used: 197, limit: 200 }, null, NOW), 2, 'モンテローザ様の実測値');
  // 使い切り（レベル3）。2026-09にモンテローザ様で33通が黙って落ちた件の再発防止
  assert.strictEqual(quotanotice.levelToSend({ used: 200, limit: 200 }, null, NOW), 3, '使い切りは3段階目');
  assert.strictEqual(quotanotice.levelToSend({ used: 150, limit: 200 }, null, NOW, 5), 3, '実際に落ちていれば通数に関わらず3段階目');
  assert.strictEqual(quotanotice.levelToSend({ used: 200, limit: 200 }, `${quotanotice.monthKey(NOW)}:3`, NOW), 0, '使い切りのお知らせは月に1回だけ');
  assert.strictEqual(quotanotice.levelToSend({ used: 200, limit: 200 }, `${quotanotice.monthKey(NOW)}:2`, NOW), 3, '残りわずかの次に使い切りを送る');
  {
    const txt = quotanotice.buildMessage({ name: 'テスト店' }, { used: 200, limit: 200 }, 3, 33);
    assert.ok(txt.includes('使い切りました') && txt.includes('33 通') && txt.includes('翌月には再開'), '使い切りの文面に本数と再開の説明が入る');
    const line = quotanotice.buildLineText({ used: 200, limit: 200 }, 3, 33);
    assert.ok(line.includes('33通') && line.length < 400, 'LINE用は短く本数入り');
  }
});

await check('同じ段階を月内に二度送らない。段階が上がれば送る', () => {
  const mk = quotanotice.monthKey(NOW);
  assert.strictEqual(quotanotice.levelToSend({ used: 165, limit: 200 }, `${mk}:1`, NOW), 0, '1段階目は送信済み');
  assert.strictEqual(quotanotice.levelToSend({ used: 197, limit: 200 }, `${mk}:1`, NOW), 2, '2段階目へ上がったら送る');
  assert.strictEqual(quotanotice.levelToSend({ used: 197, limit: 200 }, `${mk}:2`, NOW), 0, '2段階目も送信済み');
});

await check('月が変わればやり直す（LINEの通数は月初にリセットされる）', () => {
  const prev = quotanotice.monthKey(NOW - 40 * 24 * 3600 * 1000);
  assert.notStrictEqual(prev, quotanotice.monthKey(NOW), '前提：別の月になっている');
  assert.strictEqual(quotanotice.levelToSend({ used: 197, limit: 200 }, `${prev}:2`, NOW), 2, '先月送っていても今月は送る');
});

await check('月の鍵はJSTで切り替わる', () => {
  // 2026-10-01 00:30 JST は UTC では 9/30 15:30。JSTで見て10月にならなければならない。
  const jstOct1 = Date.parse('2026-10-01T00:30:00+09:00');
  assert.strictEqual(quotanotice.monthKey(jstOct1), '2026-10', 'JSTの月替わりで切り替わる');
  assert.strictEqual(quotanotice.monthKey(Date.parse('2026-09-30T23:30:00+09:00')), '2026-09', '月末はまだ9月');
});

await check('お知らせを実際に送る：メールとオーナーLINEの両方、記録は1回だけ', async () => {
  const db = freshDb();
  db.prepare('UPDATE tenants SET line_channel_access_token=?, owner_line_user_id=?, email=? WHERE id=?')
    .run('tok', 'Uowner', 'okada@example.com', TENANT);
  const mails = []; const pushes = [];
  const opts = {
    now: NOW,
    getQuota: async () => ({ used: 197, limit: 200 }),
    sendMail: async (m) => { mails.push(m); return { ok: true }; },
    pushMessage: async (tok, to, text) => { pushes.push({ tok, to, text }); return { ok: true }; },
    decrypt: (v) => v,
  };
  const r = await quotanotice.processQuotaNotices(db, opts);
  assert.strictEqual(r.notified.length, 1, '1院に送る');
  assert.strictEqual(r.notified[0].level, 2, '残り3通なので2段階目');
  assert.strictEqual(mails.length, 1, 'メール1通');
  assert.strictEqual(pushes.length, 1, 'LINE1通');
  assert.ok(/自動応答/.test(mails[0].text), '自動応答は通数を使わないと本文に書いてある');
  assert.ok(/ライトプラン/.test(mails[0].text), '次の一手が本文に書いてある');
  assert.ok(/5,000円/.test(mails[0].text), '料金が書いてある');

  // 2回目は送らない（冪等）
  const again = await quotanotice.processQuotaNotices(db, opts);
  assert.strictEqual(again.notified.length, 0, '2回目は送らない');
  assert.strictEqual(mails.length, 1, 'メールは増えない');
});

await check('残り0通ならLINEは送らない（送れば失敗するため）。メールは送る', async () => {
  const db = freshDb();
  db.prepare('UPDATE tenants SET line_channel_access_token=?, owner_line_user_id=?, email=? WHERE id=?')
    .run('tok', 'Uowner', 'okada@example.com', TENANT);
  const mails = []; const pushes = [];
  const r = await quotanotice.processQuotaNotices(db, {
    now: NOW,
    getQuota: async () => ({ used: 200, limit: 200 }),
    sendMail: async (m) => { mails.push(m); return { ok: true }; },
    pushMessage: async (...a) => { pushes.push(a); return { ok: true }; },
    decrypt: (v) => v,
  });
  assert.strictEqual(r.notified.length, 1, 'お知らせは出る');
  assert.strictEqual(mails.length, 1, 'メールは送る');
  assert.strictEqual(pushes.length, 0, 'LINEは送らない');
});

await check('どちらも届かなければ記録しない（次回に再試行する）', async () => {
  const db = freshDb();
  db.prepare('UPDATE tenants SET line_channel_access_token=?, owner_line_user_id=NULL, email=? WHERE id=?')
    .run('tok', 'okada@example.com', TENANT);
  const opts = {
    now: NOW,
    getQuota: async () => ({ used: 197, limit: 200 }),
    sendMail: async () => ({ ok: false, reason: 'smtp down' }),
    pushMessage: async () => ({ ok: true }),
    decrypt: (v) => v,
  };
  const r = await quotanotice.processQuotaNotices(db, opts);
  assert.strictEqual(r.notified.length, 0, '届かなければ通知済みにしない');
  const row = db.prepare('SELECT quota_notice_key FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(row.quota_notice_key, null, '記録も残さない');
});

await check('しっとる公式LINEからも院へ送る。使い切り（残り0通）でも届き、運営には「自動で知らせ済み」と伝える', async () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', owner_line_user_id=NULL, notify_code='c1' WHERE id=?").run(TENANT);
  const hub = []; const ops = [];
  const opts = {
    now: NOW,
    getQuota: async () => ({ used: 200, limit: 200 }),
    sendMail: async () => ({ ok: false, reason: 'メールが届かない' }),
    pushMessage: async () => { throw new Error('お店のLINEは使わない'); },
    notifyShop: async (t, text, key) => { hub.push({ text, key }); return { sent: true }; },
    notifyOps: async (text) => { ops.push(text); return { ok: true }; },
    decrypt: (v) => v,
  };
  const r = await quotanotice.processQuotaNotices(db, opts);
  assert.strictEqual(r.notified.length, 1, 'メールもお店のLINEも無くても、しっとる公式LINEで届けば通知済み');
  assert.strictEqual(hub.length, 1, 'しっとる公式LINEへ1通');
  assert.ok(hub[0].text.includes('/line-plan'), '変更手順（写真つき）のページが入る');
  assert.ok(hub[0].key.includes(':3'), '段階ごとに重複を弾く鍵');
  assert.ok(ops[0].includes('しっとる公式LINE○') && ops[0].includes('ご案内は不要'), '運営には手作業が要らないと伝える');
  assert.ok(!ops[0].includes('ご案内してください'), '運営に手作業を頼む文面は出さない');
});

await check('院へどこからも届かなければ、運営に直接の連絡を頼む', async () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', owner_line_user_id=NULL WHERE id=?").run(TENANT);
  const ops = [];
  await quotanotice.processQuotaNotices(db, {
    now: NOW,
    getQuota: async () => ({ used: 191, limit: 200 }),
    sendMail: async () => ({ ok: false, reason: 'メールが届かない' }),
    pushMessage: async () => ({ ok: true }),
    notifyShop: async () => ({ sent: false, reason: '未連携' }),
    notifyOps: async (text) => { ops.push(text); return { ok: true }; },
    decrypt: (v) => v,
  });
  assert.ok(ops[0].includes('届けられませんでした'), '要連絡と分かる');
});

await check('院へのメールに、ライトプランへの変更手順（写真つきページと操作の順番）が入る', () => {
  const txt = quotanotice.buildMessage({ name: 'BORDER' }, { used: 191, limit: 200 }, 2);
  assert.ok(txt.includes('/line-plan') && txt.includes('アップグレード') && txt.includes('月額プラン'), '手順とページ');
  assert.ok(quotanotice.buildLineText({ used: 191, limit: 200 }, 2).includes('/line-plan'), 'LINE版にもページ');
});

await check('LINE未連携の院は数えず、何も送らない', async () => {
  const db = freshDb();
  db.prepare('UPDATE tenants SET line_channel_access_token=NULL WHERE id=?').run(TENANT);
  let called = 0;
  const r = await quotanotice.processQuotaNotices(db, {
    now: NOW,
    getQuota: async () => { called++; return { used: 197, limit: 200 }; },
    sendMail: async () => ({ ok: true }),
    pushMessage: async () => ({ ok: true }),
    decrypt: (v) => v,
  });
  assert.strictEqual(called, 0, '通数の問い合わせもしない');
  assert.strictEqual(r.notified.length, 0, '何も送らない');
  assert.strictEqual(r.skipped, 1, '対象外として数える');
});

console.log('— ステップ配信 —');

function mkCampaign(db, { media, active, msgs, audienceTag }) {
  const c = steps.createCampaign(db, TENANT, { name: 'シナリオ', media: media || null, audienceTag: audienceTag || null, active: active !== false });
  steps.setSteps(db, TENANT, c.id, msgs || [{ delay_minutes: 0, text: 'hello' }]);
  return c;
}

// 24) enroll（全員向け）＋重複登録しない
  await check('step: 全員向けに登録、同一友だちは重複しない', () => {
  const db = freshDb();
  mkCampaign(db, { msgs: [{ delay_minutes: 0, text: 'A' }, { delay_minutes: 1440, text: 'B' }] });
  assert.strictEqual(steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Ux', media: null }), 1);
  assert.strictEqual(steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Ux', media: null }), 0, '重複登録しない');
  const enr = db.prepare("SELECT * FROM step_enrollments WHERE line_user_id='Ux'").get();
  assert.strictEqual(enr.status, 'active');
  assert.strictEqual(enr.next_position, 1);
});

// 25) 流入経路（媒体）別の出し分け
  await check('step: media空は全員、media指定は一致媒体のみ登録', () => {
  const db = freshDb();
  const all = mkCampaign(db, { media: null });
  const meta = mkCampaign(db, { media: 'meta' });
  // 友だち追加（media無し）→ allのみ
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uy', media: null });
  let rows = db.prepare("SELECT campaign_id FROM step_enrollments WHERE line_user_id='Uy'").all();
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].campaign_id, all.id);
  // claim一致（media=meta）→ metaを追加
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uy', media: 'meta' });
  rows = db.prepare("SELECT campaign_id FROM step_enrollments WHERE line_user_id='Uy'").all();
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.some((r) => r.campaign_id === meta.id));
});

// 26) スケジューラ：順番に配信して完了する
  await check('step: due処理で順に配信し、最後はdoneになる', async () => {
  const db = freshDb();
  mkCampaign(db, { msgs: [{ delay_minutes: 0, text: '1通目' }, { delay_minutes: 60, text: '2通目' }] });
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uz', media: null });
  const sent = [];
  const sender = async (token, to, text) => { sent.push(text); return { ok: true, http_status: 200 }; };
  const future = Date.now() + 10 * 24 * 3600 * 1000;
  await steps.processDueSteps(db, { now: future, sender });
  await steps.processDueSteps(db, { now: future, sender });
  const r3 = await steps.processDueSteps(db, { now: future, sender });
  assert.deepStrictEqual(sent, ['1通目', '2通目']);
  assert.strictEqual(db.prepare("SELECT status FROM step_enrollments WHERE line_user_id='Uz'").get().status, 'done');
  assert.strictEqual(r3.due, 0, '完了後は配信対象なし');
});

// 27) 友だち解除で配信停止
  await check('step: stopEnrollmentsで停止し、以後配信されない', async () => {
  const db = freshDb();
  mkCampaign(db, { msgs: [{ delay_minutes: 0, text: 'x' }] });
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uw', media: null });
  assert.strictEqual(steps.stopEnrollments(db, TENANT, 'Uw'), 1);
  const sent = [];
  await steps.processDueSteps(db, { now: Date.now() + 86400000, sender: async (t, to, x) => { sent.push(x); return { ok: true }; } });
  assert.strictEqual(sent.length, 0, '停止後は送られない');
  assert.strictEqual(db.prepare("SELECT status FROM step_enrollments WHERE line_user_id='Uw'").get().status, 'stopped');
});

// 28) 無効キャンペーンには登録しない
  await check('step: 無効(active=0)キャンペーンには登録されない', () => {
  const db = freshDb();
  mkCampaign(db, { active: false });
  assert.strictEqual(steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uv', media: null }), 0);
});

console.log('— 友だち管理 / 配信 / 自動応答 —');

// 29) 友だち: 登録/重複なし/流入経路/ブロック/セグメント
  await check('friends: 登録・流入経路・ブロック・セグメント解決', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'F1' });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'F1' }); // 再追加でも1件
  friends.setSource(db, { tenantId: TENANT, lineUserId: 'F1', media: 'meta', linkId: 'lnk_test' });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'F2' });
  const f1 = db.prepare("SELECT id FROM friends WHERE line_user_id='F1'").get().id;
  friends.setTags(db, TENANT, f1, '来院済');

  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'all').sort(), ['F1', 'F2']);
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'media', 'meta'), ['F1']);
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'matched'), ['F1']);
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'tag', '来院済'), ['F1']);

  friends.markBlocked(db, TENANT, 'F2');
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'all'), ['F1'], 'ブロックは配信対象外');
  const c = friends.counts(db, TENANT);
  assert.strictEqual(c.total, 2); assert.strictEqual(c.active, 1); assert.strictEqual(c.blocked, 1); assert.strictEqual(c.attributed, 1);
});

// 30) 一斉配信: セグメント解決して件数どおり送る
  await check('broadcast: 媒体セグメントへ配信し件数を記録', async () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'B1' }); friends.setSource(db, { tenantId: TENANT, lineUserId: 'B1', media: 'meta' });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'B2' });
  const b = broadcast.createBroadcast(db, TENANT, { text: 'hi', audience_type: 'media', audience_value: 'meta' });
  assert.strictEqual(b.status, 'draft');
  const sent = [];
  const sender = async (t, ids, text) => { sent.push(...ids); return { ok: true, http_status: 200 }; };
  const r = await broadcast.sendBroadcast(db, TENANT, b.id, { sender });
  assert.strictEqual(r.recipients, 1); assert.strictEqual(r.sent, 1);
  assert.deepStrictEqual(sent, ['B1'], 'meta流入のB1のみ');
  assert.strictEqual(broadcast.getBroadcast(db, TENANT, b.id).status, 'sent');
});

// 31) 予約配信: 時刻が来たら送る
  await check('broadcast: 予約配信は時刻到達で送信', async () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'S1' });
  const b = broadcast.createBroadcast(db, TENANT, { text: 'x', audience_type: 'all', scheduled_at: Date.now() + 3600000 });
  assert.strictEqual(b.status, 'scheduled');
  const sent = [];
  const sender = async (t, ids, x) => { sent.push(...ids); return { ok: true }; };
  let r = await broadcast.processScheduledBroadcasts(db, { now: Date.now(), sender });
  assert.strictEqual(r.processed, 0, 'まだ時刻前');
  r = await broadcast.processScheduledBroadcasts(db, { now: Date.now() + 2 * 3600000, sender });
  assert.strictEqual(r.processed, 1);
  assert.deepStrictEqual(sent, ['S1']);
  assert.strictEqual(broadcast.getBroadcast(db, TENANT, b.id).status, 'sent');
});

// 32) 自動応答: 含む/完全一致/無効
  await check('autoreply: キーワード一致で返信文を返す', () => {
  const db = freshDb();
  autoreply.createRule(db, TENANT, { keyword: '予約', match_type: 'contains', reply_text: '予約はこちら' });
  autoreply.createRule(db, TENANT, { keyword: '営業時間', match_type: 'exact', reply_text: '10-19時' });
  autoreply.createRule(db, TENANT, { keyword: 'クーポン', match_type: 'contains', reply_text: 'x', active: false });
  assert.strictEqual(autoreply.findReply(db, TENANT, '予約したいです'), '予約はこちら');
  assert.strictEqual(autoreply.findReply(db, TENANT, '営業時間'), '10-19時');
  assert.strictEqual(autoreply.findReply(db, TENANT, '営業時間は？'), null, '完全一致は部分では返さない');
  assert.strictEqual(autoreply.findReply(db, TENANT, 'クーポンください'), null, '無効ルールは返さない');
  assert.strictEqual(autoreply.findReply(db, TENANT, 'こんにちは'), null);
});

  await check('autoreply: 完全一致の言葉で目印を付ける（含む・他店・友だち以外には付けない）', () => {
  const db = freshDb();
  const friendsMod = require('../src/friends');
  friendsMod.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uvisit1' });
  const exact = autoreply.createRule(db, TENANT, { keyword: '来店しました', match_type: 'exact', reply_text: 'ありがとうございます', add_tag: ' 来店済み,\n' });
  assert.strictEqual(exact.add_tag, '来店済み', 'カンマ・改行は外す');
  const loose = autoreply.createRule(db, TENANT, { keyword: '相談', match_type: 'contains', reply_text: 'どうぞ', add_tag: '相談' });
  const tagsOf = (u) => db.prepare('SELECT tags FROM friends WHERE tenant_id=? AND line_user_id=?').get(TENANT, u).tags || '';
  assert.strictEqual(autoreply.applyTag(db, TENANT, 'Uvisit1', autoreply.findRule(db, TENANT, '来店しました', 'Uvisit1')), true);
  assert.ok(tagsOf('Uvisit1').split(',').includes('来店済み'));
  assert.strictEqual(autoreply.applyTag(db, TENANT, 'Uvisit1', exact), false, '2回目は付け直さない');
  assert.strictEqual(autoreply.applyTag(db, TENANT, 'Uvisit1', loose), false, '含むのルールでは付けない');
  assert.ok(!tagsOf('Uvisit1').includes('相談'));
  assert.strictEqual(autoreply.applyTag(db, TENANT, 'Unobody', exact), false, '友だちの記録が無ければ何もしない');
  assert.strictEqual(autoreply.applyTag(db, 'tnt_other', 'Uvisit1', exact), false, '他店の友だちには付けない');
});


  await check('時間枠の予約: 曜日別の枠・自動の満席・お店の停止・確定・変更・取り消し・他店は触れない', async () => {
  const db = freshDb();
  const slots = require('../src/slots'); const bd = require('../src/businessdays'); const rsv = require('../src/reservations');
  const { createApp } = require('../src/app');
  assert.deepStrictEqual(slots.parseHours('月火 9:00 10:00 / 土 9:00'), { 1: ['9:00', '10:00'], 2: ['9:00', '10:00'], 6: ['9:00'] });
  const n0 = slots.normalizeSlot({ options: ['月 9:00 25:00 9:00 <b>'] }); assert.deepStrictEqual(n0.hours, { 1: ['9:00'] }, '時刻でない物は捨てる');
  const hours = {}; for (let d = 1; d <= 6; d++) if (d !== 3) hours[d] = d === 6 ? ['9:00', '12:00'] : ['9:00', '19:00'];
  const f = forms.createForm(db, TENANT, { name: 'yoyaku', title: 'ご予約', fields: [{ label: 'お名前', type: 'text', required: true }, { label: 'ご希望の日時', type: 'slot', required: true, hours }] });
  const F = () => ({ ...forms.getForm(db, TENANT, f.id), closed_dates: db.prepare('SELECT closed_dates c FROM tenants WHERE id=?').get(TENANT).c });
  const field = slots.slotField(F().fields); const days = slots.openDays(db, F(), field);
  assert.ok(days.length > 20 && days.every((d) => !/（[日水]）/.test(d.label)), '水・日は出さない');
  assert.deepStrictEqual(days.find((d) => /（土）/.test(d.label)).times.map((t) => t.time), ['9:00', '12:00'], '土曜は別の時間');
  const U = (u) => signToken(require('../src/config').secret, { t: TENANT, u, iat: Date.now() });
  const D = days[0]; const v = `${D.label} 9:00`;
  const put = (u, val, name = u) => forms.submitAnswer(db, F(), { q0: name, q1: val }, u ? U(u) : null);
  assert.throws(() => put(null, v, '山田'), /LINEのトーク/, 'LINEのお相手が分からない送信は受けない');
  assert.throws(() => put('Ua', `${D.label} 3:00`), /選べない日時/); assert.throws(() => put('Ua', ''), /必須/);
  const a = put('Ua', v); assert.strictEqual(put('Ua', v).duplicate, true, '二度押しは満席の知らせではなく、前の受付を返す');
  assert.throws(() => put('Ub', v), /満席/, '埋まった枠は自動で満席');
  slots.setBlock(db, F(), { ymd: D.ymd, time: '19:00', close: true }); assert.throws(() => put('Ub', `${D.label} 19:00`), /満席/, 'お店が止めた枠');
  slots.setBlock(db, F(), { ymd: days[1].ymd, time: '*', close: true }); assert.throws(() => put('Ub', `${days[1].label} 9:00`), /満席/, 'その日を全部止める');
  put('Ua', `${days[2].label} 9:00`); put('Ua', `${days[3].label} 9:00`); assert.throws(() => put('Ua', `${days[4].label} 9:00`), /3件まで/);
  assert.throws(() => rsv.applyEdit(db, TENANT, f.id, a.answer_id, { q0: 'Ua', q1: `${days[2].label} 9:00` }), /満席/, '変更でも満席の枠へは移せない');
  assert.strictEqual(rsv.applyEdit(db, TENANT, f.id, a.answer_id, { q0: 'Ua', q1: `${days[5].label} 9:00` }).row.slotYmd, days[5].ymd);
  const b = put('Ub', v); assert.ok(b.answer_id, '移して空いた枠は、ほかの方が取れる');
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', closed_dates=? WHERE id=?").run(JSON.stringify([]), TENANT);
  const line = require('../src/line'); const saved = line.pushMessage; const sent = [];
  line.pushMessage = async (tk, uid, text) => { sent.push({ uid, text }); return { ok: true }; };
  const server = createApp(db).listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`; const tok = rsv.ensureStaffToken(db, TENANT);
    const S = `${base}/staff/${tok}/forms/${f.id}`; const form = (o) => ({ method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', cookie: ck }, body: new URLSearchParams(o).toString() });
    let ck = ''; await fetch(`${S}/slots`, form({ ymd: days[6].ymd, time: '9:00', close: '1' }));
    assert.strictEqual(slots.openDays(db, F(), field)[6].times[0].blocked, false, '登録していない端末からは変えられない');
    ck = (await fetch(`${base}/staff/${tok}/device`, form({ name: '受付' }))).headers.get('set-cookie').split(';')[0];
    await fetch(`${S}/slots`, form({ ymd: days[6].ymd, time: '9:00', close: '1' })); assert.strictEqual(slots.openDays(db, F(), field)[6].times[0].blocked, true);
    sent.length = 0;
    await Promise.all([0, 1].map(() => fetch(`${S}/answers/${b.answer_id}/confirm`, form({}))));
    const rem = () => db.prepare("SELECT base_date d, base_time t FROM reminder_enrollments WHERE answer_id=? AND status='active'").all(b.answer_id);
    assert.deepStrictEqual(rem(), [{ d: D.ymd, t: '09:00' }], '確定で前日のお知らせが入る');
    assert.strictEqual(sent.length, 1, '確定の知らせは1通だけ'); assert.ok(sent[0].uid === 'Ub' && sent[0].text.includes(v));
    await fetch(`${S}/answers/${b.answer_id}/cancel`, form({ notify: '1' })); assert.ok(/キャンセル/.test(sent[1].text) && !/受け取り/.test(sent[1].text));
    assert.strictEqual(rem().length, 0, 'キャンセルで前日のお知らせが止まる');
    { // 当日に確定しても「明日は」は送らない・変更で日時が移る
      const reminders = require('../src/reminders'); const o = db.prepare("SELECT id, slot_ymd y FROM form_answers WHERE line_user_id='Ua' AND slot_ymd=?").get(days[3].ymd);
      db.prepare('UPDATE form_answers SET confirmed_at=1 WHERE id=?').run(o.id); const [y, m, d] = o.y.split('-').map(Number); const at = new Date(y, m - 1, d, 8).getTime();
      const got = []; const sender = async (t, u, x) => { got.push(x); return { ok: true }; };
      reminders.syncForAnswer(db, TENANT, o.id, at); await reminders.processDueReminders(db, { now: new Date(at), sender }); assert.strictEqual(got.length, 0);
      reminders.syncForAnswer(db, TENANT, o.id); await reminders.processDueReminders(db, { now: new Date(y, m - 1, d - 1, 18, 1), sender }); assert.strictEqual(got.length, 1);
    }
    put('Uc', v, '<img src=x>'); await fetch(`${S}/answers/${b.answer_id}/uncancel`, form({}));
    assert.ok(db.prepare('SELECT cancelled_at c FROM form_answers WHERE id=?').get(b.answer_id).c, '埋まった枠へは戻せない');
    const html = await (await fetch(S, { headers: { cookie: ck } })).text();
    assert.ok(html.includes('空き枠') && !html.includes('代済') && !html.includes('<img src=x>') && html.includes('&lt;img'), 'お店の画面・入力は文字として出す');
    assert.strictEqual((await fetch(`${base}/staff/wrong/forms/${f.id}/slots`, form({ ymd: D.ymd, time: '9:00' }))).status, 404);
    db.prepare("INSERT INTO tenants (id, name, email, password_hash, webhook_token, staff_token, created_at) SELECT 'tnt_x','x','x@example.com',password_hash,'whx','stfx',created_at FROM tenants WHERE id=?").run(TENANT);
    ck = (await fetch(`${base}/staff/stfx/device`, form({ name: '他店' }))).headers.get('set-cookie').split(';')[0];
    assert.strictEqual((await fetch(`${base}/staff/stfx/forms/${f.id}/answers/${a.answer_id}/confirm`, form({}))).status, 404, '他店の鍵では確定できない');
    assert.strictEqual((await fetch(`${base}/staff/stfx/forms/${f.id}/slots`, form({ ymd: D.ymd, time: '9:00', close: '' }))).status, 404, '他店の鍵では枠を変えられない');
    const pub = await (await fetch(`${base}/f/${f.id}`)).text(); assert.ok(pub.includes('リンクから開いて'));
    assert.ok(!(await (await fetch(`${base}/f/${f.id}?u=${encodeURIComponent(U('Ub'))}`)).text()).includes('リンクから開いて'));
  } finally { server.close(); line.pushMessage = saved; }
});

  await check('計測リンク: 入口の目印を付け、その目印向けの配信を1回だけ始める（計測だけの店は始めない・他店の入口では付けない）', () => {
  const db = freshDb();
  const friendsMod = require('../src/friends');
  for (const u of ['Ulink1', 'Ulink2', 'Ulink3']) friendsMod.upsertFollow(db, { tenantId: TENANT, lineUserId: u });
  db.prepare("INSERT INTO links (id, tenant_id, name, oa_add_url, media, add_tag, created_at) VALUES ('lnk_tag', ?, '産後のページ', 'https://lin.ee/x', 'web', '興味：産後', ?)").run(TENANT, Date.now());
  const link = db.prepare("SELECT * FROM links WHERE id='lnk_tag'").get();
  const c = steps.createCampaign(db, TENANT, { name: '産後', audienceTag: '興味：産後', active: true });
  steps.setSteps(db, TENANT, c.id, [{ delay_minutes: 1440, text: 'a' }]);
  const tagsOf = (u) => db.prepare('SELECT tags FROM friends WHERE tenant_id=? AND line_user_id=?').get(TENANT, u).tags || '';
  const enr = (u) => db.prepare('SELECT COUNT(*) n FROM step_enrollments WHERE tenant_id=? AND line_user_id=?').get(TENANT, u).n;
  assert.strictEqual(friendsMod.applyLinkTag(db, { tenantId: TENANT, lineUserId: 'Ulink1', link }), true);
  assert.strictEqual(tagsOf('Ulink1'), '興味：産後'); assert.strictEqual(enr('Ulink1'), 1);
  assert.strictEqual(friendsMod.applyLinkTag(db, { tenantId: TENANT, lineUserId: 'Ulink1', link }), false, '2回目は付け直さない');
  assert.strictEqual(steps.enrollByTag(db, { tenantId: TENANT, lineUserId: 'Ulink1', tag: '興味：産後' }), 0, '同じ質問のボタンを押しても配信は重ならない');
  assert.strictEqual(friendsMod.applyLinkTag(db, { tenantId: TENANT, lineUserId: 'Ulink2', link, enroll: false }), true);
  assert.strictEqual(enr('Ulink2'), 0, '計測だけの店では配信を始めない');
  assert.strictEqual(friendsMod.applyLinkTag(db, { tenantId: TENANT, lineUserId: 'Ulink3', link: { ...link, tenant_id: 'tnt_other' } }), false);
  assert.strictEqual(friendsMod.applyLinkTag(db, { tenantId: TENANT, lineUserId: 'Ulink3', link: { ...link, add_tag: null } }), false);
  assert.strictEqual(tagsOf('Ulink3'), '');
});

console.log('— リッチメニュー —');

// 33) テンプレのセルがサイズ内に収まる
  await check('richmenu: 全テンプレのセルがサイズ内', () => {
  for (const t of richmenu.templatesForClient()) {
    for (const c of t.cells) {
      assert.ok(c.x >= 0 && c.y >= 0 && c.x + c.w <= t.size.width && c.y + c.h <= t.size.height, 'cell out of bounds in ' + t.key);
    }
  }
});

// 34) buildAreas: アクション設定セルのみareas化、URLはスキーム補完
  await check('richmenu: buildAreasはアクション設定セルのみ・URL補完', () => {
  const areas = richmenu.buildAreas('full-2col', [
    { label: '予約', action_type: 'uri', action_value: 'lin.ee/abc' },
    { action_type: 'message', action_value: 'メニューを見る' },
  ]);
  assert.strictEqual(areas.length, 2);
  assert.strictEqual(areas[0].action.type, 'uri');
  assert.strictEqual(areas[0].action.uri, 'https://lin.ee/abc', 'スキーム補完');
  assert.strictEqual(areas[1].action.type, 'message');
  assert.strictEqual(areas[1].action.text, 'メニューを見る');
});

// 35) buildAreas: 空アクションは除外 / 不正テンプレはnull
  await check('richmenu: 空セル除外・不正テンプレはnull', () => {
  const areas = richmenu.buildAreas('full-2col', [{ action_type: 'uri', action_value: '' }, { action_type: 'uri', action_value: 'example.com' }]);
  assert.strictEqual(areas.length, 1, '空は除外');
  assert.strictEqual(richmenu.buildAreas('no-such', []), null);
});

console.log('— 業種別プリセット —');

// 36) プリセット定義の妥当性（リッチメニューのテンプレが実在・ステップ/応答あり）
  await check('presets: 各業種にステップ/応答/有効なリッチメニュー定義', () => {
  const list = presets.listPresets();
  assert.ok(list.length >= 3);
  const tplKeys = richmenu.templatesForClient().map((t) => t.key);
  for (const p of list) {
    assert.ok(p.stepCampaign && p.stepCampaign.messages.length >= 1, p.key + ' steps');
    assert.ok(p.autoreplies && p.autoreplies.length >= 1, p.key + ' autoreplies');
    assert.ok(tplKeys.includes(p.richMenu.template), p.key + ' richmenu template実在');
  }
});

// 37) 適用でステップ配信＋自動応答が作成される
  await check('presets: 適用でステップ配信と自動応答が作成される', () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const r = presets.applyPreset(db, tenant, 'seitai');
  assert.ok(r.ok);
  assert.ok(r.campaign, '新規向けキャンペーン作成');
  assert.ok(r.campaignReturning, '再来向けキャンペーン作成');
  assert.ok(r.autoreplies >= 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM step_campaigns WHERE tenant_id=?').get(TENANT).n, 2);
  // 会話ボットの 新規/既存 タグと連動していること
  const tags = db.prepare('SELECT audience_tag FROM step_campaigns WHERE tenant_id=? ORDER BY audience_tag').all(TENANT).map((x) => x.audience_tag);
  assert.deepStrictEqual(tags, ['新規', '既存'].sort());
  assert.ok(db.prepare('SELECT COUNT(*) n FROM step_messages').get().n >= 1);
  assert.ok(db.prepare('SELECT COUNT(*) n FROM autoreplies WHERE tenant_id=?').get(TENANT).n >= 1);
});

// 業種ごとの例文（入力欄の「例）」）
  await check('examples: どの業種も全キーがそろう・絵文字なし・知らない業種は「そのほか」', () => {
  const examples = require('../src/examples');
  const EMOJI_EX = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const it of examples.listIndustries()) {
    const ex = examples.examplesFor(it.key);
    for (const k of examples.KEYS) assert.ok(ex[k] && ex[k].length > 3, it.key + '.' + k);
    assert.ok(!EMOJI_EX.test(JSON.stringify(ex)), it.key + ' に絵文字');
  }
  assert.deepStrictEqual(examples.examplesFor('zzz'), examples.examplesFor('other'));
  assert.deepStrictEqual(examples.examplesFor(null), examples.LEGACY);
  assert.deepStrictEqual(examples.examplesFor(''), examples.LEGACY);
  assert.ok(/肩こり/.test(examples.LEGACY.broadcast_text), '未設定は今までの文');
  assert.ok(/ダンサー/.test(examples.examplesFor('nightlife').broadcast_text));
  assert.ok(!/肩こり|施術|来院/.test(JSON.stringify(examples.examplesFor('nightlife'))), '整体の言葉が混ざっている');
  assert.strictEqual(examples.listIndustries().slice(-1)[0].key, 'other');
});
  await check('examples: 設定に業種を保存すると、その業種の例文が返る', () => {
  const db = freshDb();
  const tenantmod2 = require('../src/tenant');
  let t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  let pub = tenantmod2.publicSettings(t);
  assert.strictEqual(pub.industry, ''); assert.strictEqual(pub.industry_set, false);
  assert.deepStrictEqual(pub.examples, require('../src/examples').LEGACY);
  tenantmod2.updateTenantSettings(db, TENANT, { industry: 'nightlife' });
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT); pub = tenantmod2.publicSettings(t);
  assert.strictEqual(pub.industry, 'nightlife'); assert.ok(/ダンサー/.test(pub.examples.broadcast_text));
  tenantmod2.updateTenantSettings(db, TENANT, { industry: '<script>' });
  assert.strictEqual(db.prepare('SELECT industry FROM tenants WHERE id=?').get(TENANT).industry, 'other');
  tenantmod2.updateTenantSettings(db, TENANT, { name: 'x' });
  assert.strictEqual(db.prepare('SELECT industry FROM tenants WHERE id=?').get(TENANT).industry, 'other');
  tenantmod2.updateTenantSettings(db, TENANT, { industry: '' });
  assert.strictEqual(db.prepare('SELECT industry FROM tenants WHERE id=?').get(TENANT).industry, null);
});
  await check('examples: 画面の data-ex は、用意したキーだけを使っている', () => {
  const examples = require('../src/examples');
  const fs2 = require('fs'), path2 = require('path');
  const htmlSrc = fs2.readFileSync(path2.join(__dirname, '..', 'public', 'app.html'), 'utf8') + fs2.readFileSync(path2.join(__dirname, '..', 'public', 'assets', 'app.js'), 'utf8');
  const used = new Set(); let m; const re = /data-ex(?:="|': ')(\w+)/g;
  while ((m = re.exec(htmlSrc))) used.add(m[1]);
  assert.ok(used.size >= 8, 'data-ex が少ない: ' + used.size);
  for (const k of used) assert.ok(examples.KEYS.includes(k), '知らないキー: ' + k);
  const esc = (t) => t.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
  for (const k of ['broadcast_text', 'ticket_name', 'form_name', 'birthday_text']) assert.ok(htmlSrc.includes('data-ex="' + k + '" placeholder="' + esc(examples.LEGACY[k]) + '"'), '最初の文が今までと違う: ' + k);
});

// 38) 適用範囲の切り替え（応答のみ）
  await check('presets: applyAutoreplies=falseならステップのみ', () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  presets.applyPreset(db, tenant, 'pilates', { applyAutoreplies: false });
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM autoreplies WHERE tenant_id=?').get(TENANT).n, 0);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM step_campaigns WHERE tenant_id=?').get(TENANT).n, 2);
});

console.log('— Lステップ相当機能（プロプラン） —');

// L1) プラン制限: light は制限あり / pro・operator は無制限
  await check('planLimits: ライトは制限・プロと運営は無制限', () => {
  const light = billing.planLimits({ plan: 'light', role: 'tenant' });
  assert.strictEqual(light.maxStepCampaigns, 2);
  assert.strictEqual(light.maxLinks, 3);
  assert.strictEqual(light.bot, false);
  assert.strictEqual(light.metaCv, false);
  const pro = billing.planLimits({ plan: 'pro', role: 'tenant' });
  assert.strictEqual(pro.maxLinks, null);
  assert.strictEqual(pro.bot, true);
  const op = billing.planLimits({ plan: 'light', role: 'operator' });
  assert.strictEqual(op.key, 'pro', '運営は常にプロ相当');
});

// L2) 差し込み変数: {name}/{form}/{url} の展開
  await check('templating: 差し込み変数の展開と判定', () => {
  assert.strictEqual(templating.hasPersonalization('こんにちは'), false);
  assert.strictEqual(templating.hasPersonalization('{name}さん'), true);
  const out = templating.renderMessage('{name}さん {form:frm_1} {url:turl_2}',
    { tenantId: TENANT, lineUserId: 'U1', displayName: '田中' });
  assert.ok(out.startsWith('田中さん '), '名前差し込み: ' + out);
  assert.ok(out.includes('/f/frm_1?u='), 'フォームURL: ' + out);
  assert.ok(out.includes('/r/turl_2?u='), '計測URL: ' + out);
  const anon = templating.renderMessage('{name}さん', { tenantId: TENANT, lineUserId: 'U1', displayName: null });
  assert.strictEqual(anon, 'お客様さん', '名前未取得はお客様');
});

// L3) 受信箱: 保存・スレッド・未読・既読化
  await check('inbox: 受信保存→スレッド集計→既読化', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'U1', displayName: '山田' });
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U1', direction: 'in', text: '予約したい' });
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U1', direction: 'out', text: 'こちらからどうぞ' });
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U1', direction: 'in', text: '明日空いてますか' });
  const threads = inbox.listThreads(db, TENANT);
  assert.strictEqual(threads.length, 1);
  assert.strictEqual(threads[0].unread, 2, '未読は受信2件');
  assert.strictEqual(threads[0].last_text, '明日空いてますか');
  assert.strictEqual(inbox.unreadCount(db, TENANT), 2);
  inbox.markRead(db, TENANT, 'U1');
  assert.strictEqual(inbox.unreadCount(db, TENANT), 0);
  assert.strictEqual(inbox.listMessages(db, TENANT, 'U1').length, 3);
});

// L4) リマインダ: 基準日オフセットで送信・重複なし・完了
  await check('reminders: 基準日オフセット配信・二重送信なし・完了', async () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'R1', displayName: '佐藤' });
  const c = reminders.createCampaign(db, TENANT, { name: '予約リマインド' });
  reminders.setSteps(db, TENANT, c.id, [
    { offset_days: -1, send_hour: 9, text: '{name}さん、明日ご予約です' },
    { offset_days: 0, send_hour: 8, text: '本日お待ちしています' },
  ]);
  // 基準日=「明日」→ 前日(今日)9時のステップのみdue
  const base = new Date(Date.now() + 86400000);
  const baseStr = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
  const r = reminders.enroll(db, TENANT, c.id, 'R1', baseStr);
  assert.ok(r.ok);
  const sent = [];
  const sender = async (t, uid, text) => { sent.push({ uid, text }); return { ok: true, http_status: 200 }; };
  const today = new Date(); today.setHours(10, 0, 0, 0); // 今日の10時（9時のステップはdue）
  await reminders.processDueReminders(db, { now: today, sender });
  assert.strictEqual(sent.length, 1, '前日分のみ送信');
  assert.ok(sent[0].text.includes('佐藤さん'), '名前差し込み: ' + sent[0].text);
  await reminders.processDueReminders(db, { now: today, sender });
  assert.strictEqual(sent.length, 1, '再実行しても二重送信しない');
  // 当日8時以降 → 2通目送信 → enrollment done
  const tomorrow = new Date(Date.now() + 86400000); tomorrow.setHours(8, 30, 0, 0);
  await reminders.processDueReminders(db, { now: tomorrow, sender });
  assert.strictEqual(sent.length, 2);
  const e = db.prepare('SELECT status FROM reminder_enrollments WHERE campaign_id = ?').get(c.id);
  assert.strictEqual(e.status, 'done', '全ステップ送信で完了');
});

// L5) 回答フォーム: 作成→署名付き回答→タグ付与＋スコア加点
  await check('forms: 回答の保存・友だち特定・タグ付与・スコア加点', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'U9' });
  const f = forms.createForm(db, TENANT, {
    name: '事前問診', fields: [
      { label: 'お名前', type: 'text', required: true },
      { label: '症状', type: 'radio', options: ['腰痛', '肩こり'] },
    ], tag: '問診済',
  });
  assert.ok(f.id);
  const token = templating.userToken(TENANT, 'U9');
  const r = forms.submitAnswer(db, forms.getForm(db, TENANT, f.id), { q0: '山本', q1: '腰痛' }, token);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.line_user_id, 'U9', '署名トークンで友だち特定');
  const ans = forms.listAnswers(db, TENANT, f.id);
  assert.strictEqual(ans.length, 1);
  assert.strictEqual(ans[0].answers['お名前'], '山本');
  const friend = db.prepare("SELECT tags, score FROM friends WHERE line_user_id='U9'").get();
  assert.ok((friend.tags || '').includes('問診済'), 'タグ付与');
  assert.strictEqual(friend.score, 5, 'フォーム回答は+5点');
  // 必須未入力はエラー
  assert.throws(() => forms.submitAnswer(db, forms.getForm(db, TENANT, f.id), { q0: '' }, null));
});

// L6) URLクリック計測: 記録・友だち特定・スコア加点
  await check('trackurl: クリック記録・友だち特定・リダイレクト先', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'U5' });
  const u = trackurl.createUrl(db, TENANT, { name: '予約ページ', destUrl: 'https://example.com/booking' });
  assert.ok(u.id);
  assert.ok(trackurl.createUrl(db, TENANT, { name: 'x', destUrl: 'ftp://bad' }).error, '不正URLは拒否');
  const dest1 = trackurl.recordClick(db, u.id, null); // 匿名クリック
  assert.strictEqual(dest1, 'https://example.com/booking');
  const dest2 = trackurl.recordClick(db, u.id, templating.userToken(TENANT, 'U5')); // 友だち特定クリック
  assert.strictEqual(dest2, 'https://example.com/booking');
  const list = trackurl.listUrls(db, TENANT);
  assert.strictEqual(list[0].clicks, 2);
  assert.strictEqual(list[0].unique_friends, 1);
  const friend = db.prepare("SELECT score FROM friends WHERE line_user_id='U5'").get();
  assert.strictEqual(friend.score, 3, 'リンクタップは+3点');
  assert.strictEqual(trackurl.recordClick(db, 'turl_nothere', null), null);
});

// L7) 友だち: メモ・カスタム項目・CSVエクスポート
  await check('friends: メモ/カスタム項目/CSVエクスポート', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'U7', displayName: '鈴木' });
  const id = db.prepare("SELECT id FROM friends WHERE line_user_id='U7'").get().id;
  assert.strictEqual(friends.setMemo(db, TENANT, id, '腰痛で週1通院'), 1);
  assert.strictEqual(friends.setFields(db, TENANT, id, { 担当: '三上', 紹介元: '佐藤様' }), 1);
  const row = friends.listFriends(db, TENANT)[0];
  assert.strictEqual(row.memo, '腰痛で週1通院');
  const csv = friends.exportCsv(db, TENANT);
  assert.ok(csv.includes('鈴木'), 'CSVに名前');
  assert.ok(csv.includes('表示名'), 'ヘッダー行');
});

// L8) 一斉配信: 差し込みありは個別push・なしはmulticast
  await check('broadcast: 差し込み変数ありは個別pushに切替', async () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'P1', displayName: '高橋' });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'P2' });
  const b = broadcast.createBroadcast(db, TENANT, { text: '{name}さんへお知らせ', audience_type: 'all' });
  const pushed = []; const multicasted = [];
  const r = await broadcast.sendBroadcast(db, TENANT, b.id, {
    sender: async (t, ids) => { multicasted.push(...ids); return { ok: true }; },
    pushSender: async (t, uid, msgs) => { pushed.push({ uid, text: msgs[0].text }); return { ok: true }; },
  });
  assert.strictEqual(r.sent, 2);
  assert.strictEqual(multicasted.length, 0, 'multicastは使わない');
  assert.strictEqual(pushed.length, 2);
  const p1 = pushed.find((p) => p.uid === 'P1');
  assert.ok(p1.text.startsWith('高橋さん'), '個別差し込み: ' + p1.text);
});

// L9) AI初期構築: HTML抽出・URL安全チェック・プラン正規化・反映
  await check('aisetup: HTML抽出とSSRF対策', () => {
  assert.strictEqual(aisetup.isSafeUrl('https://example.com/lp'), true);
  assert.strictEqual(aisetup.isSafeUrl('http://localhost:3000'), false, 'localhostは拒否');
  assert.strictEqual(aisetup.isSafeUrl('http://192.168.1.1/'), false, 'プライベートIPは拒否');
  assert.strictEqual(aisetup.isSafeUrl('ftp://example.com'), false);
  const html = `<html><head><title>けいろ整骨院｜岡山</title>
    <meta name="description" content="腰痛専門の整骨院です"></head>
    <body><script>bad()</script><h1>けいろ整骨院</h1><p>営業時間 9:00-19:00</p>
    <p>TEL: 086-123-4567</p><a href="/booking">ご予約はこちら</a></body></html>`;
  const site = aisetup.extractFromHtml(html, 'https://example.com/');
  assert.ok(site.title.includes('けいろ整骨院'));
  assert.strictEqual(site.description, '腰痛専門の整骨院です');
  assert.strictEqual(site.tel, '086-123-4567');
  assert.ok(!site.text.includes('bad()'), 'scriptは除去');
  assert.ok(site.links.some((l) => l.href === 'https://example.com/booking'), '相対リンクを絶対URL化');
});

  await check('aisetup: LLM応答の正規化と反映（スタブ）', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const fakeJson = JSON.stringify({
    shop_name: 'けいろ整骨院',
    summary: '腰痛専門の整骨院',
    greeting: '友だち追加ありがとうございます😊',
    steps: [
      { delay_minutes: 0, text: '友だち追加ありがとうございます😊' },
      { delay_minutes: 4320, text: 'その後いかがですか？' },
    ],
    autoreplies: [
      { keyword: '予約', match_type: 'contains', reply_text: 'こちらからどうぞ https://example.com/booking' },
      { keyword: '営業時間', match_type: 'contains', reply_text: '9:00-19:00です' },
    ],
    richmenu: { chat_bar_text: 'メニュー', cells: [
      { label: '予約する', type: 'uri', value: 'https://example.com/booking' },
      { label: '料金', type: 'message', value: '料金を知りたい' },
    ] },
    bot: { question_text: 'ご来院は初めてですか？', choices: [
      { label: '🔰初めて', tag: '新規', reply_text: 'ありがとうございます！' },
      { label: '🔁通院中', tag: '既存', reply_text: 'いつもありがとうございます！' },
    ] },
  });
  // LLMスタブ＋サイト取得スタブで analyze を通す（コードフェンス付き応答の剥がしも確認）
  const r = await aisetup.analyze('https://example.com/', {
    site: { title: 't', description: '', tel: null, text: 'dummy', links: [] },
    llm: async () => '```json\n' + fakeJson + '\n```',
  });
  assert.ok(r.plan, 'planが返る: ' + JSON.stringify(r).slice(0, 120));
  assert.strictEqual(r.plan.shop_name, 'けいろ整骨院');
  assert.strictEqual(r.plan.richmenu.cells.length, 2);

  const applied = aisetup.applyPlan(db, tenant, r.plan);
  assert.strictEqual(applied.ok, true);
  assert.strictEqual(applied.created.steps, 2);
  assert.strictEqual(applied.created.autoreplies, 2);
  assert.strictEqual(applied.created.bot, true);
  assert.strictEqual(applied.richmenu.cells[0].label, '予約する');
  // 実際にDBに入っている
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM step_campaigns WHERE tenant_id=?').get(TENANT).n, 1);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM autoreplies WHERE tenant_id=?').get(TENANT).n, 2);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM bot_flows WHERE tenant_id=?').get(TENANT).n, 1);
  assert.strictEqual(autoreply.findReply(db, TENANT, '予約したい'), 'こちらからどうぞ https://example.com/booking');
});

  await check('aisetup: AI返信案（スタブLLM・ガード条件）', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  // 会話なし → エラー
  let r = await aisetup.suggestReplies(db, tenant, 'U_none', { llm: async () => '{}' });
  assert.ok(r.error, '会話なしはエラー');
  // 最後が店側の発言 → エラー
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U_x', direction: 'in', text: '予約したい' });
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U_x', direction: 'out', text: '承知しました' });
  r = await aisetup.suggestReplies(db, tenant, 'U_x', { llm: async () => '{}' });
  assert.ok(r.error, '最後が店側発言はエラー');
  // 正常系: 自動応答の知識が渡り、3案が返る
  autoreply.createRule(db, TENANT, { keyword: '営業時間', match_type: 'contains', reply_text: '9-19時です' });
  inbox.saveMessage(db, { tenantId: TENANT, lineUserId: 'U_x', direction: 'in', text: '何時までやってますか？' });
  let capturedUser = '';
  r = await aisetup.suggestReplies(db, tenant, 'U_x', {
    llm: async (sys, user) => { capturedUser = user; return JSON.stringify({ suggestions: ['9-19時です！', '確認します', '本日のご都合は？'] }); },
  });
  assert.strictEqual(r.suggestions.length, 3);
  assert.ok(capturedUser.includes('営業時間: 9-19時です'), '自動応答が知識として渡る');
  assert.ok(capturedUser.includes('客: 何時までやってますか？'), '会話履歴が渡る');
});

// L10) 予約リマインド: 時刻付き登録・{date}/{time}差し込み・クイックキャンペーン
  await check('reminders: 日時付き登録と{date}/{time}差し込み', async () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'RQ1', displayName: '田村' });
  const camp = reminders.ensureQuickCampaign(db, TENANT);
  assert.strictEqual(camp.name, '予約リマインド（自動）');
  assert.strictEqual(camp.steps.length, 1);
  assert.strictEqual(camp.steps[0].offset_days, -1);
  assert.strictEqual(camp.steps[0].send_hour, 18);
  // 2回呼んでも増えない
  reminders.ensureQuickCampaign(db, TENANT);
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM reminder_campaigns WHERE tenant_id=?').get(TENANT).n, 1);

  // 明日15:30の予約 → 今日18時以降に「明日15時30分から」が届く
  const base = new Date(Date.now() + 86400000);
  const baseStr = `${base.getFullYear()}-${String(base.getMonth() + 1).padStart(2, '0')}-${String(base.getDate()).padStart(2, '0')}`;
  const r = reminders.enroll(db, TENANT, camp.id, 'RQ1', baseStr, '15:30');
  assert.ok(r.ok);
  const sent = [];
  const today = new Date(); today.setHours(19, 0, 0, 0);
  await reminders.processDueReminders(db, { now: today, sender: async (t, uid, text) => { sent.push(text); return { ok: true }; } });
  assert.strictEqual(sent.length, 1);
  assert.ok(sent[0].includes('田村さん'), '名前差し込み: ' + sent[0]);
  assert.ok(sent[0].includes('15時30分'), '時刻差し込み: ' + sent[0]);
  // formatBase単体
  assert.deepStrictEqual(reminders.formatBase('2026-07-20', '09:00'), { date: '7月20日', time: '9時' });
  assert.deepStrictEqual(reminders.formatBase('2026-07-20', null), { date: '7月20日', time: '' });
});

// L11) フォーム: チェックボックス（複数選択）
  await check('forms: チェックボックスは複数回答を「、」区切りで保存', () => {
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'UC1' });
  const f = forms.createForm(db, TENANT, {
    name: '問診', fields: [
      { label: '気になる箇所（複数可）', type: 'checkbox', options: ['腰', '肩', '首', '膝'], required: true },
    ],
  });
  const form = forms.getForm(db, TENANT, f.id);
  assert.ok(forms.renderPublicPage(form, 'テスト院').includes('type="checkbox"'), '公開ページにcheckbox');
  assert.ok(forms.renderPublicPage(form, 'テスト院').includes('複数選択できます'));
  // 複数選択（配列で届く）
  const r = forms.submitAnswer(db, form, { q0: ['腰', '首'] }, templating.userToken(TENANT, 'UC1'));
  assert.ok(r.ok);
  const ans = forms.listAnswers(db, TENANT, f.id)[0];
  assert.strictEqual(ans.answers['気になる箇所（複数可）'], '腰、首');
  // 単一選択（文字列で届く）もOK
  forms.submitAnswer(db, form, { q0: '肩' }, null);
  // 必須なのに未選択はエラー
  assert.throws(() => forms.submitAnswer(db, form, {}, null));
});

// L12) リッチメニューAI壁打ち: 提案の正規化・会話コンテキスト
  await check('aisetup: リッチメニュー壁打ち（スタブLLM・提案の正規化）', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  autoreply.createRule(db, TENANT, { keyword: '料金', match_type: 'contains', reply_text: '料金表はこちら' });
  let captured = '';
  const r = await aisetup.richmenuChat(db, tenant, [{ role: 'user', text: '予約を目立たせたい' }], { template: 'full-6' }, {
    llm: async (sys, user) => {
      captured = user;
      return JSON.stringify({
        reply: '予約を左上に置いた6分割はいかがでしょう。',
        menu: {
          template: 'full-6', theme: 'green', chat_bar_text: 'メニュー',
          cells: [
            { label: 'ご予約', type: 'uri', value: 'https://lin.ee/x' },
            { label: '料金', type: 'message', value: '料金' },
          ],
          image_prompt: '淡いグリーンの清潔感あるグラデーション',
        },
      });
    },
  });
  assert.ok(r.reply.includes('6分割'));
  assert.strictEqual(r.menu.template, 'full-6');
  assert.strictEqual(r.menu.cells.length, 6, 'テンプレのボタン数までパディング');
  assert.strictEqual(r.menu.cells[0].label, 'ご予約');
  assert.strictEqual(r.menu.cells[1].type, 'message');
  assert.ok(captured.includes('料金'), '自動応答キーワードがコンテキストに渡る');
  assert.ok(captured.includes('予約を目立たせたい'), '会話履歴が渡る');
  // 不正テンプレは既定にフォールバック
  const n = aisetup.normalizeMenuProposal({ template: 'bad', cells: [] });
  assert.strictEqual(n.template, 'full-6');
  // JSONで返らない場合は本文をそのまま返答扱い
  const r2 = await aisetup.richmenuChat(db, tenant, [], null, { llm: async () => 'どんな雰囲気がお好みですか？' });
  assert.strictEqual(r2.menu, null);
  assert.ok(r2.reply.includes('雰囲気'));
});

// L13) パスワード再設定: トークン検証・ワンタイム性・最低文字数
  await check('pwreset: 再設定トークンの検証とワンタイム失効', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET password_hash = ? WHERE id = ?").run(authmod.hashPassword('oldpassword1'), TENANT);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const url = pwreset.makeResetUrl(tenant);
  assert.ok(url.includes('/reset?t='));
  const token = decodeURIComponent(url.split('t=')[1]);
  // 正しいトークン → テナントが返る
  const t1 = pwreset.verifyResetToken(db, token);
  assert.strictEqual(t1.id, TENANT);
  // 改ざん → null
  assert.strictEqual(pwreset.verifyResetToken(db, token.slice(0, -3) + 'xxx'), null);
  // 短すぎるパスワードは拒否
  assert.strictEqual(pwreset.applyNewPassword(db, TENANT, 'short').ok, false);
  // 設定成功 → 旧トークンは失効（ワンタイム）
  assert.strictEqual(pwreset.applyNewPassword(db, TENANT, 'newpassword9').ok, true);
  assert.strictEqual(pwreset.verifyResetToken(db, token), null, 'パスワード変更後は失効');
  const t2 = db.prepare('SELECT password_hash FROM tenants WHERE id = ?').get(TENANT);
  assert.ok(authmod.verifyPassword('newpassword9', t2.password_hash));
});

console.log('— 署名 / トークン —');

// 10) claimトークンの署名検証（往復）
  await check('claimトークン: 正しい署名は検証成功', () => {
  const secret = 'test-secret';
  const t = signToken(secret, { fid: 'flw_x', uid: 'U123', iat: NOW });
  const p = verifyToken(secret, t);
  assert.ok(p);
  assert.strictEqual(p.fid, 'flw_x');
});

// 11) 改ざんされたトークンは拒否
  await check('claimトークン: 改ざん/別シークレットは拒否', () => {
  const t = signToken('secretA', { fid: 'flw_x', iat: NOW });
  assert.strictEqual(verifyToken('secretB', t), null, '別シークレットでは検証失敗');
  const tampered = t.slice(0, -2) + (t.endsWith('aa') ? 'bb' : 'aa');
  assert.strictEqual(verifyToken('secretA', tampered), null, '署名改ざんは検証失敗');
});

// 12) 失効トークン
  await check('claimトークン: maxAge超過で失効', () => {
  const secret = 's';
  const t = signToken(secret, { fid: 'f', iat: Date.now() - 10_000 * 1000 });
  assert.strictEqual(verifyToken(secret, t, 60), null);
});

// 13) LINE署名検証
  await check('LINE署名: 正しいHMAC-SHA256(base64)で検証成功、不一致は失敗', () => {
  const secret = 'line-channel-secret';
  const body = Buffer.from(JSON.stringify({ events: [{ type: 'follow' }] }), 'utf8');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64');
  assert.strictEqual(verifyLineSignature(secret, body, sig), true);
  assert.strictEqual(verifyLineSignature(secret, body, 'AAAA'), false);
  assert.strictEqual(verifyLineSignature(secret, Buffer.from('tampered'), sig), false);
});

  await check('マルチ店舗: createStore/切替認可条件/パスワード同期', () => {
  const db = freshDb();
  const owner = tenantmod.createTenant(db, { email: 'multi@test.example', password: 'pass1234', name: '本店' });
  assert.ok(owner, '1店舗目作成');
  // 公開サインアップ相当は重複拒否のまま（乗っ取り防止）
  assert.strictEqual(tenantmod.createTenant(db, { email: 'multi@test.example', password: 'other999', name: '偽店' }), null, '公開signupの重複は拒否');
  // ログイン内からの店舗追加は同メール・同ハッシュ
  const s2 = tenantmod.createStore(db, owner, '2号店');
  assert.strictEqual(s2.email, owner.email);
  assert.strictEqual(s2.password_hash, owner.password_hash);
  assert.notStrictEqual(s2.webhook_token, owner.webhook_token, 'webhook_tokenは店舗ごとに別');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM tenants WHERE email=?').get('multi@test.example').n, 2);
  // 切替認可 = email+password_hash一致（別オーナーは不一致）
  const stranger = tenantmod.createTenant(db, { email: 'else@test.example', password: 'pass1234', name: '他人' });
  assert.ok(!(stranger.email === owner.email && stranger.password_hash === owner.password_hash), '他人は切替不可条件');
  // パスワード変更→全店舗同期
  pwreset.applyNewPassword(db, owner.id, 'newpass9999');
  tenantmod.syncPasswordHashFrom(db, owner.id);
  const h1 = db.prepare('SELECT password_hash FROM tenants WHERE id=?').get(owner.id).password_hash;
  const h2 = db.prepare('SELECT password_hash FROM tenants WHERE id=?').get(s2.id).password_hash;
  assert.strictEqual(h1, h2, '同メール全店舗にハッシュ同期');
  assert.strictEqual(authmod.verifyPassword('newpass9999', h2), true, '2号店にも新パスワードでログイン可');
});

  await check('マルチ店舗: 課金振り分け（支払い待ち店舗を優先）ロジック前提', () => {
  const db = freshDb();
  const owner = tenantmod.createTenant(db, { email: 'pay@test.example', password: 'pass1234', name: '本店' });
  const s2 = tenantmod.createStore(db, owner, '2号店');
  // 本店はactiveなサブスクあり → 未アクティブの2号店が「支払い待ち」として選ばれる
  const plan = billing.ensureDefaultPlan(db);
  billing.upsertSubscription(db, { tenantId: owner.id, planId: plan.id, univapaySubId: 'sub_A', status: 'active' });
  const cands = db.prepare("SELECT * FROM tenants WHERE email=? AND role='tenant' ORDER BY created_at").all('pay@test.example');
  const waiting = cands.find((t) => { const su = billing.latestSubscription(db, t.id); return !su || su.status !== 'active'; });
  assert.strictEqual(waiting.id, s2.id, '未アクティブ店舗が選ばれる');
  // sub_id一致なら継続課金は本店に紐づく
  const linked = cands.find((t) => { const su = billing.latestSubscription(db, t.id); return su && su.univapay_subscription_id === 'sub_A'; });
  assert.strictEqual(linked.id, owner.id);
});

  await check('aisetup: 紹介文テキストからの解析＋フォーム/リマインドの全構築', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const fakeJson = JSON.stringify({
    shop_name: 'てすと院', summary: '要約',
    greeting: 'こんにちは',
    steps: [{ delay_minutes: 0, text: 'こんにちは' }],
    autoreplies: [{ keyword: '予約', match_type: 'contains', reply_text: 'こちら' }],
    richmenu: { chat_bar_text: 'メニュー', cells: [{ label: '予約', type: 'uri', value: 'https://x.example' }] },
    bot: { question_text: '', choices: [] },
    form: { name: '事前問診', title: 'ご来店前アンケート', description: '1分',
      fields: [
        { label: 'お名前', type: 'text', required: true },
        { label: '気になること', type: 'checkbox', options: ['腰痛', '肩こり'], required: true },
        { label: '不正type', type: 'evil<script>', options: [] },
      ] },
  });
  let captured = null;
  const r = await aisetup.analyze(null, { rawText: '岡山市の整体院。腰痛が得意。電話086-000-0000。営業は9時から19時です。', llm: async (sys, user) => { captured = user; return fakeJson; } });
  assert.ok(r.plan, 'URLなしでも解析できる: ' + JSON.stringify(r).slice(0, 120));
  assert.ok(captured.includes('岡山市の整体院'), '紹介文がLLMに渡る');
  assert.ok(captured.includes('086-000-0000'), '電話番号抽出が効く');
  assert.strictEqual(r.plan.form.fields.length, 3);
  assert.strictEqual(r.plan.form.fields[2].type, 'text', '不正typeはtextに正規化');

  const applied = aisetup.applyPlan(db, tenant, r.plan);
  assert.strictEqual(applied.created.form, true);
  assert.strictEqual(applied.created.reminder, true);
  const fm = db.prepare('SELECT * FROM forms WHERE tenant_id=?').get(TENANT);
  assert.ok(fm && fm.name.includes('事前問診'), 'フォームがDBに入る');
  const flds = JSON.parse(fm.fields_json);
  assert.strictEqual(flds[1].type, 'checkbox');
  const rc = db.prepare('SELECT * FROM reminder_campaigns WHERE tenant_id=?').get(TENANT);
  assert.ok(rc && rc.name === reminders.QUICK_CAMPAIGN_NAME, 'リマインド既定キャンペーンも作成');
});

  await check('サポート: メッセージ保存・未読・エスカレーション状態', () => {
  const db = freshDb();
  support.saveMessage(db, { tenantId: TENANT, sender: 'tenant', text: 'リッチメニューが出ません' });
  support.saveMessage(db, { tenantId: TENANT, sender: 'ai', text: '「作成してLINEに反映」を押してください' });
  let threads = support.listThreads(db);
  assert.strictEqual(threads.length, 1);
  assert.strictEqual(threads[0].unread, 1, '院の発言が運営未読1件');
  assert.strictEqual(threads[0].escalated_pending, false, 'まだ運営宛ではない');
  // エスカレーション → 未対応
  support.saveMessage(db, { tenantId: TENANT, sender: 'tenant', text: 'それでも出ません', escalated: true });
  threads = support.listThreads(db);
  assert.strictEqual(threads[0].escalated_pending, true, '運営宛＝未対応');
  assert.strictEqual(support.pendingCount(db), 1);
  // 運営が返信 → 未対応解消・院側に未読1
  support.markReadByOperator(db, TENANT);
  support.saveMessage(db, { tenantId: TENANT, sender: 'operator', text: '画像未設定でした。設定しました！' });
  threads = support.listThreads(db);
  assert.strictEqual(threads[0].escalated_pending, false, '運営返信で未対応解消');
  assert.strictEqual(threads[0].unread, 0);
  assert.strictEqual(support.unreadForTenant(db, TENANT), 1, '院側の未読=運営の返信1件');
  support.markReadByTenant(db, TENANT);
  assert.strictEqual(support.unreadForTenant(db, TENANT), 0);
});

  await check('サポートAI: 回答JSON/confident/非JSONフォールバック', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const history = [{ sender: 'tenant', text: '一斉配信のやり方を教えて' }];
  const r1 = await aisetup.supportReply(db, tenant, history, { llm: async () => '{"answer":"一斉配信の欄から送れます","confident":true}' });
  assert.strictEqual(r1.answer, '一斉配信の欄から送れます');
  assert.strictEqual(r1.confident, true);
  const r2 = await aisetup.supportReply(db, tenant, history, { llm: async () => '{"answer":"分かりかねます","confident":false}' });
  assert.strictEqual(r2.confident, false);
  // JSONで返らない場合はテキストをそのまま・confident=false
  const r3 = await aisetup.supportReply(db, tenant, history, { llm: async () => 'ただのテキスト回答' });
  assert.strictEqual(r3.answer, 'ただのテキスト回答');
  assert.strictEqual(r3.confident, false);
});

  await check('利用状況: スコアと健全度の算出', () => {
  const db = freshDb();
  let t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const u0 = usage.tenantUsage(db, t);
  assert.strictEqual(u0.features.line_connected, false);
  assert.ok(u0.score < 30, '未設定はスコア低=' + u0.score);
  assert.strictEqual(u0.health, 'follow', '未設定は要フォロー');
  // LINE接続＋設定＋活動を足すとスコア上昇
  db.prepare('UPDATE tenants SET line_channel_access_token=?, last_login_at=? WHERE id=?').run('enc:x', Date.now(), TENANT);
  autoreply.createRule(db, TENANT, { keyword: '予約', match_type: 'contains', reply_text: 'こちら' });
  const c = steps.createCampaign(db, TENANT, { name: 's', media: null, active: true });
  steps.setSteps(db, TENANT, c.id, [{ delay_minutes: 0, text: 'hi' }]);
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uscore1' });
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const u1 = usage.tenantUsage(db, t);
  assert.ok(u1.score >= 60, '設定+活動でスコア上昇=' + u1.score);
  assert.strictEqual(u1.health, 'good');
  assert.strictEqual(u1.friends_30d, 1);
  // 推移は30日ぶん0埋めで返る
  const tr = usage.tenantTrend(db, TENANT, 30);
  assert.strictEqual(tr.length, 30);
  assert.strictEqual(tr[29].friends, 1, '今日の友だち+1');
});

  await check('月次レポート: 前月集計・文面・二重送信防止・送信窓', async () => {
  const db = freshDb();
  // 前月のデータを仕込む
  const now = new Date();
  const prevMid = new Date(now.getFullYear(), now.getMonth() - 1, 15).getTime();
  db.prepare('UPDATE tenants SET created_at = ? WHERE id = ?').run(prevMid - 40 * 86400000, TENANT);
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Urep1' });
  db.prepare('UPDATE friends SET created_at=? WHERE tenant_id=? AND line_user_id=?').run(prevMid, TENANT, 'Urep1');
  db.prepare(`INSERT INTO clicks (id, tenant_id, link_id, ua, matched, created_at) VALUES ('clk_rep', ?, 'lnk_test', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 0, ?)`).run(TENANT, prevMid);
  const sent = [];
  const sender = async (m) => { sent.push(m); };
  // 毎月1日9時のふりをして実行
  const first9 = new Date(now.getFullYear(), now.getMonth(), 1, 9, 30).getTime();
  const r1 = await report.processMonthlyReports(db, { now: first9, sender });
  assert.strictEqual(r1.sent, 1, '1通送信: ' + JSON.stringify(r1));
  assert.ok(sent[0].subject.includes('成果レポート'));
  assert.ok(sent[0].text.includes('新しい友だち：1人'), '友だち集計が本文に載る');
  assert.ok(sent[0].text.includes('クリック：1回'));
  // 二重送信されない
  const r2 = await report.processMonthlyReports(db, { now: first9 + 3600000, sender });
  assert.strictEqual(r2.sent, 0, '同月は再送しない');
  // 4日以降は送信しない（新テナントで確認）
  const db2 = freshDb();
  db2.prepare('UPDATE tenants SET created_at = ? WHERE id = ?').run(prevMid - 40 * 86400000, TENANT);
  const day5 = new Date(now.getFullYear(), now.getMonth(), 5, 10).getTime();
  const r3 = await report.processMonthlyReports(db2, { now: day5, sender });
  assert.strictEqual(r3.sent, 0, '4日以降は送らない');
});

  await check('月次レポート: LINE版の文面（絵文字なし・経路別・0件は出さない）', () => {
  const db = freshDb();
  const now = new Date();
  const prevMid = new Date(now.getFullYear(), now.getMonth() - 1, 15).getTime();
  // 経路の違う友だちを3人（1人は経路不明）
  for (const [uid, media] of [['Usrc1', 'meta'], ['Usrc2', 'meta'], ['Usrc3', null]]) {
    friends.upsertFollow(db, { tenantId: TENANT, lineUserId: uid });
    db.prepare('UPDATE friends SET created_at=?, source_media=? WHERE tenant_id=? AND line_user_id=?')
      .run(prevMid, media, TENANT, uid);
  }
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime();
  const end = new Date(now.getFullYear(), now.getMonth(), 1).getTime();

  const sources = report.buildSourceBreakdown(db, TENANT, start, end);
  assert.deepStrictEqual(
    sources.map((r) => [r.media, r.n]),
    [['meta', 2], ['不明', 1]],
    '経路別に多い順で数える: ' + JSON.stringify(sources)
  );

  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const stats = report.buildMonthlyStats(db, TENANT, start, end);
  const text = report.composeReportLine(t, '2026-08', stats, sources);

  assert.ok(!/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(text), '絵文字を含めない: ' + text);
  assert.ok(text.includes('新しい友だち 3人'), '友だち数が載る: ' + text);
  assert.ok(text.includes('【どこから来たか】'), '経路の見出しが載る');
  assert.ok(text.includes('Meta広告（Instagram・Facebook）　2人'), 'mediaコードを日本語にする: ' + text);
  assert.ok(text.includes('・不明　1人'), '経路不明も隠さず出す');
  assert.ok(!text.includes('フォーム回答'), '0件の項目は出さない: ' + text);

  // 経路が全員「不明」なら、内訳そのものを出さない（読む価値がないため）
  const onlyUnknown = report.composeReportLine(t, '2026-08', stats, [{ media: '不明', n: 3 }]);
  assert.ok(!onlyUnknown.includes('【どこから来たか】'), '全部不明なら内訳を出さない');
});

  await check('利用状況: Webhook無受信アラートと解約申請フラグ', () => {
  const db = freshDb();
  db.prepare('UPDATE tenants SET line_channel_access_token=? WHERE id=?').run('enc:x', TENANT);
  let t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(usage.tenantUsage(db, t).webhook_stale, true, '接続済み・受信なし=切れ疑い');
  db.prepare('UPDATE tenants SET webhook_last_at=? WHERE id=?').run(Date.now() - 3600000, TENANT);
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(usage.tenantUsage(db, t).webhook_stale, false, '1時間前に受信=正常');
  db.prepare('UPDATE tenants SET webhook_last_at=?, cancel_requested_at=? WHERE id=?').run(Date.now() - 8 * 86400000, Date.now(), TENANT);
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const u = usage.tenantUsage(db, t);
  assert.strictEqual(u.webhook_stale, true, '8日無受信=切れ疑い');
  assert.ok(u.cancel_requested_at, '解約申請フラグ');
  // トークン失効フラグ
  db.prepare('UPDATE tenants SET line_token_error_at=? WHERE id=?').run(Date.now(), TENANT);
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(usage.tenantUsage(db, t).token_error, true, 'トークン失効フラグ');
});

  await check('リッチメニュー: buildAreasは計測URLラップ後の値を使える', () => {
  const db = freshDb();
  // createAndDeployのセル変換ロジック相当: trackurlの再利用を確認
  const { createUrl } = require('../src/trackurl');
  const u1 = createUrl(db, TENANT, { name: 'メニュー「ご予約」', destUrl: 'https://example.com/booking' });
  assert.ok(u1.short_url.includes('/r/'));
  const found = db.prepare('SELECT id FROM tracked_urls WHERE tenant_id=? AND name=? AND dest_url=?')
    .get(TENANT, 'メニュー「ご予約」', 'https://example.com/booking');
  assert.strictEqual(found.id, u1.id, '同名・同宛先は検索で再利用できる');
  // richmenu_taps テーブルが存在しINSERTできる
  db.prepare("INSERT INTO richmenu_taps (id, tenant_id, menu_id, cell_label, created_at) VALUES ('rmt_t', ?, 'rmn_x', '料金', ?)").run(TENANT, Date.now());
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM richmenu_taps WHERE tenant_id=?').get(TENANT).n, 1);
});

  await check('体験プレビュー: 実設定からタイムラインを構築（送信なし）', () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  // ステップ2キャンペーン（全員向け＋経路chirashi向け）
  const c1 = steps.createCampaign(db, TENANT, { name: '全員向け', media: null, active: true });
  steps.setSteps(db, TENANT, c1.id, [
    { delay_minutes: 0, text: '{name}さん、ようこそ' },
    { delay_minutes: 4320, text: '3日後のフォロー' },
  ]);
  const c2 = steps.createCampaign(db, TENANT, { name: 'チラシ向け', media: 'chirashi', active: true });
  steps.setSteps(db, TENANT, c2.id, [{ delay_minutes: 0, text: 'チラシ特典です' }]);
  // ボット・自動応答・リマインド・リッチメニュー
  const flow = require('../src/identify').createFlow(db, TENANT, { name: 'f', triggerType: 'follow', questionText: '初めてですか？', active: true, messageType: 'quick' });
  require('../src/identify').setChoices(db, TENANT, flow.id, [{ label: 'はい', tag: '新規', replyText: 'ありがとうございます' }, { label: 'いいえ', tag: '既存', replyText: 'いつもどうも' }]);
  autoreply.createRule(db, TENANT, { keyword: '営業時間', match_type: 'contains', reply_text: '9-19時です' });
  reminders.ensureQuickCampaign(db, TENANT);
  db.prepare("INSERT INTO rich_menus (id, tenant_id, name, template, chat_bar_text, line_rich_menu_id, config_json, status, created_at) VALUES ('rmn_pv', ?, 'm', 'full-6', 'メニュー', 'rm-x', ?, 'active', ?)")
    .run(TENANT, JSON.stringify({ cells: [{ label: '予約', action_type: 'uri', action_value: 'https://x.example/r/abc', dest_url: 'https://example.com/booking' }] }), Date.now());

  const ex = preview.buildExperience(db, tenant);
  assert.ok(ex.greeting.includes('友だち追加ありがとうございます'));
  assert.strictEqual(ex.steps.length, 2);
  const all = ex.steps.find((s2) => s2.campaign === '全員向け');
  assert.ok(all.messages[0].text.includes('田中さん、ようこそ'), '{name}がサンプル名で展開: ' + all.messages[0].text);
  assert.strictEqual(ex.medias.length, 1);
  assert.strictEqual(ex.medias[0], 'chirashi');
  assert.strictEqual(ex.bot.question, '初めてですか？');
  assert.strictEqual(ex.bot.choices.length, 2);
  assert.strictEqual(ex.autoreplies.length, 1);
  assert.ok(ex.reminder && ex.reminder.length === 1, 'リマインド前日文面');
  assert.ok(ex.reminder[0].text.includes('7月20日') || ex.reminder[0].text.includes('15時'), 'サンプル日時で展開: ' + ex.reminder[0].text);
  assert.strictEqual(ex.richmenu.cells[0].value, 'https://example.com/booking', '計測URLでなく元のリンク先を表示');
});

console.log('— タグ条件分岐 / セグメント / ファネル / AI下書き —');

  await check('step: タグ条件(has)に合わない通はスキップされ次の通が届く', async () => {
  const db = freshDb();
  mkCampaign(db, { msgs: [
    { delay_minutes: 0, text: '1通目' },
    { delay_minutes: 0, text: '来院済向け', cond_tag: '来院済', cond_mode: 'has' },
    { delay_minutes: 0, text: '3通目' },
  ] });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uc1' }); // タグなし
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uc1', media: null });
  const sent = [];
  const sender = async (t, to, x) => { sent.push(x); return { ok: true } };
  const future = Date.now() + 86400000;
  for (let i = 0; i < 4; i++) await steps.processDueSteps(db, { now: future, sender });
  assert.deepStrictEqual(sent, ['1通目', '3通目'], '条件不一致の2通目だけスキップ');
  assert.strictEqual(db.prepare("SELECT status FROM step_enrollments WHERE line_user_id='Uc1'").get().status, 'done');
});

  await check('step: タグ条件(has)に合う人には送られる / notは逆に働く', async () => {
  const db = freshDb();
  mkCampaign(db, { msgs: [
    { delay_minutes: 0, text: '来院済向け', cond_tag: '来院済', cond_mode: 'has' },
    { delay_minutes: 0, text: '未来院向け', cond_tag: '来院済', cond_mode: 'not' },
  ] });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uc2' });
  const fid = db.prepare("SELECT id FROM friends WHERE line_user_id='Uc2'").get().id;
  friends.setTags(db, TENANT, fid, '来院済,女性');
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Uc2', media: null });
  const sent = [];
  const sender = async (t, to, x) => { sent.push(x); return { ok: true } };
  const future = Date.now() + 86400000;
  for (let i = 0; i < 3; i++) await steps.processDueSteps(db, { now: future, sender });
  assert.deepStrictEqual(sent, ['来院済向け'], 'hasは届き、notはスキップ');
});

  await check('segments: AND/ORの解決と配信対象・件数', () => {
  const db = freshDb();
  const mk = (uid, tags) => {
    friends.upsertFollow(db, { tenantId: TENANT, lineUserId: uid });
    if (tags) friends.setTags(db, TENANT, db.prepare('SELECT id FROM friends WHERE line_user_id=?').get(uid).id, tags);
  };
  mk('S1', '来院済,女性'); mk('S2', '来院済'); mk('S3', '女性'); mk('S4', null);
  const and = friends.createSegment(db, TENANT, { name: '来院済の女性', mode: 'and', tags: '来院済,女性' });
  const or = friends.createSegment(db, TENANT, { name: 'どちらか', mode: 'or', tags: ['来院済', '女性'] });
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'segment', and.id).sort(), ['S1']);
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'segment', or.id).sort(), ['S1', 'S2', 'S3']);
  assert.strictEqual(friends.listSegments(db, TENANT).find((s) => s.id === and.id).count, 1, '一覧に該当人数');
  assert.deepStrictEqual(friends.createSegment(db, TENANT, { tags: ' , ' }).error != null, true, '空タグは拒否');
  friends.deleteSegment(db, TENANT, or.id);
  assert.deepStrictEqual(friends.getRecipients(db, TENANT, 'segment', or.id), [], '削除後は空(誤爆防止)');
});

  await check('人のクリックだけ数える: WordPressの巡回・プレビュー・UAなし・MetaのIPは数えず、記録は残す（2026-12-21）', () => {
    const { isHumanClick } = require('../src/botua');
    assert.strictEqual(isHumanClick('WordPress/7.1.5; https://moveact.net', '1.2.3.4'), false);
    assert.strictEqual(isHumanClick('Mozilla/5.0', '1.2.3.4'), false);
    assert.strictEqual(isHumanClick('facebookexternalhit/1.1', '1.2.3.4'), false);
    assert.strictEqual(isHumanClick('', '1.2.3.4'), false);
    assert.strictEqual(isHumanClick('Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15', '173.252.1.1'), false);
    assert.strictEqual(isHumanClick('Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X) AppleWebKit/605.1.15', '126.1.2.3'), true);
    const db2 = openDb(':memory:');
    db2.pragma('foreign_keys = OFF');
    db2.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, created_at) VALUES ('h1','t','l','126.1.2.3','Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)',1),('b1','t','l','1.2.3.4','WordPress/7.2; https://x',1),('b2','t','l','1.2.3.4',NULL,1)").run();
    assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM clicks WHERE tenant_id=? AND keiro_human(ua, ip) = 1').get('t').n, 1);
    assert.strictEqual(db2.prepare('SELECT COUNT(*) n FROM clicks').get().n, 3);
  });

  await check('経路の問い合わせ: 合言葉が要る・紐づいた追加はそのリンク・直前の人のクリックが1種類ならそのリンク・混ざれば null（2026-12-21）', async () => {
    const cfg = require('../src/config'); const savedFt = cfg.forwardToken; cfg.forwardToken = 'ft-test';
    const db3 = openDb(':memory:');
    const T = Date.now(); const IPH = 'Mozilla/5.0 (iPhone; CPU iPhone OS 26_6 like Mac OS X)';
    db3.prepare("INSERT INTO tenants (id,email,password_hash,role,status,webhook_token,created_at) VALUES ('t_r','r@x','x','tenant','active','wr',?)").run(T);
    for (const id of ['lnk_blog', 'lnk_site']) db3.prepare("INSERT INTO links (id, tenant_id, name, oa_add_url, media, created_at) VALUES (?, 't_r', ?, 'https://lin.ee/x', 'web', ?)").run(id, id + 'の名前', T);
    db3.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, matched, created_at) VALUES ('ck1','t_r','lnk_blog','126.0.0.1',?,1,?)").run(IPH, T - 60000);
    db3.prepare("INSERT INTO follows (id, tenant_id, line_user_id, click_id, match_method, status, created_at) VALUES ('f1','t_r','Uaaa','ck1','follow','matched',?)").run(T - 30000);
    const { createApp } = require('../src/app');
    const server = createApp(db3).listen(0);
    try {
      const base = `http://127.0.0.1:${server.address().port}/hooks/wr/route`;
      const ask = (uid, ft = 'ft-test') => fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-keiro-forward-token': ft }, body: JSON.stringify({ line_user_id: uid }) });
      assert.strictEqual((await ask('Uaaa', 'wrong')).status, 401, '合言葉が違えば答えない');
      const a = await (await ask('Uaaa')).json();
      assert.strictEqual(a.link_id, 'lnk_blog'); assert.strictEqual(a.link_name, 'lnk_blogの名前');
      assert.ok(!('ip' in a) && !('ua' in a), 'IP・端末の情報は返さない');
      // まだ紐づいていない方：直前の人のクリックが1種類（ボットのクリックは数えない）
      db3.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, matched, created_at) VALUES ('ck2','t_r','lnk_site','126.0.0.2',?,0,?),('ck3','t_r','lnk_blog','1.1.1.1','WordPress/7.2; https://x',0,?)").run(IPH, T - 20000, T - 10000);
      const b = await (await ask('Ubbb')).json();
      assert.strictEqual(b.link_id, 'lnk_site'); assert.strictEqual(b.method, 'hint');
      assert.strictEqual(db3.prepare("SELECT matched FROM clicks WHERE id='ck2'").get().matched, 0, '問い合わせだけでは記録を変えない');
      // 人のクリックが2種類に混ざると決めない
      db3.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, matched, created_at) VALUES ('ck4','t_r','lnk_blog','126.0.0.3',?,0,?)").run(IPH, T - 5000);
      const c = await (await ask('Uccc')).json();
      assert.strictEqual(c.link_id, null);
      assert.strictEqual((await fetch(base.replace('/wr/', '/nope/'), { method: 'POST', headers: { 'x-keiro-forward-token': 'ft-test' }, body: '{"line_user_id":"U"}' })).status, 404);
    } finally { server.close(); cfg.forwardToken = savedFt; }
  });

  await check('analytics: ファネルの段階集計（クリック→追加→紐づけ→フォーム→CV）', () => {
  const db = freshDb();
  const analytics = require('../src/analytics');
  const now = Date.now();
  db.prepare("INSERT INTO links (id, tenant_id, name, media, oa_add_url, created_at) VALUES ('lnk_f', ?, 'l', 'meta', 'https://line.me/x', ?)").run(TENANT, now);
  const insClick = db.prepare("INSERT INTO clicks (id, tenant_id, link_id, ip, ua, created_at) VALUES (?, ?, 'lnk_f', '1.1.1.1', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', ?)");
  for (let i = 0; i < 5; i++) insClick.run('clk_f' + i, TENANT, now - 1000);
  db.prepare("INSERT INTO follows (id, tenant_id, line_user_id, status, created_at) VALUES ('flw_f1', ?, 'Uf1', 'matched', ?)").run(TENANT, now - 900);
  db.prepare("INSERT INTO follows (id, tenant_id, line_user_id, status, created_at) VALUES ('flw_f2', ?, 'Uf2', 'pending', ?)").run(TENANT, now - 900);
  db.prepare("INSERT INTO form_answers (id, form_id, tenant_id, line_user_id, answers_json, created_at) VALUES ('ans_1', 'frm_x', ?, 'Uf1', '{}', ?)").run(TENANT, now - 800);
  db.prepare("INSERT INTO form_answers (id, form_id, tenant_id, line_user_id, answers_json, created_at) VALUES ('ans_2', 'frm_x', ?, 'Uf1', '{}', ?)").run(TENANT, now - 700);
  db.prepare("INSERT INTO postbacks (id, tenant_id, follow_id, platform, ok, created_at) VALUES ('pb_1', ?, 'flw_f1', 'meta', 1, ?)").run(TENANT, now - 600);
  const f = analytics.getFunnel(db, TENANT, 30);
  const v = Object.fromEntries(f.stages.map((s) => [s.key, s.value]));
  assert.deepStrictEqual(v, { clicks: 5, follows: 2, matched: 1, forms: 1, cv: 1 }, JSON.stringify(v) + '（フォームは人数ベース）');
});

  await check('aisetup.draftContent: 3種の正規化とガード（フェイクLLM）', async () => {
  const db = freshDb();
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const llmOf = (json) => async () => JSON.stringify(json);
  const b = await aisetup.draftContent(db, tenant, { kind: 'broadcast', brief: '週末キャンペーン' }, { llm: llmOf({ name: 'x'.repeat(100), text: 'こんにちは{name}さん' }) });
  assert.strictEqual(b.text, 'こんにちは{name}さん');
  assert.ok(b.name.length <= 40, '配信名は40字に丸める');
  const s = await aisetup.draftContent(db, tenant, { kind: 'step', brief: '初回3通' }, { llm: llmOf({ name: 'S', steps: [{ delay_minutes: -5, text: '1' }, { delay_minutes: 1440, text: '2' }, { text: '' }] }) });
  assert.strictEqual(s.steps.length, 2, '空文は除外');
  assert.strictEqual(s.steps[0].delay_minutes, 0, '負の間隔は0に丸める');
  const a = await aisetup.draftContent(db, tenant, { kind: 'autoreply', brief: '駐車場の案内' }, { llm: llmOf({ keyword: '駐車場', reply: '〔場所〕にございます' }) });
  assert.strictEqual(a.keyword, '駐車場');
  const bad = await aisetup.draftContent(db, tenant, { kind: 'workflow', brief: 'x' }, { llm: llmOf({}) });
  assert.ok(bad.error, '未知のkindはエラー');
  const empty = await aisetup.draftContent(db, tenant, { kind: 'broadcast', brief: '  ' }, { llm: llmOf({ text: 'x' }) });
  assert.ok(empty.error, '依頼文なしはエラー');
});

console.log('— 空き枠おしらせ配信 —');

  await check('vacancy: 設定の保存とバリデーション（安全弁）', () => {
  const db = freshDb();
  const vacancy = require('../src/vacancy');
  assert.ok(vacancy.saveSettings(db, TENANT, { enabled: true }).error, 'URL無しで有効化は拒否');
  assert.ok(vacancy.saveSettings(db, TENANT, { feed_url: 'http://insecure.example/feed' }).error, 'httpは拒否');
  const s = vacancy.saveSettings(db, TENANT, { enabled: true, feed_url: 'https://x.example/feed', send_hour: 10, min_gap_hours: 1, weekly_cap: 99 });
  assert.strictEqual(s.min_gap_hours, 48, '間隔は最低48時間に丸める');
  assert.strictEqual(s.weekly_cap, 3, '週上限は最大3回に丸める');
});

  await check('vacancy: 空き整形（00/30分優先・余裕表示・空きゼロはnull）', () => {
  const vacancy = require('../src/vacancy');
  const many = { name: '玉島店', closed: false, times: ['09:00','09:15','09:30','09:45','10:00','10:15','10:30','10:45','11:00','11:15','11:30','11:45','12:00'] };
  const line = vacancy.renderDay({ date: 'x', groups: [many] });
  assert.ok(line.includes('09:00 / 09:30 / 10:00 / 10:30 / 11:00'), '00/30分を優先: ' + line);
  assert.ok(line.includes('ほか') && line.includes('空きに余裕あり'), line);
  assert.strictEqual(vacancy.renderDay({ date: 'x', groups: [{ name: 'A', closed: true, times: ['10:00'] }] }), null, '休業日はnull');
  assert.strictEqual(vacancy.renderDay({ date: 'x', groups: [{ name: 'A', closed: false, times: [] }] }), null, '空きゼロはnull');
});

  await check('vacancy: 頻度制御（72時間・週上限）と時刻ゲート・実配信', async () => {
  const db = freshDb();
  const vacancy = require('../src/vacancy');
  vacancy.saveSettings(db, TENANT, { enabled: true, feed_url: 'https://x.example/feed', send_hour: 10 });
  // 友だち1人（配信対象）
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uvac' });
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(new Date());
  const feed = { days: [{ date: today, groups: [{ name: '玉島店', closed: false, times: ['10:00', '11:30'] }] }] };
  const sent = [];
  const sender = async (t, to, x) => { sent.push(x); return { ok: true } };
  const pushSender = sender; // {name}差し込みありのテンプレは個別push経路になる
  // JSTの10時ちょうどのタイムスタンプを作る
  const now10 = (() => { const d = new Date(); const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Tokyo' }).format(d); return new Date(`${p}T10:00:00+09:00`).getTime(); })();
  const now11 = now10 + 3600000;
  // 時刻不一致(11時)は送らない
  await vacancy.processVacancy(db, { now: now11, feed, sender, pushSender });
  assert.strictEqual(sent.length, 0, '設定時刻以外は送らない');
  // 10時は送る
  const r1 = await vacancy.processVacancy(db, { now: now10, feed, sender, pushSender });
  assert.strictEqual(r1.sent, 1);
  assert.strictEqual(sent.length, 1);
  assert.ok(String(sent[0][0].text || sent[0]).includes('玉島店'), '空き枠が本文に入る');
  // 直後の再実行は間隔ルールで送らない
  const r2 = await vacancy.processVacancy(db, { now: now10 + 60000, feed, sender, pushSender });
  assert.strictEqual(r2.sent, 0, '72時間ルールで抑制');
  // 空きゼロのフィードでは（間隔が空いていても）送らない
  db.prepare('UPDATE vacancy_settings SET last_sent_at = NULL WHERE tenant_id = ?').run(TENANT);
  db.prepare('DELETE FROM vacancy_sends').run();
  const emptyFeed = { days: [{ date: today, groups: [{ name: '玉島店', closed: false, times: [] }] }] };
  const r3 = await vacancy.processVacancy(db, { now: now10, feed: emptyFeed, sender, pushSender });
  assert.strictEqual(r3.sent, 0, '空きゼロは送らない');
  // 週上限: 送信ログを2件入れると送らない
  db.prepare("INSERT INTO vacancy_sends (id, tenant_id, ok, detail, created_at) VALUES ('vcs_a', ?, 1, '', ?), ('vcs_b', ?, 1, '', ?)")
    .run(TENANT, now10 - 6 * 86400000, TENANT, now10 - 4 * 86400000);
  const r4 = await vacancy.processVacancy(db, { now: now10, feed, sender, pushSender });
  assert.strictEqual(r4.sent, 0, '週2回の上限で抑制');
});

await check('linetoken: Channel ID+secret からトークンを発行し保存、期限内は更新しない、期限前7日で再発行', async () => {
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: 'sec_test' });
  let calls = 0;
  const issue = async (cid, sec) => { calls++; assert.strictEqual(cid, '2006460489'); assert.strictEqual(sec, 'sec_test'); return { ok: true, accessToken: 'tok_' + calls, expiresIn: 30 * 24 * 3600 }; };
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r = await linetoken.issueForTenant(db, t, { channelId: '2006460489', issue });
  assert.ok(r.ok && r.expiresAt > Date.now(), '発行成功');
  const t2 = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(tenantmod.resolveSettings(t2).line.channelAccessToken, 'tok_1', '暗号化保存→復号一致');
  assert.strictEqual(t2.line_token_auto, 1);
  const r2 = await linetoken.processTokenRenewals(db, { issue });
  assert.strictEqual(r2.renewed, 0, '期限が先なら更新しない');
  db.prepare('UPDATE tenants SET line_token_expires_at = ? WHERE id = ?').run(Date.now() + 3 * 24 * 3600 * 1000, TENANT);
  const r3 = await linetoken.processTokenRenewals(db, { issue });
  assert.strictEqual(r3.renewed, 1, '期限7日前なら再発行');
  assert.strictEqual(tenantmod.resolveSettings(db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT)).line.channelAccessToken, 'tok_2');
  const bad = await linetoken.issueForTenant(db, Object.assign({}, t2, { line_channel_id: null }), { issue });
  assert.ok(!bad.ok, 'Channel ID無しは失敗');
});

await check('greeting: 店舗別あいさつ文（{link}置換・無ければ末尾にリンク）と標準文', () => {
  const line = require('../src/line');
  assert.ok(line.buildGreetingText('', 'https://k/c').includes('https://k/c'), '標準文にリンク');
  assert.strictEqual(line.buildGreetingText('こんにちは\n{link}\nどうぞ', 'https://k/c'), 'こんにちは\nhttps://k/c\nどうぞ');
  const t = line.buildGreetingText('店名です', 'https://k/c');
  assert.ok(t.startsWith('店名です') && t.endsWith('https://k/c'), '{link}無しは末尾に追加');
});
await check('forms: 受付番号と確認文（差し込み）・回答者特定時に送る内容', () => {
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: '予約', title: 'ケーキのご予約', fields: [{ label: 'お名前', type: 'text', required: true }, { label: '受け取り日', type: 'radio', options: ['12月24日', '12月25日'] }] });
  const r = forms.submitAnswer(db, f, { q0: '山田', q1: '12月24日' }, null);
  assert.ok(r.ok && r.receipt_no && r.receipt_no.length === 6, '受付番号6桁');
  const text = forms.buildConfirmText(f, r);
  assert.ok(text.includes('ケーキのご予約') && text.includes(r.receipt_no) && text.includes('・お名前: 山田') && text.includes('12月24日'), '確認文に内容が入る');
  const f2 = forms.updateForm(db, TENANT, f.id, { confirm_text: '受付 {no} / {answers}' });
  assert.ok(!f2.error, 'confirm_text更新');
  const f3 = forms.updateForm(db, TENANT, f.id, { done_text: '当日、来店時間が前後する場合は必ずお電話ください。\n086-000-0000' });
  assert.strictEqual(f3.done_text, '当日、来店時間が前後する場合は必ずお電話ください。\n086-000-0000', 'done_text更新');
  const html = forms.renderDonePage(f3, { pushed: true, receiptNo: 'ABC123' });
  assert.ok(html.includes('来店時間が前後する場合') && html.includes('ABC123') && !html.includes('<script'), '完了画面に店舗の案内文が出る');
  const html0 = forms.renderDonePage(forms.updateForm(db, TENANT, f.id, { done_text: '' }), {});
  assert.ok(!html0.includes('来店時間が前後'), '空なら出ない');
  const form2 = forms.getForm(db, TENANT, f.id);
  assert.ok(forms.buildConfirmText(form2, r).startsWith('受付 ' + r.receipt_no), 'カスタム文面');
});

await check('autoreply: 完全一致のルールは、先に作られた部分一致ルールより優先される', () => {
  const db = freshDb();
  autoreply.createRule(db, TENANT, { keyword: '予約', match_type: 'contains', reply_text: '汎用' });
  autoreply.createRule(db, TENANT, { keyword: 'ケーキのご予約', match_type: 'exact', reply_text: 'ボタン専用' });
  assert.strictEqual(autoreply.findReply(db, TENANT, 'ケーキのご予約', null), 'ボタン専用');
  assert.strictEqual(autoreply.findReply(db, TENANT, '予約したいです', null), '汎用');
});

await check('shorturl: 同じURLは同じ短縮コード・解決できる・{coupon}/{form}が短縮される', () => {
  const db = freshDb();
  const shorturl = require('../src/shorturl');
  const a = shorturl.shorten(db, TENANT, 'https://example.com/very/long?u=abc');
  const b = shorturl.shorten(db, TENANT, 'https://example.com/very/long?u=abc');
  assert.strictEqual(a, b, '同一URLは再利用');
  assert.ok(/\/s\/[A-Za-z0-9]{7}$/.test(a), '短縮形式');
  assert.strictEqual(shorturl.resolve(db, a.split('/s/')[1]), 'https://example.com/very/long?u=abc');
  db.prepare("UPDATE tenants SET public_token='pub_test' WHERE id=?").run(TENANT);
  const out = templating.renderMessage('クーポン {coupon} フォーム {form:frm_x}', { tenantId: TENANT, lineUserId: 'U1', displayName: 'A', db });
  assert.ok(!out.includes('?u='), '短縮後にトークンが露出しない: ' + out);
  assert.strictEqual((out.match(/\/s\//g) || []).length, 2, '2本とも短縮');
  const long = templating.renderMessage('{coupon}', { tenantId: TENANT, lineUserId: 'U1', displayName: 'A' });
  assert.ok(long.includes('/coupon'), 'db無しはそのまま');
});
await check('shorturl: タップ記録と集計（uトークンから友だち特定）', () => {
  const db = freshDb();
  const shorturl = require('../src/shorturl');
  const u = encodeURIComponent(templating.userToken(TENANT, 'Ufriend1'));
  const s = shorturl.shorten(db, TENANT, `https://x.test/f/frm_1?u=${u}`);
  const code = s.split('/s/')[1];
  assert.strictEqual(shorturl.recordClick(db, code), `https://x.test/f/frm_1?u=${u}`);
  shorturl.recordClick(db, code);
  const st = shorturl.listStats(db, TENANT, 0);
  assert.strictEqual(st[0].clicks, 2); assert.strictEqual(st[0].unique_friends, 1); assert.strictEqual(st[0].kind, 'form');
  assert.ok(!st[0].dest.includes('u='), '集計にトークンを出さない');
});
await check('birthday: days_before（誕生日のN日前）に対象を絞り、差し込み入りは個別pushされる', async () => {
  const birthday = require('../src/birthday');
  assert.strictEqual(birthday.targetMmdd(new Date(2026, 10, 1), 30), '12-01', '11/1の30日後=12/1');
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_access_token: 'tok' });
  db.prepare("UPDATE tenants SET public_token='pub_b' WHERE id=?").run(TENANT);
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Ubd', displayName: '花子' });
  db.prepare("UPDATE friends SET birthday='12-01' WHERE tenant_id=? AND line_user_id='Ubd'").run(TENANT);
  const c = birthday.createCampaign(db, TENANT, { name: '誕生月クーポン', text: '{name}さん、来月お誕生日ですね {coupon}', days_before: 30 });
  assert.strictEqual(c.days_before, 30);
  const pushed = [];
  const now = new Date(2026, 10, 1, 9, 0, 0).getTime();
  await birthday.processBirthdays(db, { now, pushSender: async (tok, uid, text) => { pushed.push([uid, text]); return { ok: true }; } });
  assert.strictEqual(pushed.length, 1, '11/1に12/1誕生日の1人へ送る');
  assert.ok(pushed[0][1].startsWith('花子さん') && pushed[0][1].includes('/s/'), '差し込み＋短縮: ' + pushed[0][1]);
  await birthday.processBirthdays(db, { now, pushSender: async () => { pushed.push('dup'); return { ok: true }; } });
  assert.strictEqual(pushed.length, 1, '同年は二重送信しない');
});
await check('bot: 誕生月ボタン（set_birthday）で友だちの誕生日が登録され、次の質問へ進む', () => {
  const identify = require('../src/identify');
  const db = freshDb();
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Ubm', displayName: '太郎' });
  const q2 = identify.createFlow(db, TENANT, { name: '誕生月', triggerType: 'keyword', triggerKeyword: '誕生月', questionText: 'お誕生月は？' });
  identify.setChoices(db, TENANT, q2.id, [{ label: '12月', tag: '誕生月:12月', setBirthday: '12-01' }]);
  const q1 = identify.createFlow(db, TENANT, { name: '好み', triggerType: 'follow', questionText: '好きなケーキは？' });
  const f1 = identify.setChoices(db, TENANT, q1.id, [{ label: 'モンブラン', tag: '好み:モンブラン', nextFlowId: q2.id }]);
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const out1 = identify.handlePostback(db, t, 'Ubm', `idf:${q1.id}:${f1.choices[0].id}`);
  assert.strictEqual(out1.nextFlowId, q2.id, '次の質問へ');
  const f2 = identify.getFlow(db, TENANT, q2.id);
  identify.handlePostback(db, t, 'Ubm', `idf:${q2.id}:${f2.choices[0].id}`);
  const fr = db.prepare("SELECT birthday, tags FROM friends WHERE tenant_id=? AND line_user_id='Ubm'").get(TENANT);
  assert.strictEqual(fr.birthday, '12-01'); assert.ok(fr.tags.includes('誕生月:12月') && fr.tags.includes('好み:モンブラン'));
});
await check('bot: ボタン一覧（flex）は質問文の下に縦並びボタンで、13個まで1通に収まる', () => {
  const identify = require('../src/identify');
  const db = freshDb();
  const q = identify.createFlow(db, TENANT, { name: '誕生月', triggerType: 'keyword', triggerKeyword: '誕生月', questionText: 'お誕生月を教えてください', messageType: 'flex' });
  const f = identify.setChoices(db, TENANT, q.id, Array.from({ length: 12 }, (_, i) => ({ label: `${i + 1}月`, tag: `誕生月:${i + 1}月`, setBirthday: `${String(i + 1).padStart(2, '0')}-01` })));
  const msgs = identify.buildFlowMessages(f);
  assert.strictEqual(msgs.length, 1); assert.strictEqual(msgs[0].type, 'flex');
  const btns = msgs[0].contents.body.contents[3].contents;
  assert.strictEqual(btns.length, 12); assert.strictEqual(btns[11].action.label, '12月'); assert.ok(btns[0].action.data.startsWith(`idf:${q.id}:`));
  assert.ok(JSON.stringify(msgs[0]).includes('お誕生月を教えてください'));
  const re = identify.buildReaskMessages(f); assert.strictEqual(re[0].type, 'flex', '再質問でもflexのまま');
});
await check('quota: 使い切ったら院と運営の両方に知らせる（2026-09の取りこぼし再発防止）', async () => {
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', email='shop@example.com', status='active', role='tenant' WHERE id=?").run(TENANT);
  const cfg = require('../src/config');
  const prevOps = cfg.operator.email;
  cfg.operator.email = 'ops@example.com'; // 本番は OPERATOR_EMAIL
  const mails = []; const ops = [];
  const r = await quotanotice.processQuotaNotices(db, {
    notifyOps: async (text) => { ops.push(text); return { ok: true }; },
    getQuota: async () => ({ used: 200, limit: 200 }),
    sendMail: async (m) => { mails.push(m); return { ok: true }; },
    pushMessage: async () => ({ ok: true }),
    decrypt: (v) => v,
  });
  assert.strictEqual(r.notified.length, 1, '1院に送る');
  assert.strictEqual(r.notified[0].level, 3, '使い切りとして送る');
  assert.ok(mails.some((m) => m.to === 'shop@example.com'), '院へ届く');
  assert.ok(mails.some((m) => String(m.subject).startsWith('[Keiro運営]')), '運営へメールが届く');
  assert.strictEqual(ops.length, 1, '報告用LINEにも1通送る');
  assert.ok(ops[0].includes('【要対応】') && ops[0].includes('配信が止まっています'), '要対応と分かる書き出し');
  const again = await quotanotice.processQuotaNotices(db, {
    notifyOps: async (text) => { ops.push(text); return { ok: true }; },
    getQuota: async () => ({ used: 200, limit: 200 }),
    sendMail: async (m) => { mails.push(m); return { ok: true }; },
    pushMessage: async () => ({ ok: true }),
    decrypt: (v) => v,
  });
  assert.strictEqual(again.notified.length, 0, '同じ月に二度は送らない');
  cfg.operator.email = prevOps;
});
await check('ops: 報告用LINEは未設定なら無効・合言葉で送り先を覚える・トークンは自動更新', async () => {
  const cfg = require('../src/config');
  const ops = require('../src/opsnotify');
  const db = freshDb();
  const prev = { id: cfg.opsLine.channelId, sec: cfg.opsLine.channelSecret, tok: cfg.opsLine.token, to: cfg.opsLine.to };
  cfg.opsLine.channelId = ''; cfg.opsLine.channelSecret = ''; cfg.opsLine.token = ''; cfg.opsLine.to = '';
  assert.strictEqual(ops.enabled(db), false, '未設定では無効');
  assert.ok((await ops.notifyOps('てすと', { db })).skipped, '未設定なら何もしない');

  cfg.opsLine.channelId = '2011732679'; cfg.opsLine.channelSecret = 'sec';
  assert.strictEqual(ops.enabled(db), false, 'チャネルだけでは送り先が無いので無効');

  // 合言葉で送り先を覚える（グループでも1対1でもよい）
  assert.strictEqual(ops.claimFrom(db, { message: { type: 'text', text: 'こんにちは' }, source: { userId: 'U1' } }).ok, false, '合言葉以外は無視');
  const claimed = ops.claimFrom(db, { message: { type: 'text', text: '報告先登録' }, source: { groupId: 'Cg1' } });
  assert.ok(claimed.ok && claimed.to === 'Cg1', 'グループを送り先として覚える');
  assert.strictEqual(ops.getTo(db), 'Cg1', '覚えた送り先を返す');
  assert.strictEqual(ops.enabled(db), true, '送り先が決まれば有効');

  // トークンは無ければ発行し、期限が遠ければ作り直さない
  let issued = 0;
  const issue = async () => { issued++; return { ok: true, accessToken: 'tokA' + issued, expiresIn: 30 * 24 * 3600 }; };
  assert.strictEqual(await ops.getToken(db, { issue }), 'tokA1', '最初は発行する');
  assert.strictEqual(await ops.getToken(db, { issue }), 'tokA1', '期限が遠ければ再発行しない');
  assert.strictEqual(issued, 1, '発行は1回だけ');
  const later = Date.now() + 27 * 24 * 3600 * 1000; // 期限の3日前
  assert.strictEqual(await ops.getToken(db, { issue, now: later }), 'tokA2', '期限が近づいたら入れ替える');

  const sent = [];
  const r = await ops.notifyOps('配信が止まっています', { db, push: async (tk, to, text) => { sent.push({ tk, to, text }); return { ok: true }; } });
  assert.ok(r.ok && sent.length === 1 && sent[0].to === 'Cg1', '覚えた送り先へ送る');
  const bad = await ops.notifyOps('x', { db, push: async () => ({ ok: false, http_status: 429 }) });
  assert.strictEqual(bad.ok, false, '送れなければfalseを返す（呼び出し側は止めない）');
  cfg.opsLine.channelId = prev.id; cfg.opsLine.channelSecret = prev.sec; cfg.opsLine.token = prev.tok; cfg.opsLine.to = prev.to;
});
await check('お店とのLINE: 修正依頼は月の何件目かを添えて受ける（月3回まで無料）', async () => {
  const cc = require('../src/clientchat');
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const ops = [];
  const opt = { notifyOps: async (x) => { ops.push(x); return { ok: true }; }, now: Date.parse('2026-09-25T10:00:00+09:00') };

  const r1 = await cc.handleInbound(db, t, 'クーポンの特典をシュークリームに変えてください', opt);
  assert.strictEqual(r1.kind, 'change_request');
  assert.ok(r1.replyText.includes('今月1回目') && r1.replyText.includes('追加の費用はかかりません'), '1件目は無料と伝える');
  assert.ok(ops[0].includes('【修正依頼】') && ops[0].includes('今月1件目'), '運営へ件数つきで回る');

  const r2 = await cc.handleInbound(db, t, '営業時間も直してください', opt);
  assert.ok(r2.replyText.includes('今月2回目') && r2.replyText.includes('追加の費用はかかりません'), '2件目も無料と伝える');
  const r3rd = await cc.handleInbound(db, t, '写真も変えてください', opt);
  assert.ok(r3rd.replyText.includes('今月3回目') && r3rd.replyText.includes('追加の費用はかかりません'), '3件目も無料と伝える');
  const r4th = await cc.handleInbound(db, t, '電話番号も直してください', opt);
  assert.ok(r4th.replyText.includes('今月4回目') && r4th.replyText.includes('無料の3回を超えて') && r4th.replyText.includes('お見積り'), '4件目は見積りと伝える');

  // 月が変わればまた1件目から
  const r3 = await cc.handleInbound(db, t, '来月分です', { ...opt, now: Date.parse('2026-10-01T10:00:00+09:00') });
  assert.ok(r3.replyText.includes('今月1回目'), '月が変われば1件目に戻る');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM change_requests WHERE tenant_id=?').get(TENANT).n, 5, 'すべて記録される');
});

await check('お店とのLINE: 「終売 〇〇」でその商品を紹介するステップの通を飛ばし、「再開」で戻す', async () => {
  const cc = require('../src/clientchat');
  const steps = require('../src/steps');
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const ops = [];
  const opt = { notifyOps: async (x) => { ops.push(x); return { ok: true }; } };
  const c = steps.createCampaign(db, TENANT, { name: '好み別', media: 'bot-only', active: true });
  steps.setSteps(db, TENANT, c.id, [
    { delay_minutes: 0, text: '■ ガーリック フランス\n期間限定です' },
    { delay_minutes: 0, text: '■ 食パンのご予約' },
  ]);
  const r = await cc.handleInbound(db, t, '終売　ガーリックフランス', opt);
  assert.strictEqual(r.kind, 'product_paused');
  assert.ok(r.replyText.includes('1通'), '何通止めたか伝える（空白の違いは無視）');
  assert.ok(ops[0].includes('【終売】'), '運営へ回る');
  assert.strictEqual(db.prepare('SELECT COUNT(*) n FROM change_requests').get().n, 0, '修正依頼には数えない');

  assert.ok(steps.enrollInCampaign(db, { tenantId: TENANT, lineUserId: 'U-pp', campaignId: c.id }) > 0, '登録できる');
  const sent = [];
  const sender = async (tk, to, text) => { sent.push(text); return { ok: true }; };
  await steps.processDueSteps(db, { now: Date.now() + 1000, sender });
  await steps.processDueSteps(db, { now: Date.now() + 120000, sender });
  assert.ok(!sent.some((x) => x.includes('ガーリック')), '終売の通は送らない');
  assert.ok(sent.some((x) => x.includes('食パンのご予約')), '次の通へ進んで送る');

  const list = await cc.handleInbound(db, t, '販売中の一覧', opt);
  assert.ok(list.replyText.includes('ガーリックフランス'), '一覧に出る');
  const back = await cc.handleInbound(db, t, '再開 ガーリックフランス', opt);
  assert.strictEqual(back.kind, 'product_resumed');
  assert.ok(back.replyText.includes('販売中に戻しました'), '再開を伝える');
  const none = await cc.handleInbound(db, t, '販売中の一覧', opt);
  assert.ok(none.replyText.includes('ありません'));
  const nw = await cc.handleInbound(db, t, '新作 いちじくのデニッシュ 限定', opt);
  assert.strictEqual(nw.kind, 'product_new');
  assert.ok(ops.some((x) => x.includes('【新作】')), '新作は運営へ回る');
});

await check('お店とのLINE: 終売で自動応答を書き換え、再開で元に戻す／新作で自動応答を作り、写真を付ける', async () => {
  const cc = require('../src/clientchat');
  const ar = require('../src/autoreply');
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const opt = { notifyOps: async () => ({ ok: true }) };
  const solo = '■ ガーリックフランス\n\n自慢のフランス生地です。';
  const listTxt = '■ 土日祝の限定パン\n\n・ガーリックフランス\n・クイニーアマン';
  ar.createRule(db, TENANT, { keyword: 'ガーリック', match_type: 'contains', reply_text: solo });
  ar.createRule(db, TENANT, { keyword: '限定', match_type: 'contains', reply_text: listTxt });
  ar.createRule(db, TENANT, { keyword: 'バーガー', match_type: 'contains', reply_text: '■ 連島バーガー' });

  const r = await cc.handleInbound(db, t, '終売 ガーリックフランス', opt);
  assert.ok(r.replyText.includes('2件'), '書き換えた件数を伝える');
  assert.ok(ar.findReply(db, TENANT, 'ガーリックありますか').includes('販売を終了しました'), '単品の返事は終売の案内に');
  const l = ar.findReply(db, TENANT, '限定は？');
  assert.ok(!l.includes('ガーリック') && l.includes('クイニーアマン'), '一覧からはその行だけ消す');

  await cc.handleInbound(db, t, '再開 ガーリックフランス', opt);
  assert.strictEqual(ar.findReply(db, TENANT, 'ガーリックありますか'), solo, '再開で元の文面に戻る');
  assert.strictEqual(ar.findReply(db, TENANT, '限定は？'), listTxt, '一覧も元に戻る');

  const n = await cc.handleInbound(db, t, '新作 チーズバーガー\nとろけるチーズをたっぷり\n期間限定', opt);
  assert.strictEqual(n.kind, 'product_new');
  const got = ar.findReply(db, TENANT, 'チーズバーガーありますか');
  assert.ok(got.startsWith('■ チーズバーガー') && got.includes('とろけるチーズ') && got.includes('限定'), '新作の返事が既存の「バーガー」より優先される');

  const png = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010806000000', 'hex');
  const img = await cc.handleInboundImage(db, t, png, 'image/png', opt);
  assert.strictEqual(img.kind, 'image_attached', '直近の新作に写真が付く');
  const rule = ar.findRule(db, TENANT, 'チーズバーガー');
  assert.ok(/\/media\/img_[a-z0-9]+\.png$/.test(rule.image_url), '返事に写真のURLが付く');
  const none = await cc.handleInboundImage(db, t, png, 'image/png', opt);
  assert.strictEqual(none.kind, 'image_saved', '新作が無いときは担当へ回す');
});

await check('お店とのLINE: 「送信OK」で配信文面を承認済みにする', async () => {
  const cc = require('../src/clientchat');
  const broadcast = require('../src/broadcast');
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const b = broadcast.createBroadcast(db, TENANT, { name: 'クリスマス予約開始', text: '本日から受付です' });
  const now = Date.now();

  // 承認待ちにする前は、OKと送っても承認にはならない（ご用件として受ける）
  const before = await cc.handleInbound(db, t, '送信OK', { notifyOps: async () => ({ ok: true }), now });
  assert.strictEqual(before.kind, 'change_request', '承認待ちが無ければご用件として扱う');

  assert.ok(cc.markApprovalSent(db, TENANT, b.id, now), '承認のお願いを記録');
  assert.strictEqual(cc.pendingBroadcast(db, TENANT).id, b.id, 'お待ちしている配信を取れる');
  const ops = [];
  const r = await cc.handleInbound(db, t, '送信OK', { notifyOps: async (x) => { ops.push(x); return { ok: true }; }, now });
  assert.strictEqual(r.kind, 'approved', '承認として扱う');
  assert.ok(ops[0].includes('【承認】'), '運営へ承認が伝わる');
  const after = db.prepare('SELECT approval_state, approved_at FROM broadcasts WHERE id=?').get(b.id);
  assert.strictEqual(after.approval_state, 'approved');
  assert.ok(after.approved_at > 0, '承認した時刻が残る');
  assert.strictEqual(db.prepare("SELECT status FROM broadcasts WHERE id=?").get(b.id).status, 'draft', '承認しただけでは送らない');

  // 言い回しのゆらぎ
  for (const w of ['OK', 'ok', '了解', 'お願いします', '大丈夫です']) assert.ok(cc.isApproval(w), w + ' は承認');
  for (const w of ['営業時間を直して', 'OKではない', '']) assert.ok(!cc.isApproval(w), w + ' は承認ではない');

  // 文面のお願いに本文が入る
  const req = cc.buildApprovalRequest(t, b);
  assert.ok(req.includes('本日から受付です') && req.includes('送信OK'), 'お願いの文面に本文と返し方が入る');
});

await check('受信通知: メニューのボタンは知らせず、お客様が書いた文は必ず知らせる（2026-09-21の取りこぼし再発防止）', () => {
  const inbox = require('../src/inbox');
  const db = freshDb();
  db.prepare("UPDATE tenants SET owner_claim_code='通知先登録' WHERE id=?").run(TENANT);
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  db.prepare("INSERT INTO autoreplies (id, tenant_id, keyword, match_type, reply_text, active, created_at) VALUES ('a1', ?, 'ケーキのご予約', 'exact', 'こちら', 1, ?)").run(TENANT, Date.now());
  db.prepare("INSERT INTO autoreplies (id, tenant_id, keyword, match_type, reply_text, active, created_at) VALUES ('a2', ?, 'よくある質問', 'exact', 'こちら', 1, ?)").run(TENANT, Date.now());
  db.prepare("INSERT INTO autoreplies (id, tenant_id, keyword, match_type, reply_text, active, created_at) VALUES ('a3', ?, '支払', 'contains', 'こちら', 1, ?)").run(TENANT, Date.now());

  assert.ok(inbox.isCannedText(db, t, 'ケーキのご予約'), 'メニューのボタンは決まった言葉');
  assert.ok(inbox.isCannedText(db, t, ' よくある質問 '), '前後の空白は無視');
  assert.ok(inbox.isCannedText(db, t, '通知先登録'), '合言葉も知らせない');
  assert.ok(!inbox.isCannedText(db, t, '今日、ホールケーキが欲しいのですが当日の予約になるますが可能でしょうか？'), '本当の質問は知らせる');
  assert.ok(!inbox.isCannedText(db, t, '支払い方法を教えてください'), '自動応答の言葉を含むだけの文は、お客様が書いた文なので知らせる');

  // 9/21の並びを再現: 同じお客様がボタン2回→質問。旧仕様では質問が間引かれていた
  const base = Date.parse('2026-09-21T09:55:38+09:00');
  const seq = [
    { at: base, text: 'ケーキのご予約' },
    { at: base + 15 * 60e3, text: 'よくある質問' },
    { at: base + 18 * 60e3, text: '今日、ホールケーキが欲しいのですが当日の予約になるますが可能でしょうか？' },
  ];
  const notified = seq.filter((m) => !inbox.isCannedText(db, t, m.text) && inbox.shouldNotify(TENANT, 'Ucust5224', m.at)).map((m) => m.text);
  assert.deepStrictEqual(notified, [seq[2].text], '本当の質問だけが通知される');

  // 同じお客様が続けて書いたら10分に1回、別のお客様は必ず知らせる
  assert.strictEqual(inbox.shouldNotify(TENANT, 'Ucust5224', base + 20 * 60e3), false, '同じお客様の続けての書き込みはまとめる');
  assert.strictEqual(inbox.shouldNotify(TENANT, 'Uother', base + 20 * 60e3), true, '別のお客様は必ず知らせる');
  assert.strictEqual(inbox.shouldNotify(TENANT, 'Ucust5224', base + 29 * 60e3), true, '10分たてば同じお客様もまた知らせる');
});

await check('受け取り日：お休みの日は選べない・送られても止める（2026-10-31 モンテローザ様「定休日に予約を入れる方がいる」）', async () => {
  const bd = require('../src/businessdays');
  const now = Date.parse('2026-11-20T15:00:00+09:00'); // 金曜
  const closed = ['2026-11-25', '2026-12-02', 'あいう'];
  assert.deepStrictEqual(bd.parseList(JSON.stringify(closed)), ['2026-11-25', '2026-12-02'], '日付でないものは捨てる');
  assert.strictEqual(bd.labelOf('2026-11-25'), '11月25日（水）');
  const days = bd.availableDates(closed, now);
  assert.strictEqual(days[0].label, '11月21日（土）', '選べるのは明日から（前日までのご予約）');
  assert.ok(!days.some((d) => d.ymd === '2026-11-25') && !days.some((d) => d.ymd === '2026-12-02'), 'お休みは選択肢に出ない');
  assert.strictEqual(bd.monthEnd('2026-12-02'), '2026-12-31'); assert.strictEqual(bd.monthEnd('2027-02-10'), '2027-02-28');
  assert.strictEqual(days[days.length - 1].ymd, '2026-12-31', 'お休みを登録した月（12月）の末日まで。まだ聞いていない1月は出さない');
  assert.strictEqual(days.length, 41 - 2, '11/21〜12/31の41日から、お休み2日を除く');
  const far = bd.availableDates(['2027-01-13'], now);
  assert.ok(far.some((d) => d.ymd === '2027-01-10') && far[far.length - 1].ymd === '2027-01-19', '年をまたいでも並び、60日先で止まる');
  assert.ok(bd.checkDate('11月26日（木）', closed, now).ok);
  assert.match(bd.checkDate('11月25日（水）', closed, now).error, /定休日のため、ご予約いただけません/);
  assert.match(bd.checkDate('11月20日（金）', closed, now).error, /選び直して/, '当日は選べない');
  assert.match(bd.checkDate('', closed, now).error, /お選びください/);

  // 予約画面と送信（今日から見て必ずお休みになる日を作って試す）
  const db = freshDb();
  const offYmd = bd.ymdOf(Date.now() + 3 * 24 * 3600 * 1000);
  db.prepare('UPDATE tenants SET closed_dates = ? WHERE id = ?').run(JSON.stringify([offYmd]), TENANT);
  const f = forms.createForm(db, TENANT, { name: 'hole', title: 'ホールケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '受け取り日', type: 'date', required: true },
  ] });
  assert.strictEqual(f.fields[1].type, 'date', '受け取り日の項目を保存できる');
  const form = { ...f, fields: f.fields, closed_dates: db.prepare('SELECT closed_dates FROM tenants WHERE id=?').get(TENANT).closed_dates };
  const page = forms.renderPublicPage(form, '店');
  assert.ok(!page.includes(`<option>${bd.labelOf(offYmd)}</option>`), 'お休みは予約画面の選択肢に無い');
  const okDay = bd.availableDates(form.closed_dates)[0].label;
  assert.ok(page.includes(`<option>${okDay}</option>`) && page.includes('お休みの日は選べません'));
  assert.throws(() => forms.submitAnswer(db, form, { q0: '山田', q1: bd.labelOf(offYmd) }, null), /定休日のため/, 'お休みの日は受け付けない');
  const r = forms.submitAnswer(db, form, { q0: '山田', q1: okDay }, null);
  assert.ok(r.answer_id);
  assert.strictEqual(JSON.parse(db.prepare('SELECT answers_json j FROM form_answers WHERE id=?').get(r.answer_id).j)['受け取り日'], okDay);
  assert.ok(forms.renderErrorPage('x<b>', '店').includes('x&lt;b&gt;') && forms.renderErrorPage('x', '店').includes('戻って選び直す'), '理由と戻るボタン');
  assert.strictEqual(require('../src/reservations').pickKeys(f.fields).date, '受け取り日', '予約一覧でも受け取り日として扱う');

  // このフォームだけ選べない日（お店のお休みとは別。2026-12-14 モンテローザ様 ホールケーキのクリスマス3日間）
  const days0 = bd.availableDates(form.closed_dates);
  const offY = days0[1].ymd;
  forms.updateForm(db, TENANT, f.id, { fields: f.fields.map((x) => (x.type === 'date' ? { ...x, off: [offY, 'x'] } : x)) });
  const fo = forms.getForm(db, TENANT, f.id);
  assert.deepStrictEqual(fo.fields[1].off, [offY], '選べない日が保存される（日付でない物は捨てる）');
  const formO = { ...fo, closed_dates: form.closed_dates };
  const pageO = forms.renderPublicPage(formO, '店');
  assert.ok(!pageO.includes(`<option>${bd.labelOf(offY)}</option>`) && pageO.includes(`<option>${days0[0].label}</option>`), 'その日だけ選択肢から消え、ほかの日は残る');
  assert.throws(() => forms.submitAnswer(db, formO, { q0: '山田', q1: bd.labelOf(offY) }, null), /このフォームではご予約を承っておりません/, '古い画面から送られても止める');
  assert.ok(forms.submitAnswer(db, formO, { q0: '鈴木', q1: days0[0].label }, null).answer_id, 'ほかの日は受け付ける');
  assert.ok(forms.renderPublicPage(form, '店').includes(`<option>${bd.labelOf(offY)}</option>`), 'お店のお休み（ほかのフォーム）には影響しない');
});

await check('1回の予約で複数の種類（ケーキごとに台数を選ぶ）・まとめて1件で見える（2026-10-11 岡田さんのご要望）', () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const Q = ['1台', '2台', '3台'];
  const f = forms.createForm(db, TENANT, { name: 'xmas4', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '生クリーム 5号 4,700円', type: 'qty', options: Q, required: true },
    { label: 'フレジェ 15cm角 5,720円', type: 'qty', options: Q, required: true },
    { label: 'バスクチーズ 5号 3,600円', type: 'qty', options: Q, required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日（木）'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00'], required: true },
  ] });
  assert.strictEqual(f.fields[2].type, 'qty', '数の項目を保存できる');
  const page = forms.renderPublicPage({ ...f, fields: f.fields }, '店');
  assert.ok(page.includes('ご希望の数をお選びください') && (page.match(/class="qrow"/g) || []).length === 3, '商品ごとに数を選ぶ行');
  const put = (b) => forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: '山田', q1: '090', q5: '12月24日（木）', q6: '10:00〜12:00', ...b }, null);
  assert.throws(() => put({}), /1つ以上/, '何も選ばないと送れない');
  assert.throws(() => put({ q2: '9台' }), /1つ以上/, '選択肢にない数は入らない');
  const a = put({ q2: '2台', q4: '1台' });
  put({ q3: '3台' });
  const data = rsv.listForForm(db, TENANT, f.id);
  const r = data.rows.find((x) => x.id === a.answer_id);
  assert.deepStrictEqual(r.lines, ['生クリーム 5号 4,700円　2台', 'バスクチーズ 5号 3,600円　1台'], '1件の予約に2種類');
  assert.strictEqual(r.qty, 3);
  const sum = rsv.summarize(data.rows);
  const cell = sum.table['12月24日（木）|10:00〜12:00'];
  assert.strictEqual(cell['生クリーム 5号 4,700円'], 2); assert.strictEqual(cell['フレジェ 15cm角 5,720円'], 3); assert.strictEqual(cell['バスクチーズ 5号 3,600円'], 1, '種類ごとに台数で数える');
  const html = rsv.renderStaffPage({ tenantName: 'x', form: data.form, rows: data.rows, actionBase: '' });
  assert.ok(html.includes('生クリーム 5号 4,700円　2台<br>バスクチーズ 5号 3,600円　1台'), '一覧では1枚のカードにまとめて出る');
  assert.ok(html.includes('6台'), '集計は台数');
  const paid = rsv.buildPaidText(r);
  assert.ok(paid.includes('・生クリーム 5号 4,700円　2台\n・バスクチーズ 5号 3,600円　1台\n'), 'お客様への文面は1種類1行');
  assert.ok(require('../src/payreminder').buildText({ title: 't' }, r).includes('・バスクチーズ 5号 3,600円　1台'), '未払いのお知らせも');
  const conf = forms.buildConfirmText({ ...f, fields: f.fields }, { answers: JSON.parse(db.prepare('SELECT answers_json j FROM form_answers WHERE id=?').get(a.answer_id).j), receipt_no: 'X' });
  assert.ok(conf.includes('・生クリーム 5号 4,700円: 2台') && !conf.includes('フレジェ'), '受付のLINEには選んだものだけ');

  // 変更：種類を足す・減らす
  const ed = rsv.renderEditPage({ tenantName: 'x', form: data.form, row: r, actionBase: '' });
  assert.ok(ed.includes('<option selected>2台</option>') && ed.includes('－（なし）'), '変更画面で数を選び直せる');
  const body = { q0: '山田', q1: '090', q2: '', q3: '1台', q4: '1台', q5: '12月24日（木）', q6: '10:00〜12:00' };
  const res = rsv.applyEdit(db, TENANT, f.id, a.answer_id, body);
  assert.deepStrictEqual(res.row.lines, ['フレジェ 15cm角 5,720円　1台', 'バスクチーズ 5号 3,600円　1台'], '生クリームをやめてフレジェを足せる');
  assert.throws(() => rsv.applyEdit(db, TENANT, f.id, a.answer_id, { ...body, q3: '', q4: '' }), /1つ以上/, '全部なしにはできない');

  // 完売：欄は消さずに「受付終了」にする（2026-12-05 モンテローザ様：バスクチーズ完売）
  const closedFields = f.fields.map((x) => (x.label.startsWith('バスクチーズ') ? { ...x, closed: true } : x));
  const up = forms.updateForm(db, TENANT, f.id, { fields: closedFields });
  assert.ok(!up.error && forms.getForm(db, TENANT, f.id).fields[4].closed === true, '受付終了の印が保存される');
  const f2 = forms.getForm(db, TENANT, f.id);
  const page2 = forms.renderPublicPage({ ...f2, fields: f2.fields }, '店');
  assert.ok(!page2.includes('バスクチーズ') && (page2.match(/class="qrow"/g) || []).length === 2 && page2.includes('name="q5"'), '予約画面に出ない・ほかの欄の番号はそのまま');
  const put2 = (b) => forms.submitAnswer(db, { ...f2, fields: f2.fields }, { q0: '田中', q1: '080', q5: '12月24日（木）', q6: '10:00〜12:00', ...b }, null);
  assert.throws(() => put2({ q4: '1台' }), /1つ以上/, '古い画面からバスクチーズだけ送られても受け付けない');
  const b2 = put2({ q2: '1台', q4: '1台' });
  assert.strictEqual(JSON.parse(db.prepare('SELECT answers_json j FROM form_answers WHERE id=?').get(b2.answer_id).j)['バスクチーズ 5号 3,600円'], '', 'ほかと一緒に送られてもバスクチーズは入らない');
  const data2 = rsv.listForForm(db, TENANT, f.id);
  assert.deepStrictEqual(data2.rows.find((x) => x.id === a.answer_id).lines, ['フレジェ 15cm角 5,720円　1台', 'バスクチーズ 5号 3,600円　1台'], '前の予約のバスクチーズは一覧に残る');
  assert.strictEqual(rsv.summarize(data2.rows).table['12月24日（木）|10:00〜12:00']['バスクチーズ 5号 3,600円'], 1, '集計にも残る');
  const ed2 = rsv.renderEditPage({ tenantName: 'x', form: data2.form, row: data2.rows.find((x) => x.id === a.answer_id), actionBase: '' });
  assert.ok(ed2.includes('バスクチーズ 5号 3,600円（受付終了）'), 'お店の変更画面では残して「受付終了」と出る');

  // 満席：12月24日の10:00〜12:00だけ選べなくする（2026-12-12 モンテローザ様）
  const f3fields = forms.getForm(db, TENANT, f.id).fields.map((x) => (x.label === '受け取り時間帯' ? { ...x, full: [{ date: '12月24日（木）', option: '10:00〜12:00' }, { date: 'x', option: '無い選択肢' }] } : x));
  forms.updateForm(db, TENANT, f.id, { fields: f3fields });
  const f3 = forms.getForm(db, TENANT, f.id);
  assert.deepStrictEqual(f3.fields[6].full, [{ date: '12月24日（木）', option: '10:00〜12:00' }], '満席の組が保存される（選択肢にない物は捨てる）');
  const page3 = forms.renderPublicPage({ ...f3, fields: f3.fields }, '店');
  assert.ok(page3.includes('data-dateq="q5"') && page3.includes('data-full='), '画面に満席の組と日にちの欄が渡る');
  const put3 = (b) => forms.submitAnswer(db, { ...f3, fields: f3.fields }, { q0: '佐藤', q1: '070', q2: '1台', q5: '12月24日（木）', q6: '10:00〜12:00', ...b }, null);
  assert.throws(() => put3({}), /満席/, '満席の日にち×時間帯は受け付けない');
  assert.ok(put3({ q5: '12月25日（金）' }).answer_id, 'ほかの日の同じ時間帯は受け付ける');
  assert.ok(put3({ q6: '12:00〜14:00' }).answer_id, '同じ日のほかの時間帯は止めない');
});

await check('予約の台数・受付開始前・フォーム上の画像（2026-10-11 モンテローザ様のケーキ確定）', () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: 'xmas3', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: 'ご希望のケーキ', type: 'radio', options: ['フレジェ 15cm角 5,720円', 'バスクチーズ 5号 3,600円'], required: true },
    { label: '台数', type: 'select', options: ['1台', '2台', '3台'], required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日（木）'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00'], required: true },
  ] });
  const put = (n, k, q) => forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '090', q2: k, q3: q, q4: '12月24日（木）', q5: '10:00〜12:00' }, null);
  put('山田', 'フレジェ 15cm角 5,720円', '2台'); put('佐藤', 'フレジェ 15cm角 5,720円', '1台'); put('鈴木', 'バスクチーズ 5号 3,600円', '3台');
  const data = rsv.listForForm(db, TENANT, f.id);
  assert.strictEqual(data.keys.item, 'ご希望のケーキ', '台数をケーキの項目と取り違えない');
  assert.deepStrictEqual(data.rows.map((r) => r.qty), [2, 1, 3]);
  assert.strictEqual(rsv.qtyOf('２台'), 2, '全角でも読める'); assert.strictEqual(rsv.qtyOf(''), 1);
  const sum = rsv.summarize(data.rows);
  assert.strictEqual(sum.table['12月24日（木）|10:00〜12:00']['フレジェ 15cm角 5,720円'], 3, '台数で数える');
  const html = rsv.renderStaffPage({ tenantName: 'x', form: data.form, rows: data.rows, actionBase: '' });
  assert.ok(html.includes('6台') && html.includes('台数') && html.includes('フレジェ 15cm角 5,720円　2台'), '一覧に台数');
  assert.ok(rsv.buildPaidText(data.rows[0]).includes('2台'), 'お客様への文面にも台数');
  assert.ok(require('../src/payreminder').buildText({ title: 't' }, data.rows[0]).includes('2台'), '未払いのお知らせにも台数');

  // 受付開始前
  const opens = Date.parse('2026-11-01T00:00:00+09:00');
  forms.updateForm(db, TENANT, f.id, { opens_at: opens, image_url: 'https://keiro.s-toru.com/img/img_x' });
  const ff = db.prepare('SELECT * FROM forms WHERE id=?').get(f.id);
  assert.ok(rsv.isNotOpenYet(ff, opens - 1) && !rsv.isNotOpenYet(ff, opens), '11/1 0時から受け付ける');
  const page = rsv.renderClosedPage(ff, '店', { notOpen: true });
  assert.ok(page.includes('11月1日（日）から') && page.includes('img_x'), '開始日とケーキの画像を出す');
  assert.ok(forms.renderPublicPage({ ...ff, fields: f.fields }, '店').includes('class="hero"'), 'フォームの上に画像');
  forms.updateForm(db, TENANT, f.id, { image_url: 'javascript:alert(1)' });
  assert.strictEqual(db.prepare('SELECT image_url FROM forms WHERE id=?').get(f.id).image_url, null, 'https以外の画像は入れない');
});

await check('予約内容の変更: 日時・商品をスタッフが変える・変更前を残す・選択肢外は断る（2026-10-11 モンテローザ様のご質問）', () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: 'xmas2', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日', '12月25日'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00', '14:00〜16:00'], required: true },
    { label: 'ケーキの種類', type: 'radio', options: ['生クリーム5号', '生チョコ4号'], required: true },
    { label: 'オプション', type: 'checkbox', options: ['ろうそく', 'プレート'] },
  ] });
  const a = forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: '山田', q1: '090-0000-0000', q2: '12月24日', q3: '14:00〜16:00', q4: '生クリーム5号', q5: ['ろうそく'] }, null);
  const row = rsv.listForForm(db, TENANT, f.id).rows[0];
  const html = rsv.renderEditPage({ tenantName: '<b>店</b>', form: f, row, actionBase: '/staff/x/forms/' + f.id });
  assert.ok(html.includes('<option selected>12月24日</option>') && html.includes('value="ろうそく" checked'), '今の内容が入った状態で開く');
  assert.ok(!html.includes('<b>店</b>'), 'お店の名前はエスケープ');

  const body = { q0: '山田', q1: '090-0000-0000', q2: '12月25日', q3: '10:00〜12:00', q4: '生チョコ4号', q5: ['ろうそく', 'プレート'] };
  const r = rsv.applyEdit(db, TENANT, f.id, a.answer_id, body, 1000);
  assert.deepStrictEqual(r.changed, ['受け取り日', '受け取り時間帯', 'ケーキの種類', 'オプション'], '変わった項目だけ');
  assert.strictEqual(r.row.date, '12月25日'); assert.strictEqual(r.row.item, '生チョコ4号');
  assert.strictEqual(r.row.no, a.receipt_no, '受付番号は変わらない');
  assert.strictEqual(r.row.changedAt, 1000, '一覧に「変更しました」が出る');
  const hist = db.prepare('SELECT * FROM form_answer_changes WHERE answer_id=?').all(a.answer_id);
  assert.strictEqual(hist.length, 1);
  assert.strictEqual(JSON.parse(hist[0].before_json)['受け取り日'], '12月24日', '変更前の内容を残す');
  const txt = rsv.buildChangedText(r.row);
  assert.ok(txt.includes('変更') && txt.includes(a.receipt_no) && txt.includes('12月25日') && txt.includes('生チョコ4号'), 'お客様への文面に新しい内容');
  assert.ok(rsv.renderStaffPage({ tenantName: 'x', form: f, rows: [r.row], actionBase: '' }).includes('内容を変更'), '一覧に変更の入口');

  assert.deepStrictEqual(rsv.applyEdit(db, TENANT, f.id, a.answer_id, body, 2000).changed, [], '同じ内容なら何も残さない');
  assert.throws(() => rsv.applyEdit(db, TENANT, f.id, a.answer_id, { ...body, q2: '12月31日' }), /選択肢にない/, '選択肢にない日は断る');
  assert.throws(() => rsv.applyEdit(db, TENANT, f.id, a.answer_id, { ...body, q0: ' ' }), /空にできません/, '必須は空にできない');
  assert.strictEqual(rsv.applyEdit(db, 'tnt_other', f.id, a.answer_id, body).ok, false, '別のお店の予約は変えられない');
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM form_answer_changes').get().c, 1);
});

await check('予約一覧: 代済／代未・日にち時間帯の集計・締め切り・スタッフ用の鍵（2026-10-09 クリスマス前払い）', () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: 'xmas', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日', '12月25日'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00', '14:00〜16:00'], required: true },
    { label: 'ケーキの種類', type: 'radio', options: ['生クリーム5号', '生チョコ4号'], required: true },
  ] });
  const put = (n, d, t, k) => forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '090-0000-0000', q2: d, q3: t, q4: k }, null);
  const a1 = put('山田', '12月24日', '14:00〜16:00', '生クリーム5号');
  put('佐藤', '12月24日', '14:00〜16:00', '生チョコ4号');
  put('鈴木', '12月25日', '10:00〜12:00', '生クリーム5号');
  const data = rsv.listForForm(db, TENANT, f.id);
  assert.strictEqual(data.rows.length, 3);
  assert.deepStrictEqual(data.rows.map((r) => r.name), ['山田', '佐藤', '鈴木'], '受け取り日時の順');
  assert.strictEqual(data.rows[0].no, a1.receipt_no, '受付番号は確認のLINEと同じ');
  const sum = rsv.summarize(data.rows);
  assert.strictEqual(sum.table['12月24日|14:00〜16:00']['生クリーム5号'], 1);
  assert.strictEqual(sum.table['12月24日|14:00〜16:00']['生チョコ4号'], 1, '日にち×時間帯×種類で数える');

  assert.ok(rsv.markPaid(db, TENANT, a1.answer_id, Date.now()), '代済にできる');
  assert.ok(!rsv.markPaid(db, TENANT, a1.answer_id, Date.now()), '二度押しでは二度送らない');
  const after = rsv.listForForm(db, TENANT, f.id);
  assert.ok(after.rows.find((r) => r.id === a1.answer_id).paidAt > 0);
  const paidText = rsv.buildPaidText(after.rows[0]);
  assert.ok(paidText.includes('お支払いを確認しました') && paidText.includes(a1.receipt_no), 'お客様への文面に受付番号');
  assert.ok(rsv.unmarkPaid(db, TENANT, a1.answer_id), '押し間違えは戻せる');

  const html = rsv.renderStaffPage({ tenantName: 'テスト店', form: data.form, rows: data.rows, actionBase: '/staff/x/forms/' + f.id });
  assert.ok(html.includes('代済にする') && html.includes('代未') && html.includes('日にち・時間帯ごとの件数'), '一覧に必要な要素がある');
  assert.ok(!/<script>alert/.test(rsv.renderStaffPage({ tenantName: '<script>alert(1)</script>', form: data.form, rows: [], actionBase: '' })), 'お店の名前はエスケープ');

  // スタッフ用の鍵は、お客様向けの public_token と別
  const tok = rsv.ensureStaffToken(db, TENANT);
  const t = db.prepare('SELECT public_token, staff_token FROM tenants WHERE id=?').get(TENANT);
  assert.ok(tok && tok.length >= 20 && tok === t.staff_token && tok !== t.public_token, 'スタッフ用は別の鍵');
  assert.strictEqual(rsv.ensureStaffToken(db, TENANT), tok, '二度目は同じ鍵');

  // 締め切り
  assert.ok(!rsv.isClosed({ closes_at: null }), '締切なし');
  const closesAt = Date.parse('2026-12-16T00:00:00+09:00');
  forms.updateForm(db, TENANT, f.id, { closes_at: closesAt });
  const ff = db.prepare('SELECT * FROM forms WHERE id=?').get(f.id);
  assert.ok(!rsv.isClosed(ff, Date.parse('2026-12-15T23:59:00+09:00')), '12/15のうちは受け付ける');
  assert.ok(rsv.isClosed(ff, closesAt), '12/16 0時で締め切る');
  assert.ok(rsv.renderClosedPage(ff, 'テスト店').includes('受付は終了しました'));
});

await check('通知先の合言葉: 登録済みは上書きしない・1回で消える・発行した合言葉だけ変更に使える（2026-10-09）', () => {
  const oc = require('../src/ownerclaim');
  const db = freshDb();
  const get = () => db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  // 旧来の合言葉（手で設定・推測できる）：未登録なら1回だけ使える
  db.prepare("UPDATE tenants SET owner_claim_code='通知先登録', owner_line_user_id=NULL WHERE id=?").run(TENANT);
  assert.strictEqual(oc.tryClaim(db, get(), 'Uowner', 'こんにちは'), null, '合言葉以外は無関係');
  assert.ok(oc.tryClaim(db, get(), 'Uowner', '通知先登録').claimed, '未登録なら登録できる');
  assert.strictEqual(get().owner_line_user_id, 'Uowner');
  assert.strictEqual(get().owner_claim_code, null, '使ったら消える');
  assert.strictEqual(oc.tryClaim(db, get(), 'Ucustomer', '通知先登録'), null, 'お客様が送っても乗っ取れない');

  // 2026-09の状態を再現：登録済みなのに合言葉が残っている
  db.prepare("UPDATE tenants SET owner_claim_code='通知先登録' WHERE id=?").run(TENANT);
  assert.strictEqual(oc.tryClaim(db, get(), 'Ucustomer', '通知先登録'), null, '登録済みは上書きしない');
  assert.strictEqual(get().owner_line_user_id, 'Uowner', '店主のまま');

  // 管理画面から発行した合言葉：24時間だけ、変更に使える
  const now = Date.now();
  const { code } = oc.issueCode(db, TENANT, now);
  assert.ok(/^通知先登録-[A-Z2-9]{4}$/.test(code), '推測できない形');
  assert.strictEqual(oc.tryClaim(db, get(), 'Unewphone', code, now + 25 * 3600e3), null, '24時間を過ぎたら使えない');
  const { code: c2 } = oc.issueCode(db, TENANT, now);
  assert.ok(oc.tryClaim(db, get(), 'Unewphone', c2, now + 60e3).claimed, '発行した合言葉なら変更できる');
  assert.strictEqual(get().owner_line_user_id, 'Unewphone');
  assert.strictEqual(oc.tryClaim(db, get(), 'Ucustomer', c2, now + 120e3), null, '一度使った合言葉はもう使えない');
});

await check('予約のキャンセル: 消さずに「キャンセル」へ移す・集計と未払いのお知らせから外す・取り消せる（2026-11-01 岡田さん）', async () => {
  const pr = require('../src/payreminder');
  const rsv = require('../src/reservations');
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_channel_access_token='tok' WHERE id=?").run(TENANT);
  const Q = ['1台', '2台'];
  const f = forms.createForm(db, TENANT, { name: 'xmasc', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '生クリーム 5号 4,700円', type: 'qty', options: Q, required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日（木）'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00'], required: true },
  ] });
  const ins = (n, uid) => {
    const r = forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '090', q2: '2台', q3: '12月24日（木）', q4: '10:00〜12:00' }, null);
    db.prepare('UPDATE form_answers SET line_user_id=? WHERE id=?').run(uid, r.answer_id); return r;
  };
  const a = ins('山田', 'Ua'); ins('佐藤', 'Ub');
  assert.ok(rsv.markCancelled(db, TENANT, a.answer_id, Date.parse('2026-11-02T10:00:00+09:00')), 'キャンセルにできる');
  assert.ok(!rsv.markCancelled(db, TENANT, a.answer_id, Date.now()), '二度押しでは二度送らない');
  assert.ok(!rsv.markCancelled(db, 'tnt_other', a.answer_id, Date.now()), '別のお店の予約は変えられない');
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM form_answers WHERE form_id=?').get(f.id).c, 2, '予約は消えない');
  const data = rsv.listForForm(db, TENANT, f.id);
  const row = data.rows.find((r) => r.id === a.answer_id);
  assert.ok(row.cancelledAt > 0);
  const text = rsv.buildCancelledText(row);
  assert.ok(text.includes('キャンセルを承りました') && text.includes(a.receipt_no) && text.includes('2台'), 'お客様への文面に受付番号と内容');

  const html = rsv.renderStaffPage({ tenantName: '店', form: data.form, rows: data.rows, actionBase: '/staff/x/forms/' + f.id });
  assert.ok(/ご予約<b>1<\/b>/.test(html) && /代未<b>1<\/b>/.test(html), '件数・代未はキャンセルを数えない');
  assert.ok(html.includes('キャンセル1</button>') && html.includes('/uncancel') && html.includes('/cancel"'), 'キャンセルの札・取り消し・キャンセルの入口');
  const tbl = html.slice(html.indexOf('<h2>'));
  assert.ok(tbl.includes('<td class="n">2台</td>') && !tbl.includes('4台'), '台数の集計はキャンセルを外す');

  const cp = rsv.renderCancelPage({ tenantName: '<b>店</b>', row: { ...row, paidAt: Date.now() }, actionBase: '/staff/x/forms/' + f.id });
  assert.ok(cp.includes('キャンセルにする') && cp.includes('代済です') && cp.includes('checked') && !cp.includes('<b>店</b>'), '確かめ画面：代済の注意・LINEのお知らせ・エスケープ');

  forms.updateForm(db, TENANT, f.id, { remind_dates: '2026-12-16', pay_due_at: Date.parse('2026-12-20T23:59:00+09:00') });
  const sentTo = [];
  await pr.processPaymentReminders(db, { now: Date.parse('2026-12-16T10:05:00+09:00'), push: async (tk, uid) => { sentTo.push(uid); return { ok: true }; } });
  assert.deepStrictEqual(sentTo, ['Ub'], 'キャンセルの方には未払いのお知らせを送らない');

  assert.ok(rsv.unmarkCancelled(db, TENANT, a.answer_id), '押し間違えは戻せる');
  assert.strictEqual(rsv.listForForm(db, TENANT, f.id).rows.find((r) => r.id === a.answer_id).cancelledAt, null);
});

await check('予約の二重送信: 送信後の画面を開き直しても同じ予約は増えない・お知らせも二度送らない・中身を変えれば新しい予約（2026-12-04 モンテローザ様）', async () => {
  const config = require('../src/config');
  const rsv = require('../src/reservations');
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: 'xmasd', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true },
    { label: 'バスクチーズ 5号 3,600円', type: 'qty', options: ['1台', '2台'], required: true },
    { label: '受け取り日', type: 'radio', options: ['12月25日（金）'], required: true },
  ] });
  const form = { ...f, fields: f.fields };
  const U = signToken(config.secret, { t: TENANT, u: 'Udup', iat: Date.now() });
  const count = () => db.prepare('SELECT COUNT(*) c FROM form_answers WHERE form_id=?').get(f.id).c;
  const page = forms.renderPublicPage(form, '店');
  const k = (page.match(/name="_k" value="([0-9a-f]{24})"/) || [])[1];
  assert.ok(k, '画面ごとの合言葉が入る');
  assert.notStrictEqual(k, (forms.renderPublicPage(form, '店').match(/name="_k" value="([0-9a-f]+)"/) || [])[1], '合言葉は開くたびに変わる');
  const body = { _k: k, q0: '藤田', q1: '1台', q2: '12月25日（金）' };
  const a = forms.submitAnswer(db, form, body, U);
  assert.ok(!a.duplicate && count() === 1);
  const b = forms.submitAnswer(db, form, body, U);
  assert.ok(b.duplicate && b.receipt_no === a.receipt_no && count() === 1, '同じ画面からの同じ送信は増えない（同じ受付番号を返す）');
  const c = forms.submitAnswer(db, form, { ...body, q1: '2台' }, U);
  assert.ok(!c.duplicate && count() === 2, '戻って中身を変えた送信は新しい予約');
  // 合言葉のない古い画面：同じ方・同じ中身は増えない／キャンセル後は入れ直せる／LINEで分からない方は止めない
  const old = { q0: '川上', q1: '1台', q2: '12月25日（金）' };
  const o1 = forms.submitAnswer(db, form, old, U);
  const o2 = forms.submitAnswer(db, form, old, U);
  assert.ok(!o1.duplicate && o2.duplicate && o2.receipt_no === o1.receipt_no && count() === 3, '古い画面の開き直しでも増えない');
  rsv.markCancelled(db, TENANT, o1.answer_id, Date.now());
  assert.ok(!forms.submitAnswer(db, form, old, U).duplicate && count() === 4, 'キャンセルにした後の同じ予約は受け付ける');
  forms.submitAnswer(db, form, old, null); forms.submitAnswer(db, form, old, null);
  assert.strictEqual(count(), 6, 'LINEで分からない方の合言葉なしの送信は止めない');
  const live = forms.submitAnswer(db, form, { ...old, q0: '時末' }, U);
  assert.ok(!live.duplicate && count() === 7);
  assert.ok(forms.submitAnswer(db, form, { ...old, q0: '時末', _k: 'zzz' }, U).duplicate && count() === 7, '戻って開き直した画面から、すぐに同じ中身を送っても増えない');
  db.prepare('UPDATE form_answers SET created_at = created_at - 11 * 60000 WHERE id = ?').run(live.answer_id);
  assert.ok(!forms.submitAnswer(db, form, { ...old, q0: '時末', _k: 'yyy' }, U).duplicate && count() === 8, '10分を過ぎてから新しい画面で同じ中身を送るのは新しい予約');

  // 画面の動き：送信→「送信しました」へ移る（開き直しは表示だけ）。二度目はお客様にもお店にも送らない
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', owner_line_user_id='Uowner' WHERE id=?").run(TENANT);
  const { createApp } = require('../src/app');
  const line = require('../src/line'); const savedPush = line.pushMessage; const sent = [];
  line.pushMessage = async (tk, uid, text) => { sent.push({ uid, text: String(text) }); return { ok: true }; };
  const server = createApp(db).listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const html = await (await fetch(`${base}/f/${f.id}`)).text();
    const k2 = html.match(/name="_k" value="([0-9a-f]+)"/)[1];
    const post = () => fetch(`${base}/f/${f.id}?u=${encodeURIComponent(U)}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ _k: k2, q0: '西岡', q1: '1台', q2: '12月25日（金）' }).toString() });
    const before = count();
    const r1 = await post();
    assert.strictEqual(r1.status, 303); const loc = r1.headers.get('location');
    assert.ok(/^\/f\/frm_[0-9a-f]+\/done\?n=[0-9A-F]{6}&p=1$/.test(loc), '送信後は完了の画面へ移す: ' + loc);
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(count(), before + 1);
    assert.strictEqual(sent.filter((x) => x.uid === 'Udup').length, 1, 'お客様へ受付の文を1通');
    assert.strictEqual(sent.filter((x) => x.uid === 'Uowner').length, 1, 'お店へ新着を1通');
    const r2 = await post();
    assert.strictEqual(r2.status, 303); assert.strictEqual(r2.headers.get('location'), loc, '同じ送信は同じ受付番号の画面へ');
    await new Promise((r) => setTimeout(r, 50));
    assert.strictEqual(count(), before + 1, '同じ送信がもう一度届いても増えない');
    assert.strictEqual(sent.length, 2, '二度目はお客様にもお店にも送らない');
    const d1 = await fetch(base + loc); const dh = await d1.text();
    assert.ok(d1.status === 200 && dh.includes('送信しました') && dh.includes(loc.match(/n=([0-9A-F]{6})/)[1]), '完了の画面に受付番号');
    await fetch(base + loc); await fetch(base + loc);
    assert.strictEqual(count(), before + 1, '完了の画面を何度開き直しても増えない');
    const x = await (await fetch(`${base}/f/${f.id}/done?n=%3Cscript%3E&p=1`)).text();
    assert.ok(!x.includes('<script>') && !x.includes('LINEにお送りしました'), '受付番号の欄に変な文字は出さない');
  } finally { server.close(); line.pushMessage = savedPush; }
});

await check('予約一覧の操作の履歴: 代済・戻す・キャンセル・来店済み・変更を時刻と端末つきで残す・画面にIPは出さない・前からの操作も写す（2026-12-04 モンテローザ様）', async () => {
  const rsv = require('../src/reservations');
  const { createApp } = require('../src/app');
  const db = freshDb();
  const f = forms.createForm(db, TENANT, { name: 'xmaso', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: 'フレジェ 15cm角 5,720円', type: 'qty', options: ['1台', '2台'], required: true },
    { label: '受け取り日', type: 'radio', options: ['12月23日（水）'], required: true },
  ] });
  const ins = (n) => forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '090', q2: '1台', q3: '12月23日（水）' }, null);
  const a = ins('坂本'); const b = ins('香川');
  assert.strictEqual(rsv.deviceLabel(null, null), '記録の開始前');
  const d1 = rsv.deviceLabel('203.0.113.7', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)');
  assert.ok(/^iPhone・[0-9A-F]{3}$/.test(d1) && !d1.includes('203.0.113.7'), '端末の種類＋記号（IPは出さない）: ' + d1);
  assert.notStrictEqual(d1, rsv.deviceLabel('198.51.100.9', 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)'), '回線が違えば記号が変わる');
  assert.ok(rsv.deviceLabel('203.0.113.7', 'Mozilla/5.0 (Windows NT 10.0)').startsWith('パソコン（Windows）'));

  const tok = rsv.ensureStaffToken(db, TENANT);
  const server = createApp(db).listen(0);
  try {
    const base = `http://127.0.0.1:${server.address().port}/staff/${tok}/forms/${f.id}`;
    const H = { 'User-Agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)', 'Content-Type': 'application/x-www-form-urlencoded' };
    // 名前を登録していない端末からの操作は、何も変えずに一覧へ戻す
    const r0 = await fetch(`${base}/answers/${a.answer_id}/paid`, { method: 'POST', redirect: 'manual', headers: H });
    assert.strictEqual(r0.status, 303); assert.ok(r0.headers.get('location').endsWith(`/forms/${f.id}`));
    assert.strictEqual(db.prepare('SELECT paid_at FROM form_answers WHERE id=?').get(a.answer_id).paid_at, null, '登録していない端末では代済にならない');
    const reg = await fetch(`${base.replace(/\/forms\/.*/, '')}/device`, { method: 'POST', redirect: 'manual', headers: H, body: new URLSearchParams({ name: '岡田', back: `/staff/${tok}/forms/${f.id}` }).toString() });
    assert.strictEqual(reg.status, 303);
    H.Cookie = reg.headers.get('set-cookie').split(';')[0];
    const post = (p, body) => fetch(`${base}/answers/${p}`, { method: 'POST', redirect: 'manual', headers: H, body: body || '' });
    assert.strictEqual((await post(`${a.answer_id}/paid`)).status, 303);
    assert.strictEqual((await post(`${a.answer_id}/paid`)).status, 303); // 二度押し
    await post(`${a.answer_id}/unpaid`); await post(`${a.answer_id}/unpaid`); // 戻す（2回目は何も変わらない）
    await post(`${b.answer_id}/came`); await post(`${b.answer_id}/notcame`);
    await post(`${b.answer_id}/cancel`, ''); await post(`${b.answer_id}/uncancel`);
    await post(`${a.answer_id}/edit`, new URLSearchParams({ q0: '坂本', q1: '090', q2: '2台', q3: '12月23日（水）' }).toString());
    const ops = rsv.listOps(db, TENANT, f.id);
    assert.deepStrictEqual(ops.map((o) => o.action).reverse(), ['paid', 'unpaid', 'came', 'notcame', 'cancel', 'uncancel', 'edit'], '変わったときだけ1件ずつ残る: ' + ops.map((o) => o.action).join(','));
    assert.ok(ops.every((o) => /^iPhone・[0-9A-F]{3}$/.test(o.device)), '端末つき');
    const paidAt = db.prepare("SELECT at FROM form_answer_ops WHERE action='paid'").get().at;
    const html = await (await fetch(base, { headers: H })).text();
    assert.ok(html.includes('岡田（iPhone・') && ops.every((o) => o.who === '岡田'), '履歴にお名前が残る');
    assert.ok(html.includes('操作の履歴') && html.includes('代済にした') && html.includes('キャンセルを取り消した') && html.includes('内容を変更した'), '一覧に履歴が出る');
    assert.ok(html.includes(`${a.receipt_no}　坂本 様`) && html.includes('iPhone・'), '受付番号・お名前・端末');
    assert.ok(!html.includes('127.0.0.1') && !html.includes('::1') && !html.includes('Mozilla/5.0'), '画面にIPや端末の細かい情報は出さない');
    assert.ok(html.includes(`href="/staff/${tok}/forms/${f.id}/answers/${b.answer_id}/paid">代済にする</a>`) && !html.includes(`/answers/${b.answer_id}/paid" onsubmit`), '一覧の「代済にする」は確かめの画面へ進む（その場では確定しない）');
    // 確かめの画面：開いただけでは代済にならない・お名前と合計が出る・同じ内容の予約があれば注意
    const c1 = ins('武田'); // 香川（b）と同じ内容・代未
    const pg = await fetch(`${base}/answers/${b.answer_id}/paid`, { headers: H }); const ph = await pg.text();
    assert.strictEqual(pg.status, 200);
    assert.strictEqual(db.prepare('SELECT paid_at FROM form_answers WHERE id=?').get(b.answer_id).paid_at, null, '確かめの画面を開いただけでは代済にならない');
    assert.ok(ph.includes('この方を代済にしますか') && ph.includes('香川 様') && ph.includes(`受付番号 ${b.receipt_no}`) && ph.includes('12月23日（水）'), 'お名前・受付番号・受け取り日');
    assert.ok(ph.includes('お支払いの合計<b>5,720円</b>'), '合計（金額×台数）');
    assert.ok(ph.includes('同じ内容のご予約が、ほかに1件あります（武田 様）'), '同じ内容の予約（代未）がほかにあれば注意: ' + (ph.match(/同じ内容[^<]*/) || [''])[0]);
    assert.ok(ph.includes('LINEと結び付いていないご予約です') && ph.includes('押さずに一覧に戻る'));
    assert.strictEqual(rsv.totalYen({ items: [{ name: '生クリーム 5号 4,700円', qty: 5 }, { name: 'バスク 3,600円', qty: 1 }] }), 27100);
    assert.strictEqual(rsv.totalYen({ items: [{ name: 'おまかせ', qty: 1 }] }), null, '金額が読めない商品があれば合計は出さない');
    const paidPg = await fetch(`${base}/answers/${c1.answer_id}/paid`, { method: 'POST', redirect: 'manual', headers: H });
    assert.strictEqual(paidPg.status, 303);
    assert.strictEqual((await fetch(`${base}/answers/${c1.answer_id}/paid`, { redirect: 'manual', headers: H })).status, 303, '代済の方の確かめ画面は一覧へ戻す');
    assert.strictEqual((await fetch(base.replace(tok, 'x'.repeat(24)), { headers: H })).status, 404, '合言葉が違えば履歴も見えない');
    void paidAt;
  } finally { server.close(); }

  // 履歴を取り始める前の操作：残っている時刻から写す（何度開いても増えない・あとからの操作と重ならない）
  const os = require('os'); const path = require('path'); const fs = require('fs');
  const file = path.join(os.tmpdir(), `keiro-ops-${Date.now()}.db`);
  try {
    let d = openDb(file);
    d.prepare(`INSERT INTO tenants (id, email, password_hash, name, role, status, webhook_token, trial_ends_at, created_at) VALUES (?, 'b@test.example', 'x', '店', 'tenant', 'active', 'whtok_b', ?, ?)`).run(TENANT, Date.now() + 864e5, Date.now());
    const g = forms.createForm(d, TENANT, { name: 'old', title: '予約', fields: [{ label: 'お名前', type: 'text', required: true }] });
    const x = forms.submitAnswer(d, { ...g, fields: g.fields }, { q0: '前から' }, null);
    d.prepare('UPDATE form_answers SET paid_at = 1000, picked_up_at = 3000 WHERE id = ?').run(x.answer_id);
    d.prepare('DELETE FROM form_answer_ops').run();
    d.close(); d = openDb(file); d.close(); d = openDb(file);
    const o = rsv.listOps(d, TENANT, g.id);
    assert.deepStrictEqual(o.map((r) => r.action), ['came', 'paid'], '前からの操作が写る・重ならない');
    assert.ok(o.every((r) => r.device === '記録の開始前'));
    const now = Date.now(); rsv.markCancelled(d, TENANT, x.answer_id, now); rsv.logOp(d, { tenantId: TENANT, formId: g.id, answerId: x.answer_id, action: 'cancel', at: now });
    d.close(); d = openDb(file);
    assert.strictEqual(rsv.listOps(d, TENANT, g.id).filter((r) => r.action === 'cancel').length, 1, 'あとからの操作は写しと重ならない');
    d.close();
  } finally { for (const e of ['', '-wal', '-shm']) { try { fs.unlinkSync(file + e); } catch { /* なし */ } } }
});

await check('予約一覧を使う端末: 初回はお名前の登録・新しい端末はお店と運営へ知らせる・知らせのリンクで止められる・止めた端末は開けない（2026-12-04）', async () => {
  const rsv = require('../src/reservations');
  const sdev = require('../src/staffdevice');
  const config = require('../src/config');
  const { createApp } = require('../src/app');
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_channel_access_token='tok', owner_line_user_id='Uowner' WHERE id=?").run(TENANT);
  const f = forms.createForm(db, TENANT, { name: 'xmasg', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '受け取り日', type: 'radio', options: ['12月23日（水）'], required: true } ] });
  const a = forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: '坂本', q1: '12月23日（水）' }, null);
  const tok = rsv.ensureStaffToken(db, TENANT);
  const line = require('../src/line'); const savedPush = line.pushMessage; const sent = [];
  line.pushMessage = async (tk, uid, text) => { sent.push({ uid, text: String(text) }); return { ok: true }; };
  const server = createApp(db).listen(0);
  try {
    const origin = `http://127.0.0.1:${server.address().port}`;
    const list = `/staff/${tok}/forms/${f.id}`;
    const UA = { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8)' };
    const first = await fetch(origin + list, { headers: UA });
    const fh = await first.text();
    assert.ok(first.status === 200 && fh.includes('お名前を入れてください') && !fh.includes('坂本'), '初めての端末には、予約を見せずにお名前の登録を出す');
    assert.strictEqual(first.headers.get('referrer-policy'), 'no-referrer'); assert.ok(/noindex/.test(first.headers.get('x-robots-tag')) && first.headers.get('cache-control') === 'no-store');
    const form = (b) => ({ method: 'POST', redirect: 'manual', headers: { ...UA, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(b).toString() });
    assert.strictEqual((await fetch(`${origin}/staff/${tok}/device`, form({ name: '   ', back: list }))).status, 400, '空のお名前は登録しない');
    const reg = await fetch(`${origin}/staff/${tok}/device`, form({ name: ' <b>岡田</b>  店長 ', back: 'https://evil.example/x' }));
    assert.strictEqual(reg.status, 200, '戻り先がこの店の一覧でなければ、そこへは飛ばさない');
    const cookie = reg.headers.get('set-cookie');
    assert.ok(/keiro_sd=/.test(cookie) && /HttpOnly/i.test(cookie) && /Path=\/staff/i.test(cookie) && /SameSite=Lax/i.test(cookie), '印はHttpOnly・/staff だけ');
    const C = { ...UA, Cookie: cookie.split(';')[0] };
    const dev = db.prepare('SELECT * FROM staff_devices WHERE tenant_id=?').get(TENANT);
    assert.strictEqual(dev.name, 'b岡田/b 店長', 'お名前から記号を外す');
    await new Promise((r) => setTimeout(r, 60));
    const own = sent.filter((x) => x.uid === 'Uowner');
    assert.ok(own.length === 1 && own[0].text.includes('新しい端末が登録されました') && own[0].text.includes('Android・') && own[0].text.includes('/staff-device/stop?t='), 'お店の通知先へ、止めるリンクつきで知らせる');
    assert.ok(db.prepare("SELECT 1 FROM ops_alerts WHERE kind='new_device'").get(), '運営への知らせを残す');
    const page = await (await fetch(origin + list, { headers: C })).text();
    assert.ok(page.includes('坂本') && page.includes('この端末：<b>b岡田/b 店長</b>') && page.includes('この一覧を使っている端末（1台）'), '登録後は一覧が開く');
    // 名前を変える（知らせは増えない）
    assert.strictEqual((await fetch(`${origin}/staff/${tok}/device`, { ...form({ name: 'レジのiPad', back: list }), headers: { ...C, 'Content-Type': 'application/x-www-form-urlencoded' } })).status, 303);
    await new Promise((r) => setTimeout(r, 30));
    assert.strictEqual(db.prepare('SELECT name FROM staff_devices WHERE id=?').get(dev.id).name, 'レジのiPad');
    assert.strictEqual(sent.filter((x) => x.uid === 'Uowner').length, 1);
    // 別の店の印・改ざんした印は通らない
    const forged = `keiro_sd=${signToken(config.secret, { d: dev.id, t: 'tnt_other', iat: Date.now() })}`;
    assert.ok((await (await fetch(origin + list, { headers: { ...UA, Cookie: forged } })).text()).includes('お名前を入れてください'));
    assert.ok((await (await fetch(origin + list, { headers: { ...UA, Cookie: C.Cookie + 'x' } })).text()).includes('お名前を入れてください'));
    // 知らせのリンクから止める
    const stopUrl = own[0].text.match(/(\/staff-device\/stop\?t=\S+)/)[1];
    assert.strictEqual((await fetch(`${origin}/staff-device/stop?t=bogus`)).status, 404);
    const sp = await (await fetch(origin + stopUrl)).text();
    assert.ok(sp.includes('この端末を止めますか') && sp.includes('レジのiPad'));
    assert.strictEqual(db.prepare('SELECT revoked_at FROM staff_devices WHERE id=?').get(dev.id).revoked_at, null, '開いただけでは止まらない');
    assert.ok((await (await fetch(origin + stopUrl, { method: 'POST' })).text()).includes('この端末を止めました'));
    const blocked = await fetch(origin + list, { headers: C });
    assert.ok(blocked.status === 403 && !(await blocked.text()).includes('坂本'), '止めた端末では一覧が開けない');
    const bp = await fetch(`${origin}${list}/answers/${a.answer_id}/paid`, { method: 'POST', redirect: 'manual', headers: C });
    assert.strictEqual(bp.status, 403); assert.strictEqual(db.prepare('SELECT paid_at FROM form_answers WHERE id=?').get(a.answer_id).paid_at, null, '止めた端末では代済にできない');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(db.prepare("SELECT 1 FROM ops_alerts WHERE kind='device_stopped'").get());
    assert.strictEqual(sdev.register(db, TENANT, 'x'.repeat(50), { headers: {} }).device.name.length, 20, 'お名前は20文字まで');
  } finally { server.close(); line.pushMessage = savedPush; }
});

await check('見張り: 重なっていそうな予約・お客様の不安の声・代済の取り消し・送れなかったLINEを運営へ（同じ内容は一度だけ・お名前は入れない）（2026-12-04）', async () => {
  const watch = require('../src/watch');
  const rsv = require('../src/reservations');
  const config = require('../src/config');
  const db = freshDb();
  db.prepare("UPDATE tenants SET name='洋菓子店', owner_line_user_id='Uowner' WHERE id=?").run(TENANT);
  const f = forms.createForm(db, TENANT, { name: 'xmasw', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '生クリーム 5号 4,700円', type: 'qty', options: ['1台', '5台'], required: false }, { label: '生クリーム 4号 3,760円', type: 'qty', options: ['1台'], required: false },
    { label: '受け取り日', type: 'radio', options: ['12月24日（木）', '12月25日（金）'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['16:00〜18:00'], required: true } ] });
  const form = { ...f, fields: f.fields };
  const tk = (u) => signToken(config.secret, { t: TENANT, u, iat: Date.now() });
  const ins = (n, ph, q5, q4, d, u, at) => { const r = forms.submitAnswer(db, form, { q0: n, q1: ph, q2: q5, q3: q4, q4: d, q5: '16:00〜18:00', _k: 'k' + Math.random().toString(36).slice(2) }, u ? tk(u) : null); db.prepare('UPDATE form_answers SET created_at=? WHERE id=?').run(at, r.answer_id); return r; };
  const T0 = Date.parse('2026-11-30T10:25:00+09:00');
  const k1 = ins('法人A', '086-000-1114', '5台', '1台', '12月24日（木）', 'Ukai', T0);
  const k2 = ins('法人A', '086-000-1114', '5台', '', '12月24日（木）', 'Ukai', T0 + 31000);   // 31秒後・中身が少し違う → 知らせる
  ins('河本', '090-1', '1台', '', '12月24日（木）', 'Ukawa', T0); ins('河本', '090-1', '1台', '', '12月25日（金）', 'Ukawa', T0 + 240000); // 別の受け取り日 → 知らせない
  const s1 = ins('時末', '090-2', '1台', '', '12月25日（金）', 'Utoki', T0); const s2 = ins('時末', '090-2', '1台', '', '12月25日（金）', 'Utoki', T0 + 3 * 3600000); // 中身が同じ → 知らせる
  ins('電話の方', '090-3333-4444', '1台', '', '12月24日（木）', 'Uowner', T0); const p2 = ins('電話の方', '090 3333 4444', '1台', '', '12月24日（木）', 'Uowner', T0 + 86400000); // 店が代わりに入力：電話番号で見る → 知らせる
  ins('別の方', '090-5555-6666', '1台', '', '12月24日（木）', 'Uowner', T0);                    // 店が入力した別の方 → 知らせない
  const cx = ins('取消', '090-7', '1台', '', '12月24日（木）', 'Ucx', T0); ins('取消', '090-7', '1台', '', '12月24日（木）', 'Ucx', T0 + 1000); rsv.markCancelled(db, TENANT, cx.answer_id, T0 + 2000); // 片方キャンセル済み → 知らせない
  const out = []; const mails = [];
  const opts = { now: T0 + 2 * 86400000, notifyOps: async (t) => { out.push(t); return { ok: true }; }, sendMail: async (m) => { mails.push(m); return { ok: true }; } };
  const r1 = await watch.scanDuplicates(db, opts);
  assert.strictEqual(r1.raised, 3, '知らせるのは3組: ' + out.map((x) => x.split('\n')[3]).join(' / '));
  assert.ok(out.some((x) => x.includes(k1.receipt_no) && x.includes(k2.receipt_no) && x.includes('31秒')), '31秒差で中身が違う組');
  assert.ok(out.some((x) => x.includes(s1.receipt_no) && x.includes(s2.receipt_no) && x.includes('すべて同じ')));
  assert.ok(out.some((x) => x.includes(p2.receipt_no)), 'お店が代わりに入れた予約は電話番号で見る');
  assert.ok(out.every((x) => x.includes('お店：洋菓子店') && !/法人A|時末|電話の方|086-000|090-/.test(x)), '知らせにお名前・電話番号を入れない');
  assert.strictEqual((await watch.scanDuplicates(db, opts)).raised, 0, '同じ組は二度知らせない');
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM ops_alerts WHERE sent_via='line'").get().c, 3);

  // お客様からの文
  const now = Date.now();
  const say = (txt, ago) => db.prepare("INSERT INTO inbox_messages (id, tenant_id, line_user_id, direction, text, read, created_at) VALUES (?, ?, 'Ux', 'in', ?, 0, ?)").run('ibx_' + Math.random().toString(36).slice(2), TENANT, txt, now - ago);
  say('クリスマスケーキ予約', 5000); say('キャンセル', 4000); say('ありがとうございました。当日よろしくお願いします', 3500);
  say('一応確認ですけど、クリスマスケーキ一台だけしか今のところ予約してませんが合っていますか？', 3000);
  say('支払っていないのに、お支払いを確認しましたと届きました', 2000); say('１台はキャンセルしてください。', 1000);
  say('三日前の、身に覚えのない予約', 3 * 86400000);
  out.length = 0;
  const r2 = await watch.scanInbox(db, { ...opts, now });
  assert.strictEqual(r2.raised, 3, 'ボタンの言葉・お礼・古い文は拾わない: ' + out.length);
  assert.ok(out.every((x) => x.includes('確かめたほうがよさそうな文')) && out.some((x) => x.includes('支払っていないのに')));
  say('やっぱり間違えて２回押したかもしれません', -1000);
  assert.strictEqual((await watch.scanInbox(db, { ...opts, now: now + 5000 })).raised, 1, '次の回は新しい文だけ');

  // LINEが届かなければ運営のメールへ／同じ内容は一度だけ／1日の上限
  const savedOp = config.operator.email; config.operator.email = 'ops@test.example';
  try {
    const o2 = { notifyOps: async () => ({ ok: false, skipped: true }), sendMail: async (m) => { mails.push(m); return { ok: true }; } };
    const a1 = await watch.raise(db, { tenantId: TENANT, kind: 'undo', key: 'undo:x', title: '代済が取り消されました（押し間違いの可能性）', lines: ['受付番号：ABC123'] }, o2);
    assert.ok(a1.raised && a1.via === 'mail' && mails.length === 1 && mails[0].to === 'ops@test.example' && mails[0].subject.includes('代済が取り消されました'));
    assert.strictEqual((await watch.raise(db, { tenantId: TENANT, kind: 'undo', key: 'undo:x', title: 't', lines: [] }, o2)).raised, false);
    for (let i = 0; i < watch.DAILY_CAP + 3; i++) await watch.raise(db, { tenantId: TENANT, kind: 'test', key: 'cap:' + i, title: 't', lines: [] }, o2);
    assert.ok(db.prepare("SELECT COUNT(*) c FROM ops_alerts WHERE sent_at IS NULL AND kind='test'").get().c >= 3, '1日の上限を超えた分は、表に残すだけ');
  } finally { config.operator.email = savedOp; }
});

await check('写真のカードで選ぶ一覧（menu）: 商品×サイズに展開・押して選ぶ画面・選ばなければ「ほかのご希望」が要る・一覧と合計・前の文字の予約も出る（2026-12-05 モンテローザ様 ホールケーキ）', async () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const menu = { label: 'ご希望のケーキ', type: 'menu', required: false, max: 5, or: 'その他のケーキ・飾りのご希望', products: [
    { name: '生クリームケーキ', image: 'https://example.com/a.jpg', desc: '苺をサンド', sizes: [{ label: '3号', note: '直径9cm', price: 1630 }, { label: '5号', note: '直径15cm', price: 3850 }] },
    { name: '生チョコ<b>', image: 'javascript:alert(1)', desc: '', sizes: [{ label: '4号', note: '', price: 3130 }, { label: '', price: 1 }] },
    { name: '', sizes: [{ label: '3号', price: 1 }] },
  ] };
  const f = forms.createForm(db, TENANT, { name: 'whole', title: 'ホールケーキのご予約', fields: [
    menu, { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '受け取り日', type: 'radio', options: ['12月10日（木）'], required: true },
    { label: 'その他のケーキ・飾りのご希望', type: 'textarea', required: false } ] });
  const saved = JSON.parse(db.prepare('SELECT fields_json FROM forms WHERE id=?').get(f.id).fields_json);
  assert.strictEqual(saved[0].type, 'menu'); assert.strictEqual(saved[0].products.length, 2, '名前のない商品は外す');
  assert.strictEqual(saved[0].products[1].image, '', 'https でない画像は外す'); assert.strictEqual(saved[0].products[1].sizes.length, 1, '名前のないサイズは外す');
  const ex = forms.expandFields(saved);
  assert.deepStrictEqual(ex.filter((x) => x.menu).map((x) => x.label), ['生クリームケーキ 3号（直径9cm） 1,630円', '生クリームケーキ 5号（直径15cm） 3,850円', '生チョコ<b> 4号 3,130円']);
  assert.deepStrictEqual(forms.expandFields(ex).map((x) => x.label), ex.map((x) => x.label), '展開済みを渡しても同じ');

  const page = forms.renderPublicPage({ ...f, fields: saved }, '店');
  assert.ok(page.includes('class="mcard"') && page.includes('ほしいサイズを押してください') && page.includes('id="mbar"') && page.includes('id="after-menu"'), 'カード・下の合計・入力へ進む');
  assert.ok(page.includes('<img src="https://example.com/a.jpg"') && !page.includes('javascript:alert') && !page.includes('生チョコ<b>') && page.includes('生チョコ&lt;b&gt;'), '画像はhttpsだけ・名前はエスケープ');
  assert.ok(page.includes('name="q0"') && page.includes('name="q2"') && page.includes('name="q3"') && page.includes('name="q6"') && page.includes('data-price="3850"'), '入力の番号は展開後の並び');
  assert.ok(!page.includes('ご希望の数をお選びください'), '前の「数を選ぶ」見出しは出さない');
  assert.ok(page.includes('ほかのケーキ・飾りのご希望は、下の「その他のケーキ・飾りのご希望」に'));

  const base = { q3: '岡田', q4: '090', q5: '12月10日（木）' };
  assert.throws(() => forms.submitAnswer(db, { ...f, fields: saved }, { ...base }, null), /ケーキを選ぶか、「その他のケーキ・飾りのご希望」にご記入ください/);
  const a = forms.submitAnswer(db, { ...f, fields: saved }, { ...base, q1: '2台', q2: '1台', _k: 'a1' }, null);
  const b = forms.submitAnswer(db, { ...f, fields: saved }, { ...base, q6: 'フルーツタルト5号', _k: 'b1' }, null);
  assert.ok(a.answers['生クリームケーキ 5号（直径15cm） 3,850円'] === '2台' && a.answers['生クリームケーキ 3号（直径9cm） 1,630円'] === '');
  assert.throws(() => forms.submitAnswer(db, { ...f, fields: saved }, { ...base, q1: '9台', _k: 'c1' }, null), /ケーキを選ぶか/, '選択肢にない台数は選ばなかった扱い');
  // 前の形（ケーキを文字で書いていた）の予約
  db.prepare('INSERT INTO form_answers (id, form_id, tenant_id, answers_json, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('fa_old000000001', f.id, TENANT, JSON.stringify({ 'お名前': '前の方', 'ご希望のケーキ（種類・サイズ・台数）': '生クリーム 6号 1台', '受け取り日': '12月10日（木）' }), Date.now());
  const data = rsv.listForForm(db, TENANT, f.id);
  const ra = data.rows.find((r) => r.id === a.answer_id), rb = data.rows.find((r) => r.id === b.answer_id), ro = data.rows.find((r) => r.id === 'fa_old000000001');
  assert.ok(ra.itemText.includes('生クリームケーキ 5号（直径15cm） 3,850円　2台') && ra.itemText.includes('生チョコ<b> 4号 3,130円　1台') && !ra.itemText.includes('3号（直径9cm）') && ra.qty === 3, ra.itemText);
  assert.strictEqual(rsv.totalYen(ra), 10830, '合計＝3,850×2＋3,130');
  assert.ok(rb.itemText.includes('その他のケーキ・飾りのご希望：フルーツタルト5号'), '「ほかのご希望」も一覧に出る');
  assert.ok(ro.itemText.includes('ご希望のケーキ（種類・サイズ・台数）：生クリーム 6号 1台'), '前の形の予約の中身も出る');
  const html = rsv.renderStaffPage({ tenantName: '店', form: data.form, rows: data.rows, actionBase: '/x', ops: [] });
  assert.ok(html.includes('生クリームケーキ 5号（直径15cm） 3,850円：2台'), '日にちごとの台数');
  const pp = rsv.renderPaidPage({ tenantName: '店', row: ra, actionBase: '/x', sameRows: [] });
  assert.ok(pp.includes('お支払いの合計<b>10,830円</b>'));
});

await check('お渡し当日の「来店済み」: LINEは送らず印を付ける・来店未／来店済と受け取り日で絞れる・戻せる・キャンセルには付かない（2026-11-12 岡田さん）', async () => {
  const rsv = require('../src/reservations');
  const db = freshDb();
  const Q = ['1台', '2台'];
  const f = forms.createForm(db, TENANT, { name: 'xmasp', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '電話番号', type: 'text', required: true },
    { label: '生クリーム 5号 4,700円', type: 'qty', options: Q, required: true },
    { label: '受け取り日', type: 'radio', options: ['12月24日（木）', '12月25日（金）'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['10:00〜12:00'], required: true },
  ] });
  const ins = (n, d) => forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '090', q2: '1台', q3: d, q4: '10:00〜12:00' }, null);
  const a = ins('山田', '12月24日（木）'); const b = ins('佐藤', '12月25日（金）'); const c = ins('鈴木', '12月24日（木）');
  rsv.markPaid(db, TENANT, a.answer_id, Date.now());
  const at = Date.parse('2026-12-24T10:15:00+09:00');
  assert.ok(rsv.markPickedUp(db, TENANT, a.answer_id, at), '来店済みにできる');
  assert.ok(!rsv.markPickedUp(db, TENANT, a.answer_id, Date.now()), '二度押しでは時刻を変えない');
  assert.ok(!rsv.markPickedUp(db, 'tnt_other', b.answer_id, Date.now()), '別のお店の予約は変えられない');
  rsv.markCancelled(db, TENANT, c.answer_id, Date.now());
  assert.ok(!rsv.markPickedUp(db, TENANT, c.answer_id, Date.now()), 'キャンセルの予約には付けない');
  const data = rsv.listForForm(db, TENANT, f.id);
  assert.strictEqual(data.rows.find((r) => r.id === a.answer_id).pickedUpAt, at);
  const html = rsv.renderStaffPage({ tenantName: '店', form: data.form, rows: data.rows, actionBase: '/staff/x/forms/' + f.id });
  assert.ok(/来店済<b>1<\/b>/.test(html) && /ご予約<b>2<\/b>/.test(html), '来店済の数（キャンセルは数えない）');
  assert.ok(html.includes('12/24 10:15 に来店（お渡し済み）') && html.includes('/notcame') && html.includes('<span class="b came">来店済</span>'), '来店済みの印・時刻・戻す');
  assert.ok(html.includes('/answers/' + b.answer_id + '/came') && html.includes('まだ代未です。お客様へのLINEは送りません'), '来店未の方に「来店済みにする」（代未なら確かめで知らせる）');
  assert.ok(!html.includes('/answers/' + c.answer_id + '/came"'), 'キャンセルの予約にはボタンを出さない');
  assert.ok(html.includes('data-v="0">来店未</button>') && html.includes('data-v="1">来店済</button>'), '来店未／来店済で絞れる');
  assert.ok(html.includes('<option value="12月24日（木）">12月24日（木）だけ</option>') && html.includes('data-date="12月25日（金）"'), '受け取り日で絞れる');
  assert.ok(rsv.unmarkPickedUp(db, TENANT, a.answer_id), '押し間違えは戻せる');
  assert.strictEqual(rsv.listForForm(db, TENANT, f.id).rows.find((r) => r.id === a.answer_id).pickedUpAt, null);
  assert.strictEqual(db.prepare('SELECT COUNT(*) c FROM form_answers WHERE form_id=?').get(f.id).c, 3, '予約は消えない');
});

await check('未払いのお知らせ: 決めた日の朝に代未の方だけへ1回・失敗は3回まで（2026-10-09 クリスマス前払い）', async () => {
  const pr = require('../src/payreminder');
  const rsv = require('../src/reservations');
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_channel_access_token='tok' WHERE id=?").run(TENANT);
  const f = forms.createForm(db, TENANT, { name: 'xmas', title: 'クリスマスケーキのご予約', fields: [
    { label: 'お名前', type: 'text', required: true }, { label: '受け取り日', type: 'radio', options: ['12月24日'], required: true },
    { label: '受け取り時間帯', type: 'radio', options: ['14:00〜16:00'], required: true }, { label: 'ケーキの種類', type: 'radio', options: ['生クリーム5号'], required: true },
  ] });
  const ins = (n, uid) => {
    const r = forms.submitAnswer(db, { ...f, fields: f.fields }, { q0: n, q1: '12月24日', q2: '14:00〜16:00', q3: '生クリーム5号' }, null);
    db.prepare('UPDATE form_answers SET line_user_id=? WHERE id=?').run(uid, r.answer_id); return r;
  };
  const paid = ins('山田', 'Upaid'); ins('佐藤', 'Uunpaid'); ins('電話の方', null);
  rsv.markPaid(db, TENANT, paid.answer_id, Date.now());
  forms.updateForm(db, TENANT, f.id, { remind_dates: '2026-12-16, 2026-12-19', pay_due_at: Date.parse('2026-12-20T23:59:00+09:00'),
    remind_text: '{title}のお支払いは{due}までです（ポイント2倍）。受付番号: {no}' });
  const sentTo = [];
  const push = async (tk, uid, text) => { sentTo.push({ uid, text }); return { ok: true }; };

  let r = await pr.processPaymentReminders(db, { now: Date.parse('2026-12-15T10:30:00+09:00'), push });
  assert.strictEqual(sentTo.length, 0, 'お知らせの日でなければ送らない');
  r = await pr.processPaymentReminders(db, { now: Date.parse('2026-12-16T09:00:00+09:00'), push });
  assert.strictEqual(sentTo.length, 0, '10時より前は送らない');
  r = await pr.processPaymentReminders(db, { now: Date.parse('2026-12-16T10:05:00+09:00'), push });
  assert.deepStrictEqual(sentTo.map((x) => x.uid), ['Uunpaid'], '代未でLINEの分かる方だけ');
  assert.ok(sentTo[0].text.includes('12月20日（日）') && sentTo[0].text.includes('ポイント2倍'), '締め切りと店の文面が入る');
  await pr.processPaymentReminders(db, { now: Date.parse('2026-12-16T15:00:00+09:00'), push });
  assert.strictEqual(sentTo.length, 1, '同じ日に二度は送らない');

  // 失敗（通数の上限など）は同じ日に3回まで
  const fails = []; const bad = async (tk, uid) => { fails.push(uid); return { ok: false, http_status: 429 }; };
  for (let i = 0; i < 5; i++) await pr.processPaymentReminders(db, { now: Date.parse('2026-12-19T10:00:00+09:00') + i * 15 * 60e3, push: bad });
  assert.strictEqual(fails.length, pr.MAX_ATTEMPTS, '失敗は3回で打ち切る');

  // 一覧に「お知らせ済み」が出る
  const data = rsv.listForForm(db, TENANT, f.id);
  const unpaid = data.rows.find((x) => x.name === '佐藤');
  assert.deepStrictEqual(unpaid.remindedDates, ['2026-12-16'], '送れた日だけ残る');
  assert.ok(rsv.renderStaffPage({ tenantName: 't', form: data.form, rows: data.rows, actionBase: '' }).includes('お支払いのお知らせ済み：12/16'));

  // 既定の文面（remind_text なし）
  const def = pr.buildText({ title: 'クリスマスケーキのご予約', pay_due_at: Date.parse('2026-12-20T23:59:00+09:00') }, { no: 'AB12CD', item: '生クリーム5号', date: '12月24日', time: '14:00〜16:00' });
  assert.ok(def.includes('AB12CD') && def.includes('12月20日（日）') && def.includes('行き違い'), '既定の文面');
  assert.deepStrictEqual(pr.parseDates('2026-12-16、2026-12-19, x'), ['2026-12-16', '2026-12-19'], '日付の書き方のゆれ');
});

await check('coupons: audience_type=birthday を作成できる', () => {
  const coupons = require('../src/coupons');
  const db = freshDb();
  const c = coupons.createCoupon(db, TENANT, { title: '誕生日', discount_text: '10%OFF', audience_type: 'birthday' });
  assert.strictEqual(c.audience_type, 'birthday');
});
await check('greeting: 店舗別あいさつ文の差し込み（{url:ID}が短縮URLに展開される）', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET public_token='pub_g', greeting_text='ようこそ {url:turl_x}\n{link}' WHERE id=?").run(TENANT);
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const out = preview.greetingText(t, db);
  assert.ok(out.startsWith('ようこそ http') && out.includes('/s/') && out.includes('自動発行'), out);
});
await check('coupons: valid_days（友だち追加からN日）を保存・更新できる', () => {
  const db = freshDb();
  const coupons = require('../src/coupons');
  const c = coupons.createCoupon(db, TENANT, { title: '追加特典', valid_days: 14 });
  assert.strictEqual(c.valid_days, 14);
  const c2 = coupons.updateCoupon(db, TENANT, c.id, { valid_days: 30 });
  assert.strictEqual(c2.valid_days, 30);
});

console.log('— 2026-10-19 公式LINE構築の一発化の試験で見つかった3点 —');

// 目印（audience_tag）つきのシナリオは、友だち追加・流入経路の一致では登録されない（会話ボットの選択・フォーム回答でだけ）
await check('step: 目印つきシナリオは友だち追加では登録されず、目印が付いたときだけ登録される', () => {
  const db = freshDb();
  const all = mkCampaign(db, { media: null });
  const tagged = mkCampaign(db, { media: null, audienceTag: '回答済' });
  const taggedMeta = mkCampaign(db, { media: 'meta', audienceTag: '新規' });
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Ut', media: null });
  steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Ut', media: 'meta' });
  let rows = db.prepare("SELECT campaign_id FROM step_enrollments WHERE line_user_id='Ut'").all().map((r) => r.campaign_id);
  assert.deepStrictEqual(rows, [all.id], '全員向けだけに登録される: ' + JSON.stringify(rows));
  assert.strictEqual(steps.enrollByTag(db, { tenantId: TENANT, lineUserId: 'Ut', tag: '回答済' }), 1);
  rows = db.prepare("SELECT campaign_id FROM step_enrollments WHERE line_user_id='Ut'").all().map((r) => r.campaign_id);
  assert.ok(rows.includes(tagged.id) && !rows.includes(taggedMeta.id));
});

// プロ機能一式：友だち追加だけでは「新規／既存／回答済」のどれにも入らず、フォーム回答で「回答済」にだけ入る
await check('prokit: 友だち追加で3本の自動メッセージが全員に入らない・フォーム回答で回答済だけ入る', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_oa_add_url='https://lin.ee/x' WHERE id=?").run(TENANT);
  const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const prokit = require('../src/prokit');
  prokit.ensure(db, t, { bookingUrl: 'https://example.com/yoyaku' });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Up' });
  assert.strictEqual(steps.enrollFriend(db, { tenantId: TENANT, lineUserId: 'Up', media: null }), 0, '友だち追加では登録しない');
  const form = db.prepare("SELECT * FROM forms WHERE tenant_id=? AND tag='回答済'").get(TENANT);
  assert.ok(form, 'はじめての方アンケートがある');
  const r = forms.submitAnswer(db, forms.getForm(db, TENANT, form.id), { q0: '山田', q1: 'Instagram' }, templating.userToken(TENANT, 'Up'));
  assert.strictEqual(r.ok, true);
  const rows = db.prepare("SELECT c.audience_tag FROM step_enrollments e JOIN step_campaigns c ON c.id=e.campaign_id WHERE e.line_user_id='Up'").all().map((x) => x.audience_tag);
  assert.deepStrictEqual(rows, ['回答済'], JSON.stringify(rows));
  // 2回目の回答で重ねて登録しない
  forms.submitAnswer(db, forms.getForm(db, TENANT, form.id), { q0: '山田', q1: 'Instagram' }, templating.userToken(TENANT, 'Up'));
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM step_enrollments WHERE line_user_id='Up'").get().n, 1);
});

// 広告を出さないお店（meta_ads_off）は、Metaのピクセル・トークンが無くても complete になる
await check('prokit: 広告を出さないお店は Meta 連携なしで complete', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET line_oa_add_url='https://lin.ee/x' WHERE id=?").run(TENANT);
  const prokit = require('../src/prokit');
  let t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  prokit.ensure(db, t, { bookingUrl: 'https://example.com/yoyaku' });
  db.prepare("INSERT INTO rich_menus (id, tenant_id, name, template, chat_bar_text, line_rich_menu_id, config_json, status, audience_tag, created_at, updated_at) VALUES ('rm_t','" + TENANT + "','新規向け','a','メニュー','richmenu-x','{}','active','新規',1,1)").run();
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  let st = prokit.status(db, t);
  assert.strictEqual(st.complete, false, 'Meta未設定は未完了');
  assert.deepStrictEqual(Object.keys(st.ok).filter((k) => !st.ok[k]), ['metaCv']);
  tenantmod.updateTenantSettings(db, TENANT, { meta_ads_off: 1 });
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(tenantmod.publicSettings(t).meta_ads_off, true);
  st = prokit.status(db, t);
  assert.strictEqual(st.ok.metaCv, true);
  assert.strictEqual(st.complete, true, '広告を出さないお店は complete');
  assert.ok(!prokit.ensure(db, t, { bookingUrl: 'https://example.com/yoyaku' }).manual.some((m) => m.startsWith('広告の成果連携')));
  tenantmod.updateTenantSettings(db, TENANT, { meta_ads_off: 0 });
  t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  assert.strictEqual(prokit.status(db, t).complete, false, '戻せる');
});

// 既定文（前日リマインド・予約確定・あいさつ・振り分け・業種別プリセット・プロ機能一式）に絵文字が無い
await check('既定文: 前日リマインド・あいさつ・振り分け・プリセット・プロ機能一式に絵文字が無い', () => {
  const db = freshDb();
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]/u;
  const camp = reminders.ensureQuickCampaign(db, TENANT);
  assert.ok(!EMOJI.test(camp.steps.map((m) => m.text).join('')), '前日リマインド');
  assert.ok(!EMOJI.test(require('../src/line').buildGreetingText('', 'https://example.com/c')), 'あいさつ');
  const flow = require('../src/identify').seedSeitaiIdentify(db, TENANT);
  assert.ok(!EMOJI.test(JSON.stringify(flow)), '振り分けボット');
  assert.ok(!EMOJI.test(JSON.stringify(presets.PRESETS)), '業種別プリセット');
  const prokit = require('../src/prokit');
  assert.ok(!EMOJI.test(JSON.stringify([prokit.FOLLOW_BOT, prokit.FIRST_FORM, prokit.STEP_CAMPAIGNS])), 'プロ機能一式');
  const appSrc = require('fs').readFileSync(require('path').join(__dirname, '../src/app.js'), 'utf8');
  const m = appSrc.match(/\{name\}さん、ご予約を承りました[^`]*`/);
  assert.ok(m && !EMOJI.test(m[0]), '予約確定の既定文');
});

console.log('— 2026-10-22 来店カード（受付のQR→合言葉→ポイント）—');
function mkVisit(db, extra) {
  const stampcard = require('../src/stampcard');
  const camp = mkCampaign(db, { msgs: [{ delay_minutes: 1080, text: '2回目 {card}' }] });
  const card = stampcard.createCard(db, TENANT, { name: '来店カード', required_stamps: 10, reward_text: '入店料無料',
    trigger_keyword: '来店ポイント K7Q4', min_interval_hours: 12, first_tag: '来店', first_campaign_id: camp.id, style: 'poker', ...(extra || {}) });
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uv1' });
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  return { stampcard, camp, card, tenant };
}
await check('来店カード: 合言葉で1ポイント・初回だけ目印とステップ登録・12時間以内は増えない', () => {
  const db = freshDb();
  const { stampcard, camp, card, tenant } = mkVisit(db);
  assert.strictEqual(stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント'), null, '合言葉と違えば何もしない');
  const T0 = Date.UTC(2026, 10, 7, 11, 0);
  const r1 = stampcard.visitByKeyword(db, tenant, 'Uv1', ' 来店ポイント K7Q4 ', { now: T0 });
  assert.strictEqual(r1.status, 'added'); assert.strictEqual(r1.stamps, 1); assert.ok(r1.first);
  assert.ok(r1.text.includes('1 / 10') && r1.text.includes('{card}'), r1.text);
  const fr = db.prepare("SELECT tags FROM friends WHERE line_user_id='Uv1'").get();
  assert.ok(String(fr.tags).split(',').includes('来店'), '目印「来店」');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM step_enrollments WHERE campaign_id=? AND line_user_id='Uv1'").get(camp.id).n, 1, 'ステップに登録');
  const r2 = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + 11 * 3600000 });
  assert.strictEqual(r2.status, 'too_soon'); assert.ok(r2.text.includes('12時間に1回'), r2.text);
  assert.strictEqual(stampcard.cardState(db, card, db.prepare("SELECT id FROM friends WHERE line_user_id='Uv1'").get().id).stamps, 1, '増えていない');
  const r3 = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + 12 * 3600000 });
  assert.strictEqual(r3.status, 'added'); assert.strictEqual(r3.stamps, 2); assert.ok(!r3.first, '2回目は初回扱いしない');
  assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM step_enrollments WHERE line_user_id='Uv1'").get().n, 1, '2回目でステップに再登録しない');
  const r4 = stampcard.visitByKeyword(db, tenant, 'Unot', '来店ポイント K7Q4', { now: T0 });
  assert.strictEqual(r4.status, 'not_friend');
});
await check('来店カード: 10個で特典1回分・0に戻る・使用済み→5分以内は取り消せる・過ぎたら取り消せない', () => {
  const db = freshDb();
  const { stampcard, card, tenant } = mkVisit(db);
  const fid = db.prepare("SELECT id FROM friends WHERE line_user_id='Uv1'").get().id;
  let last; const T0 = Date.UTC(2026, 10, 7, 11, 0);
  for (let i = 0; i < 10; i++) last = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + i * 13 * 3600000 });
  assert.strictEqual(last.status, 'completed'); assert.ok(last.text.includes('入店料無料'), last.text);
  let st = stampcard.cardState(db, card, fid);
  assert.strictEqual(st.stamps, 0); assert.strictEqual(st.available, 1); assert.strictEqual(st.total, 10);
  assert.ok(stampcard.useReward(db, TENANT, card.id, fid).ok);
  assert.strictEqual(stampcard.cardState(db, card, fid).available, 0);
  assert.ok(stampcard.useReward(db, TENANT, card.id, fid).error, '2回は使えない');
  assert.ok(stampcard.cardState(db, card, fid).canUndo);
  assert.ok(stampcard.undoReward(db, TENANT, card.id, fid).ok);
  assert.strictEqual(stampcard.cardState(db, card, fid).available, 1, '取り消しで戻る');
  assert.ok(stampcard.useReward(db, TENANT, card.id, fid).ok);
  const later = Date.now() + 6 * 60000;
  assert.ok(stampcard.undoReward(db, TENANT, card.id, fid, later).error, '5分を過ぎたら取り消せない');
});
await check('クーポン: 使用済みは5分以内だけ未使用に戻せる', () => {
  const db = freshDb();
  const coupons = require('../src/coupons');
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uc1' });
  const fid = db.prepare("SELECT id FROM friends WHERE line_user_id='Uc1'").get().id;
  const c = coupons.createCoupon(db, TENANT, { title: '2回目のご来店 入店料無料' });
  db.prepare("INSERT INTO coupon_uses (id, coupon_id, tenant_id, friend_id, line_user_id, sent_at) VALUES ('cu1', ?, ?, ?, 'Uc1', ?)").run(c.id, TENANT, fid, Date.now());
  assert.ok(coupons.markUsed(db, TENANT, c.id, { friendId: fid }).ok);
  assert.ok(coupons.undoUse(db, TENANT, c.id, { friendId: fid }).ok);
  assert.strictEqual(db.prepare("SELECT used_at FROM coupon_uses WHERE id='cu1'").get().used_at, null);
  assert.ok(coupons.markUsed(db, TENANT, c.id, { friendId: fid }).ok);
  assert.ok(coupons.undoUse(db, TENANT, c.id, { friendId: fid }, Date.now() + 6 * 60000).error, '5分を過ぎたら戻せない');
});
await check('来店カード: {card} が友だち別URLになる・合言葉は新着通知しない・文に絵文字が無い', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET public_token='pub_v' WHERE id=?").run(TENANT);
  const { stampcard, tenant } = mkVisit(db);
  const out = templating.renderMessage('見る {card}', { tenantId: TENANT, lineUserId: 'Uv1', displayName: 'A', db });
  assert.ok(out.includes('/s/'), out);
  assert.ok(JSON.stringify(db.prepare('SELECT * FROM short_urls').all()).includes('/p/pub_v/card?u='), '来店カードのURLを短縮');
  assert.ok(templating.hasPersonalization('{card}'));
  assert.ok(inbox.isCannedText(db, tenant, '来店ポイント K7Q4'));
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]/u;
  const T0 = Date.UTC(2026, 10, 7, 11, 0);
  const texts = [stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 }).text,
    stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + 1000 }).text,
    stampcard.visitByKeyword(db, tenant, 'Unot', '来店ポイント K7Q4').text];
  assert.ok(!EMOJI.test(texts.join('')), texts.join('|'));
  assert.ok(stampcard.createCard(db, TENANT, { name: '別', reward_text: 'x', trigger_keyword: '来店ポイント K7Q4' }).error, '合言葉の重複は不可');
});

console.log('— 2026-10-24 来店カードの合言葉をお店のLINEから変える —');
await check('来店カード: 「合言葉変更」は確認だけ・「合言葉変更する」で切り替え・古い合言葉は使えない・お店以外は無関係', () => {
  const db = freshDb();
  db.prepare("UPDATE tenants SET public_token='pub_k', line_oa_add_url='https://line.me/R/ti/p/@231mlgkw' WHERE id=?").run(TENANT);
  const { stampcard, card } = mkVisit(db);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const opt = { baseUrl: 'https://keiro.example.com', publicToken: 'pub_k', secret: 'sec' };
  assert.strictEqual(stampcard.ownerCommand(db, tenant, 'こんにちは', opt), null);
  const c1 = stampcard.ownerCommand(db, tenant, '合言葉変更', opt);
  assert.ok(c1.messages[0].quickReply, '確認のボタン');
  assert.strictEqual(stampcard.getVisitCard(db, TENANT).trigger_keyword, '来店ポイント K7Q4', '確認だけでは変わらない');
  const c2 = stampcard.ownerCommand(db, tenant, '合言葉変更する', opt);
  const now = stampcard.getVisitCard(db, TENANT);
  assert.ok(/^来店ポイント [A-Z2-9]{4}$/.test(now.trigger_keyword) && now.trigger_keyword !== '来店ポイント K7Q4', now.trigger_keyword);
  assert.strictEqual(now.prev_trigger_keyword, '来店ポイント K7Q4');
  assert.strictEqual(c2.messages[1].text, 'https://line.me/R/oaMessage/@231mlgkw/?' + encodeURIComponent(now.trigger_keyword), 'URLだけの1通');
  assert.ok(c2.messages[2].text.includes('NFC Tools') && c2.messages[2].text.includes('URL / URI'), 'タグの書き込み手順');
  assert.ok(c2.messages.length <= 5, 'replyは5通まで');
  const img = c2.messages[3].originalContentUrl;
  assert.ok(img.includes('/p/pub_k/visit-qr.png?c=' + card.id) && img.includes('&s=' + stampcard.qrSig('sec', card.id, now.trigger_keyword)), img);
  assert.notStrictEqual(stampcard.qrSig('sec', card.id, '来店ポイント K7Q4'), stampcard.qrSig('sec', card.id, now.trigger_keyword), '古い署名は通らない');
  const old = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4');
  assert.strictEqual(old.status, 'old'); assert.ok(old.text.includes('使えなくなりました'));
  assert.strictEqual(stampcard.visitByKeyword(db, tenant, 'Uv1', now.trigger_keyword).status, 'added', '新しい合言葉で付く');
  assert.ok(inbox.isCannedText(db, tenant, '来店ポイント K7Q4'), '古い合言葉も新着通知しない');
  const c3 = stampcard.ownerCommand(db, tenant, '今の合言葉', opt);
  assert.ok(c3.messages[0].text.includes(now.trigger_keyword));
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]/u;
  assert.ok(!EMOJI.test(JSON.stringify([c1, c2, c3, old])));
});

console.log('— 2026-10-25 Channel ID ＋ Channel secret だけでLINEに接続（Auto Shop ZERO 様） —');

const SEC_A = '0123456789abcdef0123456789abcdef';
const SEC_B = 'fedcba9876543210fedcba9876543210';
const okBot = async (tok) => ({ ok: true, http_status: 200, info: { displayName: 'テスト店', basicId: '@094test' } });

await check('line connect: ID＋secretで発行→公式アカウントを確かめて保存・自動更新の対象になる', async () => {
  const db = freshDb();
  const issue = async (cid, sec) => { assert.strictEqual(cid, '2001234567'); assert.strictEqual(sec, SEC_A); return { ok: true, accessToken: 'tok_auto', expiresIn: 30 * 24 * 3600 }; };
  db.prepare('UPDATE tenants SET line_token_error_at = ? WHERE id = ?').run(Date.now(), TENANT);
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r = await linetoken.connect(db, t, { channelId: ' 2001234567 ', channelSecret: SEC_A, issue, botInfo: okBot });
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(r.mode, 'auto'); assert.strictEqual(r.basic_id, '@094test');
  const t2 = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const st = tenantmod.resolveSettings(t2);
  assert.strictEqual(st.line.channelAccessToken, 'tok_auto');
  assert.strictEqual(st.line.channelSecret, SEC_A);
  assert.strictEqual(t2.line_channel_id, '2001234567');
  assert.strictEqual(t2.line_token_auto, 1);
  assert.ok(t2.line_token_expires_at > Date.now());
  assert.strictEqual(t2.line_token_error_at, null, '失効の印を外す');
});

await check('line connect: 発行・確認に失敗したら今の設定を一切変えない', async () => {
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SEC_A, line_channel_access_token: 'tok_old', line_channel_id: '2001234567' });
  const before = db.prepare('SELECT line_channel_secret, line_channel_access_token, line_channel_id, line_token_auto FROM tenants WHERE id = ?').get(TENANT);
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r1 = await linetoken.connect(db, t, { channelId: '2009999999', channelSecret: SEC_B, issue: async () => ({ ok: false, http_status: 400, error: 'invalid_client' }), botInfo: okBot });
  assert.ok(!r1.ok && /同じ公式アカウント/.test(r1.error), r1.error);
  const r2 = await linetoken.connect(db, t, { channelId: '2009999999', channelSecret: SEC_B, issue: async () => ({ ok: true, accessToken: 'tok_x', expiresIn: 100 }), botInfo: async () => ({ ok: false, http_status: 401 }) });
  assert.ok(!r2.ok);
  const r3 = await linetoken.connect(db, t, { accessToken: 'tok_bad_manual', botInfo: async () => ({ ok: false, http_status: 401 }) });
  assert.ok(!r3.ok && /長期|アクセストークン/.test(r3.error));
  const r4 = await linetoken.connect(db, t, { channelId: 'abc', channelSecret: SEC_B, issue: async () => { throw new Error('呼ばれない'); }, botInfo: okBot });
  assert.ok(!r4.ok && /Channel ID/.test(r4.error));
  const r5 = await linetoken.connect(db, t, { channelId: '2009999999', channelSecret: 'short', issue: async () => { throw new Error('呼ばれない'); }, botInfo: okBot });
  assert.ok(!r5.ok && /32文字/.test(r5.error));
  const after = db.prepare('SELECT line_channel_secret, line_channel_access_token, line_channel_id, line_token_auto FROM tenants WHERE id = ?').get(TENANT);
  assert.deepStrictEqual(after, before, '失敗時は何も書き換えない');
});

await check('line connect: 長期トークンを貼ったら自動更新から外れ、更新で置き換えられない', async () => {
  const db = freshDb();
  const issue = async () => ({ ok: true, accessToken: 'tok_auto', expiresIn: 30 * 24 * 3600 });
  let t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  await linetoken.connect(db, t, { channelId: '2001234567', channelSecret: SEC_A, issue, botInfo: okBot });
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r = await linetoken.connect(db, t, { accessToken: 'tok_longlived', botInfo: okBot });
  assert.ok(r.ok && r.mode === 'manual');
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(t.line_token_auto, 0); assert.strictEqual(t.line_token_expires_at, null);
  const rr = await linetoken.processTokenRenewals(db, { issue: async () => ({ ok: true, accessToken: 'tok_should_not', expiresIn: 100 }) });
  assert.strictEqual(rr.renewed, 0);
  assert.strictEqual(tenantmod.resolveSettings(db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT)).line.channelAccessToken, 'tok_longlived');
  // 設定画面から長期トークンを貼っても同じ
  tenantmod.updateTenantSettings(db, TENANT, { line_token_auto: 1, line_token_expires_at: 1 });
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_access_token: 'tok_from_settings' });
  assert.strictEqual(db.prepare('SELECT line_token_auto FROM tenants WHERE id = ?').get(TENANT).line_token_auto, 0);
});

await check('line webhook: 送り先がよそなら切り替えて前の値を記録・Keiroなら何もしない', async () => {
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SEC_A, line_channel_access_token: 'tok' });
  const mine = 'https://keiro.example/webhook/whtok_test';
  let endpoint = 'https://old-vendor.example/line/hook';
  const get = async () => ({ ok: true, endpoint, active: true });
  const set = async (tok, url) => { endpoint = url; return { ok: true }; };
  let t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r = await linetoken.switchWebhook(db, t, mine, { get, set });
  assert.ok(r.ok && r.changed && r.prev_endpoint === 'https://old-vendor.example/line/hook');
  assert.strictEqual(endpoint, mine);
  assert.strictEqual(db.prepare('SELECT line_webhook_prev_url FROM tenants WHERE id = ?').get(TENANT).line_webhook_prev_url, 'https://old-vendor.example/line/hook');
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const r2 = await linetoken.switchWebhook(db, t, mine, { get, set: async () => { throw new Error('呼ばれない'); } });
  assert.ok(r2.ok && !r2.changed);
  assert.strictEqual(db.prepare('SELECT line_webhook_prev_url FROM tenants WHERE id = ?').get(TENANT).line_webhook_prev_url, 'https://old-vendor.example/line/hook', '前の値を上書きしない');
});

await check('連携完了の表示: トークンが入っているだけでは「完了」「正常に動作」と言わない', async () => {
  const db = freshDb();
  const launch = require('../src/launch');
  // トークンだけ（secretなし・受信なし）
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_access_token: 'tok' });
  let t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(linetoken.health(t).connected, false);
  assert.strictEqual(launch.getProgress(db, t).show, false, 'はじめの3ステップ（設定はすべて完了）を出さない');
  // secretあり・受信なし
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SEC_A });
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(linetoken.health(t).connected, true);
  assert.strictEqual(linetoken.health(t).working, false);
  assert.strictEqual(launch.getProgress(db, t).show, false);
  // 受信あり
  db.prepare('UPDATE tenants SET webhook_last_at = ? WHERE id = ?').run(Date.now(), TENANT);
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(linetoken.health(t).working, true);
  assert.strictEqual(launch.getProgress(db, t).show, true);
  // 失効の印
  db.prepare('UPDATE tenants SET line_token_error_at = ? WHERE id = ?').run(Date.now(), TENANT);
  t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  assert.strictEqual(linetoken.health(t).working, false);
  assert.strictEqual(launch.getProgress(db, t).show, false);
  // 「正常に動作しております」のメールも、動いていない院には送らない
  const sent = [];
  db.prepare('UPDATE tenants SET line_token_error_at = NULL, webhook_last_at = NULL, created_at = ? WHERE id = ?').run(Date.now() - 30 * 86400000, TENANT);
  await launch.processLaunchReminders(db, { sender: async (m) => { sent.push(m); return { ok: true }; } });
  assert.strictEqual(sent.length, 0, '受信が一度もない院へ「正常に動作しております」を送らない');
});

console.log('— 2026-10-25 初心者の道案内（いまやること・全部の点検・やりたいことの検索） —');
const coach = require('../src/coach');
const SEC_C = '0123456789abcdef0123456789abcdef';

await check('coach: つないでいない店は「お店のLINEとつなぐ」が最初', async () => {
  const db = freshDb();
  const r = await coach.diagnose(db, { id: TENANT }, { live: false });
  assert.strictEqual(r.next.key, 'line_connect');
  assert.strictEqual(r.next.fix.type, 'goto');
  assert.strictEqual(r.next.fix.target, '#wizard');
});

await check('coach: トークン失効＋Channel ID あり → ボタン1つで出し直せる・Channel ID なし → つなぐ画面へ', async () => {
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SEC_C, line_channel_access_token: 'tok_dead', line_channel_id: '2001234567' });
  const dead = async () => ({ ok: false, http_status: 401 });
  let r = await coach.diagnose(db, { id: TENANT }, { botInfo: dead });
  assert.strictEqual(r.next.key, 'line_connect');
  assert.strictEqual(r.next.fix.action, 'reissue_token');
  db.prepare('UPDATE tenants SET line_channel_id = NULL WHERE id = ?').run(TENANT);
  r = await coach.diagnose(db, { id: TENANT }, { botInfo: dead });
  assert.strictEqual(r.next.fix.type, 'goto');
  // 出し直し
  db.prepare("UPDATE tenants SET line_channel_id = '2001234567' WHERE id = ?").run(TENANT);
  const fx = await coach.fix(db, { id: TENANT }, 'reissue_token', { issue: async () => ({ ok: true, accessToken: 'tok_new', expiresIn: 30 * 86400 }), botInfo: async () => ({ ok: true, info: { displayName: '店', basicId: '@x' } }) });
  assert.ok(fx.ok, JSON.stringify(fx));
  assert.strictEqual(tenantmod.resolveSettings(db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT)).line.channelAccessToken, 'tok_new');
});

await check('coach: Webhookがよそ → 切り替え（確認つき）／オフ → LINEの画面へ／受信なし → 届くか試す', async () => {
  const db = freshDb();
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SEC_C, line_channel_access_token: 'tok' });
  const okBotC = async () => ({ ok: true, info: { displayName: '店' } });
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const mine = `${require('../src/config').baseUrl}/webhook/${t.webhook_token}`;
  let r = await coach.diagnose(db, t, { botInfo: okBotC, getWebhook: async () => ({ ok: true, endpoint: 'https://old.example/hook', active: true }), quota: async () => null });
  assert.strictEqual(r.next.key, 'webhook'); assert.strictEqual(r.next.fix.type, 'switch');
  r = await coach.diagnose(db, t, { botInfo: okBotC, getWebhook: async () => ({ ok: true, endpoint: mine, active: false }), quota: async () => null });
  assert.strictEqual(r.next.fix.type, 'link');
  r = await coach.diagnose(db, t, { botInfo: okBotC, getWebhook: async () => ({ ok: true, endpoint: mine, active: true }), quota: async () => null });
  assert.strictEqual(r.next.key, 'webhook'); assert.strictEqual(r.next.fix.action, 'webhook_test');
  // 試し：LINEが成功を返し、受信が記録される
  const fx = await coach.fix(db, t, 'webhook_test', { waitMs: 0, testWebhook: async () => { db.prepare('UPDATE tenants SET webhook_last_at = ? WHERE id = ?').run(Date.now(), TENANT); return { ok: true, success: true }; } });
  assert.ok(fx.ok && /届きました/.test(fx.message), JSON.stringify(fx));
  const bad = await coach.fix(db, t, 'webhook_test', { waitMs: 0, testWebhook: async () => ({ ok: true, success: false, reason: 'invalid signature' }) });
  assert.ok(!bad.ok && /Channel secret/.test(bad.error));
  r = await coach.diagnose(db, t, { botInfo: okBotC, getWebhook: async () => ({ ok: true, endpoint: mine, active: true }), quota: async () => ({ limit: 200, used: 190 }) });
  assert.ok(r.items.find((i) => i.key === 'webhook').level === 'ok');
  assert.ok(r.items.find((i) => i.key === 'quota').level === 'warn', '残り通数が少ない');
});

await check('coach: 転送で届いている店（計測だけ・鍵なし）には「つなぐ」や送信の設定を案内しない／鍵なしでも転送が無い店・通常の店は今までどおり', async () => {
  const db = freshDb();
  const now = Date.now();
  const set = (silent, at) => db.prepare('UPDATE tenants SET silent_mode = ?, webhook_last_at = ? WHERE id = ?').run(silent, at, TENANT);
  const lc = (r) => r.items.find((i) => i.key === 'line_connect');
  db.prepare("INSERT INTO inbox_messages (id, tenant_id, line_user_id, direction, text, created_at) VALUES ('im_fw', ?, 'U1', 'in', 'x', ?)").run(TENANT, now - 1000);
  set(1, now - 1000);
  let r = await coach.diagnose(db, { id: TENANT });
  assert.strictEqual(lc(r).level, 'ok'); assert.ok(!lc(r).fix);
  assert.ok(!r.items.some((i) => ['webhook', 'starter', 'placeholder', 'richmenu', 'inbox', 'quota'].includes(i.key)));
  assert.ok(!r.items.some((i) => i.fix && i.fix.target === '#wizard'));
  set(1, now - 20 * 86400000);
  r = await coach.diagnose(db, { id: TENANT });
  assert.strictEqual(lc(r).level, 'warn'); assert.ok(!lc(r).fix);
  set(1, null);
  assert.strictEqual(lc(await coach.diagnose(db, { id: TENANT })).level, 'todo', '転送が一度も無い');
  set(0, now - 1000);
  assert.strictEqual(lc(await coach.diagnose(db, { id: TENANT })).level, 'todo', '計測だけのモードではない');
});

await check('coach: 独自ドメインの住所を向いたWebhookも、Keiroに届いていると見る（他店の合言葉・知らない住所は見ない）', async () => {
  const db = freshDb();
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const alt = require('../src/config').altBaseUrls[0];
  assert.strictEqual(linetoken.isOwnWebhook(`${alt}/webhook/${t.webhook_token}`, t), true);
  assert.strictEqual(linetoken.isOwnWebhook(`${require('../src/config').baseUrl}/webhook/${t.webhook_token}`, t), true);
  assert.strictEqual(linetoken.isOwnWebhook(`${alt}/webhook/other`, t), false);
  assert.strictEqual(linetoken.isOwnWebhook(`https://old.example/webhook/${t.webhook_token}`, t), false);
  assert.strictEqual(linetoken.isOwnWebhook('', t), false);
});

await check('coach: テンプレートの「（ご予約URL）」などの書きかけを、場所つきで見つける', async () => {
  const db = freshDb();
  presets.applyPreset(db, { id: TENANT }, 'seitai');
  const spots = coach.placeholderSpots(db, TENANT);
  assert.ok(spots.length >= 3, 'spots=' + spots.length);
  assert.ok(spots.some((x) => x.target === '#sec-steps') && spots.some((x) => x.target === '#sec-autoreply'));
  const r = await coach.diagnose(db, { id: TENANT }, { live: false });
  const it = r.items.find((i) => i.key === 'placeholder');
  assert.ok(it && it.level === 'warn' && it.spots.length);
  assert.strictEqual(coach.findPlaceholder('（月曜日はお休みです）'), null, 'ふつうの文は拾わない');
  assert.strictEqual(coach.findPlaceholder('（タップ後、すぐにご案内が届きます）'), null);
});

await check('coach: 返事を待っているお客様を数える（最後がお客様から・14日以内）', async () => {
  const db = freshDb();
  const ins = (u, d, at) => db.prepare("INSERT INTO inbox_messages (id, tenant_id, line_user_id, direction, text, created_at) VALUES (?, ?, ?, ?, 'x', ?)").run('im_' + u + at, TENANT, u, d, at);
  const now = Date.now();
  ins('U1', 'in', now - 1000);                       // 待っている
  ins('U2', 'in', now - 5000); ins('U2', 'out', now - 1000); // 返事済み
  ins('U3', 'in', now - 20 * 86400000);              // 古い
  assert.strictEqual(coach.waitingCustomers(db, TENANT, now), 1);
});

await check('coach: やりたいことの言葉から画面を引く・どの文にも絵文字が無い', () => {
  assert.strictEqual(coach.findIntents('来週の月曜を臨時休業にしたい')[0].key, 'holiday');
  assert.strictEqual(coach.findIntents('駐車場を聞かれたら自動で返したい')[0].key, 'reply');
  assert.strictEqual(coach.findIntents('お店に貼るQRコードがほしい')[0].key, 'qr');
  assert.strictEqual(coach.findIntents('予約の前日に連絡したい')[0].key, 'reminder');
  assert.strictEqual(coach.findIntents('ＬＩＮＥとつなぎたい')[0].key, 'connect', '全角でも引ける');
  assert.deepStrictEqual(coach.findIntents('あいうえお'), []);
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]/u;
  assert.ok(!EMOJI.test(JSON.stringify(coach.INTENTS)));
  assert.ok(!EMOJI.test(require('fs').readFileSync(require('path').join(__dirname, '../src/coach.js'), 'utf8')));
  // 連れて行く先の欄が画面に実在する
  const html = require('fs').readFileSync(require('path').join(__dirname, '../public/app.html'), 'utf8');
  for (const it of coach.INTENTS) assert.ok(html.includes(`id="${it.target.slice(1)}"`), '画面に無い: ' + it.target);
});

await check('coach: すでに使っている上級者向けの機能は、かんたん表示でも隠さない', async () => {
  const db = freshDb();
  assert.ok(!coach.advancedInUse(db, TENANT).includes('sec-forms'));
  forms.createForm(db, TENANT, { name: '予約', fields: [{ label: 'お名前', type: 'text' }] });
  const ids = coach.advancedInUse(db, TENANT);
  assert.ok(ids.includes('sec-forms'), JSON.stringify(ids));
  assert.ok(ids.includes('sec-link-create'), '計測リンクがある店は作成欄も出す');
  const r = await coach.diagnose(db, { id: TENANT }, { live: false });
  assert.ok(r.advanced_in_use.includes('sec-forms'));
});

console.log('— 2026-10-29 12時間以内の重ね送りをお店へ知らせる —');
await check('来店カード: 重ね送りはお店に知らせる・同じ人は12時間に1回・お店の方自身は知らせない・通知先が無ければ知らせない', () => {
  const db = freshDb();
  const { stampcard } = mkVisit(db);
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uown' });
  db.prepare("UPDATE tenants SET owner_line_user_id='Uown' WHERE id=?").run(TENANT);
  const tenant = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
  const T0 = Date.UTC(2026, 10, 7, 11, 0);
  stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 });
  const a = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + 3600000 });
  assert.strictEqual(a.status, 'too_soon'); assert.ok(a.notify && a.notify.prevAt === T0 && a.notify.stamps === 1, '1回目は知らせる');
  const b = stampcard.visitByKeyword(db, tenant, 'Uv1', '来店ポイント K7Q4', { now: T0 + 2 * 3600000 });
  assert.strictEqual(b.notify, null, '同じ人の続けての重ね送りは知らせない');
  const txt = stampcard.tooSoonNoticeText('山田', a.notify);
  assert.ok(txt.includes('山田') && txt.includes('合言葉変更') && txt.includes('12時間以内'), txt);
  const EMOJI = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{2B55}\u{231A}-\u{23FF}]/u;
  assert.ok(!EMOJI.test(txt));
  stampcard.visitByKeyword(db, tenant, 'Uown', '来店ポイント K7Q4', { now: T0 });
  assert.strictEqual(stampcard.visitByKeyword(db, tenant, 'Uown', '来店ポイント K7Q4', { now: T0 + 1000 }).notify, null, 'お店の方自身は知らせない');
  const t2 = { ...tenant, owner_line_user_id: null };
  friends.upsertFollow(db, { tenantId: TENANT, lineUserId: 'Uv2' });
  stampcard.visitByKeyword(db, t2, 'Uv2', '来店ポイント K7Q4', { now: T0 });
  assert.strictEqual(stampcard.visitByKeyword(db, t2, 'Uv2', '来店ポイント K7Q4', { now: T0 + 1000 }).notify, null, '通知先が無い店は知らせない');
});

console.log('— 2026-10-30 質問の再掲で {name} がそのまま出ていた —');
await check('質問の再掲: {name} を表示名で埋める・名前が無ければ「お客様」', () => {
  const identify = require('../src/identify');
  const flow = { question_text: '{name}様に合ったご案内', alt_text: null, message_type: 'buttons', choices: [{ id: 'c1', label: '初めて' }], id: 'f1' };
  const a = JSON.stringify(identify.buildReaskMessages(flow, '光本'));
  assert.ok(a.includes('光本様に合った') && !a.includes('{name}'), a);
  const b = JSON.stringify(identify.buildReaskMessages(flow, null));
  assert.ok(b.includes('お客様に合った') && !b.includes('お客様様') && !b.includes('{name}'), b);
  assert.ok(!JSON.stringify(identify.withName({ question_text: '経験は？' }, 'A')).includes('{name}'));
});

console.log('— 2026-10-29 新着のお知らせメール：ライトのお店には受信箱ではなくLINEアプリのチャットを案内 —');
await check('新着のお知らせ: ライトはLINEアプリのチャット、プロはKeiroの受信箱を案内する', async () => {
  const { createApp } = require('../src/app');
  const mailer = require('../src/mailer');
  const db = freshDb();
  const SECRET = '0123456789abcdef0123456789abcdef';
  tenantmod.updateTenantSettings(db, TENANT, { line_channel_secret: SECRET, line_channel_access_token: 'tok' });
  db.prepare("UPDATE tenants SET email = 'shop@example.test', status = 'active' WHERE id = ?").run(TENANT);
  const sent = [];
  const saveMail = mailer.sendMail, saveFetch = global.fetch;
  mailer.sendMail = async (m) => { sent.push(m); return { ok: true }; };
  const server = createApp(db).listen(0);
  global.fetch = async (url, opts) => String(url).startsWith('http://127.0.0.1') ? saveFetch(url, opts) : new Response('{}', { status: 200 });
  try {
    const port = server.address().port;
    const tok = db.prepare('SELECT webhook_token FROM tenants WHERE id = ?').get(TENANT).webhook_token;
    const send = async (uid, text) => {
      const raw = JSON.stringify({ destination: 'U', events: [{ type: 'message', webhookEventId: crypto.randomBytes(6).toString('hex'), timestamp: Date.now(), mode: 'active', source: { type: 'user', userId: uid }, replyToken: 'rt', message: { type: 'text', id: '1', text } }] });
      const sig = crypto.createHmac('sha256', SECRET).update(raw).digest('base64');
      const r = await saveFetch(`http://127.0.0.1:${port}/webhook/${tok}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-line-signature': sig }, body: raw });
      await new Promise((res) => setTimeout(res, 150));
      return r.status;
    };
    db.prepare("UPDATE tenants SET plan = 'light' WHERE id = ?").run(TENANT);
    assert.strictEqual(await send('Ulight1', '車の色を変えたいです'), 200);
    const light = sent.find((m) => m.to === 'shop@example.test');
    assert.ok(light, 'お知らせメールが送られる');
    assert.ok(/LINE公式アカウント」アプリ/.test(light.text) && !/受信箱/.test(light.text), light.text);
    sent.length = 0;
    db.prepare("UPDATE tenants SET plan = 'pro' WHERE id = ?").run(TENANT);
    await send('Upro1', '車の色を変えたいです');
    const pro = sent.find((m) => m.to === 'shop@example.test');
    assert.ok(pro && /受信箱/.test(pro.text), 'プロは受信箱を案内');
  } finally {
    server.close(); mailer.sendMail = saveMail; global.fetch = saveFetch;
  }
});

await check('お客さま体験プレビュー: 自動のご案内は送る順に、友だち追加からの時間で並ぶ（間隔を足し合わせる・2026-10-29）', () => {
  const db = freshDb();
  const c = steps.createCampaign(db, TENANT, { name: '全員', media: null, active: true });
  steps.setSteps(db, TENANT, c.id, [{ delay_minutes: 60, text: 'A' }, { delay_minutes: 4260, text: 'B' }, { delay_minutes: 5760, text: 'C' }, { delay_minutes: 10080, text: 'D' }]);
  const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(TENANT);
  const msgs = preview.buildExperience(db, t).steps[0].messages;
  assert.deepStrictEqual(msgs.map((m) => m.text), ['A', 'B', 'C', 'D'], '送る順のまま');
  assert.deepStrictEqual(msgs.map((m) => m.delay_minutes), [60, 4320, 10080, 20160], '1時間後・3日後・7日後・14日後');
});


await check('Keiro専用の公式LINE: 合言葉でお店とつながり、つながったLINEにだけそのお店の数字を返す（2026-12-04）', async () => {
  const sl = require('../src/shopline');
  const cfg = require('../src/config');
  const prev = { ...cfg.shopLine };
  Object.assign(cfg.shopLine, { channelId: 'cid', channelSecret: 'sec', basicId: '@keirotest', monthlyCap: 180, paused: false });
  try {
    const db = freshDb();
    const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
    const now = Date.parse('2026-12-04T10:00:00+09:00');
    const code = sl.ensureCode(db, t);
    assert.ok(/^KR-[A-HJ-NP-Z2-9]{10}$/.test(code), '合言葉は推測できない10文字');
    assert.strictEqual(sl.ensureCode(db, t), code, '何度呼んでも同じ合言葉');
    assert.ok(sl.linkUrl(code).startsWith('https://line.me/R/oaMessage/%40keirotest/?KR-'), '合言葉入りのリンク');
    assert.strictEqual(sl.extractCode('ｋｒ－' + code.slice(3).toLowerCase()), code, '全角・小文字でも読める');
    const ev = (type, extra) => ({ type, source: { type: 'user', userId: 'Uowner' }, ...extra });
    const msg = (text, uid) => ({ type: 'message', source: { type: 'user', userId: uid || 'Uowner' }, message: { type: 'text', text } });

    // つなぐ前は、数字を返さない
    const before = await sl.handleEvent(db, ev('postback', { postback: { data: 'kr=stats' } }), { now });
    assert.ok(before.messages[0].text.includes('まだ、お店とつながっていません'), 'つなぐ前は案内だけ');
    // グループでは動かさない（ほかの方に数字が見えるため）
    const grp = await sl.handleEvent(db, { type: 'message', source: { type: 'group', groupId: 'G1', userId: 'Uowner' }, message: { type: 'text', text: code } }, { now });
    assert.strictEqual(grp.messages.length, 0, 'グループでは返事もつなぎもしない');
    assert.strictEqual(sl.linkedUsers(db, TENANT).length, 0);

    // 合言葉でつながる
    const linked = await sl.handleEvent(db, msg(code), { now, getProfile: async () => ({ displayName: '見本 太郎' }) });
    assert.ok(linked.messages[0].text.includes('とつながりました'), 'つながったと返す');
    assert.deepStrictEqual(sl.linkedUsers(db, TENANT).map((u) => u.display_name), ['見本 太郎']);

    // 数字（今月の分だけ数える）
    const ins = db.prepare("INSERT INTO friends (id, tenant_id, line_user_id, display_name, source_media, status, created_at) VALUES (?,?,?,?,?,?,?)");
    ins.run('f1', TENANT, 'U1', 'a', 'チラシ', 'active', Date.parse('2026-12-02T10:00:00+09:00'));
    ins.run('f2', TENANT, 'U2', 'b', 'チラシ', 'active', Date.parse('2026-12-03T10:00:00+09:00'));
    ins.run('f3', TENANT, 'U3', 'c', '', 'blocked', Date.parse('2026-11-20T10:00:00+09:00'));
    const st = await sl.handleEvent(db, ev('postback', { postback: { data: 'kr=stats' } }), { now });
    const txt = st.messages[0].text;
    assert.ok(txt.includes('今月、友だちが増えた数：2人') && txt.includes('いま、つながっている友だち：2人') && txt.includes('ブロック 1人'), '今月の分と合計を分けて出す: ' + txt);
    assert.ok(txt.includes('・チラシ：2人'), 'どこから来たかを出す');

    // ほかのLINEには、このお店の数字を返さない
    const other = await sl.handleEvent(db, { type: 'postback', source: { type: 'user', userId: 'Ustranger' }, postback: { data: 'kr=stats' } }, { now });
    assert.ok(other.messages[0].text.includes('まだ、お店とつながっていません') && !other.messages[0].text.includes('友だちが増えた数'), '他人には出さない');

    // まちがった合言葉は5回まで（総当たりの歯止め）
    sl._failed.clear();
    let last;
    for (let i = 0; i < 6; i++) last = await sl.handleEvent(db, msg('KR-AAAAAAAAAA', 'Ubad'), { now });
    assert.ok(last.messages[0].text.includes('1時間ほどあけて'), '6回目は受け付けない');
    assert.strictEqual(sl.tenantsOfUser(db, 'Ubad').length, 0);

    // ブロック（友だち解除）されたら、つながりを外す
    await sl.handleEvent(db, ev('unfollow'), { now });
    assert.strictEqual(sl.linkedUsers(db, TENANT).length, 0, '解除でつながりを外す');
  } finally { Object.assign(cfg.shopLine, prev); }
});

await check('Keiro専用の公式LINE: ふつうの書き込みは確かめてから修正依頼にする・「送らない」なら数えない（2026-12-04）', async () => {
  const sl = require('../src/shopline');
  const cc = require('../src/clientchat');
  const cfg = require('../src/config');
  const prev = { ...cfg.shopLine };
  Object.assign(cfg.shopLine, { channelId: 'cid', channelSecret: 'sec', basicId: '@keirotest', monthlyCap: 180, paused: false });
  try {
    const db = freshDb();
    const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
    const now = Date.parse('2026-12-04T10:00:00+09:00');
    sl.link(db, t, 'Uowner', '見本', now);
    const ops = [];
    const handleInbound = (d, tt, text, o) => cc.handleInbound(d, tt, text, { ...o, notifyOps: async (x) => { ops.push(x); return { ok: true }; } });
    const msg = (text) => ({ type: 'message', source: { type: 'user', userId: 'Uowner' }, message: { type: 'text', text } });
    const pb = (data) => ({ type: 'postback', source: { type: 'user', userId: 'Uowner' }, postback: { data } });
    const count = () => db.prepare('SELECT COUNT(*) n FROM change_requests WHERE tenant_id=?').get(TENANT).n;

    const r1 = await sl.handleEvent(db, msg('ありがとうございます'), { now, handleInbound });
    assert.ok(r1.messages[0].text.includes('「修正のご依頼」として当社に送りますか') && r1.messages[0].quickReply.items.length === 2, '先に確かめる');
    assert.strictEqual(count(), 0, '確かめる前は数えない');
    const no = await sl.handleEvent(db, pb('kr=req_no'), { now, handleInbound });
    assert.ok(no.messages[0].text.includes('取り消しました'));
    assert.strictEqual(count(), 0, '「送らない」なら数えない');

    await sl.handleEvent(db, msg('営業時間を10時からに直してください'), { now, handleInbound });
    const yes = await sl.handleEvent(db, pb('kr=req_yes'), { now: now + 60000, handleInbound });
    assert.ok(yes.messages[0].text.includes('今月1回目'), '「はい」で受け付けて件数を伝える');
    assert.strictEqual(count(), 1);
    assert.ok(ops[0].includes('【修正依頼】'), '運営へ回る');
    // 同じ「はい」をもう一度押しても、二重に数えない
    const again = await sl.handleEvent(db, pb('kr=req_yes'), { now: now + 120000, handleInbound });
    assert.strictEqual(count(), 1, '二重に数えない');
    assert.ok(again.messages[0].text.includes('もう一度'));
    // 30分たった確かめ待ちは無効
    await sl.handleEvent(db, msg('別の依頼'), { now, handleInbound });
    await sl.handleEvent(db, pb('kr=req_yes'), { now: now + 31 * 60000, handleInbound });
    assert.strictEqual(count(), 1, '時間切れは数えない');
  } finally { Object.assign(cfg.shopLine, prev); }
});

await check('Keiro専用の公式LINE: 送るのはつながっている方だけ・同じ知らせは1回・月の上限と停止スイッチで止まる・未連携は今までの通知ハブへ（2026-12-04）', async () => {
  const sl = require('../src/shopline');
  const cfg = require('../src/config');
  const prev = { ...cfg.shopLine };
  Object.assign(cfg.shopLine, { channelId: 'cid', channelSecret: 'sec', basicId: '@keirotest', monthlyCap: 3, paused: false });
  try {
    const db = freshDb();
    const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(TENANT);
    const now = Date.parse('2026-12-04T10:00:00+09:00');
    const sent = []; const hub = [];
    const opt = { now, token: 'tok', multicast: async (tok, to, text) => { sent.push({ to, text }); return { ok: true }; }, hubNotify: async (tt, text, key) => { hub.push(key); return { sent: true }; } };

    const r0 = await sl.notifyShop(db, t, 'A', 'k0', opt);
    assert.ok(r0.sent && hub.length === 1 && sent.length === 0, 'まだつないでいないお店は、今までの通知ハブへ送る');

    sl.link(db, t, 'U1', 'a', now); sl.link(db, t, 'U2', 'b', now);
    const r1 = await sl.notifyShop(db, t, 'B', 'k1', opt);
    assert.ok(r1.sent && r1.recipients === 2 && hub.length === 1, 'つながっていれば専用LINEへ（ハブへは送らない）');
    assert.deepStrictEqual(sent[0].to, ['U1', 'U2']);
    const r2 = await sl.notifyShop(db, t, 'B', 'k1', opt);
    assert.ok(!r2.sent && r2.reason === '送信済み' && sent.length === 1 && hub.length === 1, '同じ知らせは二度送らない（ハブへも回さない）');
    const r3 = await sl.notifyShop(db, t, 'C', 'k2', opt);
    assert.ok(!r3.sent && r3.reason === '月の上限' && sent.length === 1, '月の上限（3）を超える分は送らない');
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM shop_line_sends WHERE ok=1").get().n, 1);
    assert.strictEqual(db.prepare("SELECT COUNT(*) n FROM pragma_table_info('shop_line_sends') WHERE name='text'").get().n, 0, '本文は記録に残さない');

    cfg.shopLine.monthlyCap = 180; cfg.shopLine.paused = true;
    const r4 = await sl.notify(db, t, 'D', 'k3', opt);
    assert.ok(!r4.sent && sent.length === 1, '停止スイッチが入っていれば送らない');
    cfg.shopLine.paused = false;

    // 運営からのお知らせ：先に送り先だけ確かめられる。つながっているお店だけに送る
    const dry = await sl.announce(db, [], 'お知らせ', { ...opt, dryRun: true });
    assert.ok(dry.dry_run && dry.recipients === 2 && sent.length === 1, '確かめるだけでは送らない');
    const real = await sl.announce(db, [], 'お知らせ', opt);
    assert.ok(real.sent === 1 && sent.length === 2 && sent[1].text === 'お知らせ');
    const ov = sl.overview(db, now);
    assert.ok(ov.month_sent === 4 && ov.shops.find((s) => s.id === TENANT).linked === 2, '運営画面に、送った数とつながりが出る');
  } finally { Object.assign(cfg.shopLine, prev); }
});


await check('Keiro専用の公式LINE: 運営画面から Channel ID と secret でつなぐ（確かめてから保存・secretは返さない・受け口とメニューまで）（2026-12-04）', async () => {
  const sl = require('../src/shopline');
  const cfg = require('../src/config');
  const prev = { ...cfg.shopLine };
  Object.assign(cfg.shopLine, { channelId: '', channelSecret: '', basicId: '' });
  try {
    const db = freshDb();
    const calls = [];
    const line = {
      issueChannelAccessToken: async (id, sec) => (sec === 'a'.repeat(32) ? { ok: true, accessToken: 'tok', expiresIn: 2592000 } : { ok: false }),
      getBotInfo: async () => ({ ok: true, info: { basicId: '@keiro123', displayName: 'Keiro（ケイロ）' } }),
      setWebhookEndpoint: async (t, url) => { calls.push(url); return { ok: true }; },
      createRichMenu: async (t, m) => { calls.push('menu:' + m.areas.length); return { ok: true, richMenuId: 'rm1' }; },
      uploadRichMenuImage: async () => ({ ok: true }), setDefaultRichMenu: async () => ({ ok: true }), deleteRichMenu: async () => ({ ok: true }),
    };
    assert.strictEqual((await sl.connect(db, { channelId: 'abc', channelSecret: 'a'.repeat(32) }, { line })).ok, false, '数字でないIDは受けない');
    const bad = await sl.connect(db, { channelId: '2001234567', channelSecret: 'b'.repeat(32) }, { line });
    assert.ok(!bad.ok && !sl.configured(), 'LINEにつながらない値は保存しない');
    const ok = await sl.connect(db, { channelId: '2001234567', channelSecret: 'a'.repeat(32) }, { line, image: Buffer.from('x') });
    assert.ok(ok.ok && ok.basic_id === '@keiro123' && ok.webhook_ok && ok.menu_ok, JSON.stringify(ok));
    assert.ok(!JSON.stringify(ok).includes('a'.repeat(32)) && !JSON.stringify(ok).includes('tok'), 'secretとトークンは返さない');
    assert.ok(calls[0].endsWith('/webhook/keiro-line') && calls[1] === 'menu:3', '受け口とメニュー（3つのボタン）まで行う');
    assert.ok(sl.configured() && cfg.shopLine.basicId === '@keiro123', 'すぐ使える状態になる');
    const raw = db.prepare("SELECT value FROM app_settings WHERE key='shop_line_channel_secret'").get().value;
    assert.ok(!raw.includes('a'.repeat(32)), 'secretは暗号化して保存する');
  } finally { Object.assign(cfg.shopLine, prev); }
});

console.log('');
console.log(`結果: ${pass} passed, ${fail} failed`);
if (fail === 0) {
  console.log('PASS');
  process.exit(0);
} else {
  console.log('FAIL');
  process.exit(1);
}
}

main().catch((e) => { console.error(e); process.exit(1); });
