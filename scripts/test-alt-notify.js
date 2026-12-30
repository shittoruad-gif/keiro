'use strict';
// 決めたお店の知らせだけ別の公式LINEへ回ることを確かめる（通信はしない）
process.env.NOTIFY_HUB_URL = 'https://hub.example'; process.env.NOTIFY_HUB_KEY = 'hubkey';
const assert = require('assert');
const hub = require('../src/notifyhub');
const calls = [];
let reply = { sent: 1 };
global.fetch = async (url, o) => { calls.push({ url, auth: o.headers.Authorization }); return { ok: true, status: 200, text: async () => JSON.stringify(reply) }; };
(async () => {
  const a = { id: 'tnt_a', notify_code: 'A' }, b = { id: 'tnt_b', notify_code: 'B' };
  await hub.notify(a, 'x', 'k');
  assert.deepStrictEqual(calls.pop(), { url: 'https://hub.example/notify', auth: 'Bearer hubkey' });
  Object.assign(process.env, { ALT_NOTIFY_URL: 'https://alt.example/f/', ALT_NOTIFY_KEY: 'altkey', ALT_NOTIFY_TENANTS: 'tnt_a' });
  assert.strictEqual((await hub.notify(a, 'x', 'k')).sent, true);
  assert.deepStrictEqual(calls.pop(), { url: 'https://alt.example/f/notify', auth: 'Bearer altkey' });
  await hub.notify(b, 'x', 'k');
  assert.strictEqual(calls.pop().url, 'https://hub.example/notify');
  reply = { sent: 0, skipped: true };
  assert.deepStrictEqual(await hub.notify(a, 'x', 'k'), { sent: false, reason: '送信済み' });
  console.log('OK 送り先の切り替え');
})().catch((e) => { console.error(e); process.exit(1); });
