'use strict';
// 決済画面に登録メールアドレスを最初から入れる部品のテスト（外へは通信しない）
const assert = require('assert');
const c = require('../src/checkoutUrl');

const EMAIL = 'owner@example.com';
const SHORT = 'https://univa.cc/abc123';
const DEST = 'https://checkout.gopay.jp/info/11f1cd49-8d84-f638-998f-7f7f08c716ee?secret=xyz';
const redirectTo = (loc, status = 302) => async () => ({ status, headers: { get: (k) => (k.toLowerCase() === 'location' ? loc : null) } });

(async () => {
  // 足してよい先だけ
  assert.strictEqual(c.isUnivapayCheckoutUrl(DEST), true);
  assert.strictEqual(c.isUnivapayCheckoutUrl('http://checkout.gopay.jp/x'), false, 'http は不可');
  assert.strictEqual(c.isUnivapayCheckoutUrl('https://checkout.gopay.jp.evil.example/x'), false, '似たホストは不可');
  assert.strictEqual(c.isUnivapayCheckoutUrl('https://user:pw@checkout.gopay.jp/x'), false, '認証情報つきは不可');
  assert.strictEqual(c.isUnivapayCheckoutUrl(SHORT), false);
  assert.strictEqual(c.withPrefilledEmail(SHORT, EMAIL), null, '短いリンクには足さない');
  assert.strictEqual(c.withPrefilledEmail(DEST, 'あ@example.com'), null, '変わった形のメールは足さない');
  const u = new URL(c.withPrefilledEmail(DEST, EMAIL));
  assert.strictEqual(u.searchParams.get('emailAddress'), EMAIL);
  assert.strictEqual(u.searchParams.get('secret'), 'xyz', 'もとのパラメータは変えない');
  assert.ok(!c.urlForLog(c.withPrefilledEmail(DEST, EMAIL)).includes('example.com'), '記録にメールを出さない');
  assert.ok(!c.urlForLog(DEST).includes('secret'), '記録にパラメータを出さない');

  // 転送先を調べて足す
  c._clearCache();
  let calls = 0;
  const f = async (...a) => { calls++; return redirectTo(DEST)(...a); };
  let r = await c.buildCheckoutUrl(SHORT, EMAIL, { fetch: f });
  assert.strictEqual(r.emailPrefilled, true);
  assert.ok(r.url.startsWith('https://checkout.gopay.jp/') && r.url.includes('emailAddress=owner%40example.com'));
  r = await c.buildCheckoutUrl(SHORT, 'other@example.com', { fetch: f });
  assert.strictEqual(calls, 1, '転送先は覚えておき、毎回は調べない');
  assert.ok(r.url.includes('other%40example.com'), '覚えるのは転送先だけ（メールは覚えない）');

  // すでに決済画面のURLなら調べない
  c._clearCache();
  r = await c.buildCheckoutUrl(DEST, EMAIL, { fetch: async () => { throw new Error('呼ばれないはず'); } });
  assert.strictEqual(r.emailPrefilled, true);

  // 止めない：調べられない・転送先が別のホスト・転送でない・メールなし → もとのリンク
  const warns = [];
  const warn = (m, x) => warns.push(JSON.stringify([m, x]));
  for (const [name, fetchImpl, link] of [
    ['通信の失敗', async () => { throw Object.assign(new Error('boom owner@example.com'), { name: 'TimeoutError' }); }, 'https://univa.cc/e1'],
    ['別のホストへの転送', redirectTo('https://evil.example/pay?x=1'), 'https://univa.cc/e2'],
    ['転送ではない', redirectTo(null, 200), 'https://univa.cc/e3'],
  ]) {
    r = await c.buildCheckoutUrl(link, EMAIL, { fetch: fetchImpl, warn });
    assert.deepStrictEqual(r, { url: link, emailPrefilled: false }, name);
  }
  assert.ok(warns.length === 3 && !warns.join('').includes('example.com@') && !warns.join('').includes(EMAIL), '記録にメールを出さない');
  assert.ok(!warns.join('').includes('x=1'), '記録にパラメータを出さない');
  assert.deepStrictEqual(await c.buildCheckoutUrl(SHORT, '', { fetch: f }), { url: SHORT, emailPrefilled: false });
  assert.deepStrictEqual(await c.buildCheckoutUrl('', EMAIL, { fetch: f }), { url: null, emailPrefilled: false });
  assert.deepStrictEqual(await c.buildCheckoutUrl('http://univa.cc/x', EMAIL, { fetch: async () => { throw new Error('http は調べない'); } }), { url: 'http://univa.cc/x', emailPrefilled: false });

  // 調べられなかったあとは、しばらく調べ直さない
  c._clearCache();
  let n = 0;
  const bad = async () => { n++; throw new Error('x'); };
  await c.buildCheckoutUrl(SHORT, EMAIL, { fetch: bad, now: 0 });
  await c.buildCheckoutUrl(SHORT, EMAIL, { fetch: bad, now: 60 * 1000 });
  assert.strictEqual(n, 1);
  await c.buildCheckoutUrl(SHORT, EMAIL, { fetch: bad, now: 6 * 60 * 1000 });
  assert.strictEqual(n, 2);

  console.log('test-checkout-url: すべて通りました');
})().catch((e) => { console.error(e); process.exit(1); });
