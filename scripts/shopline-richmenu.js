'use strict';

// Keiro専用の公式LINE「Keiro（ケイロ）」のトークの下のメニュー（3つのボタン）を作り直して、全員に出す。
// ふつうは運営画面の「つなぐ」で自動で反映される。画像を変えたあとに手で反映し直すときに使う。
//   node scripts/shopline-richmenu.js          … 作って反映する
//   node scripts/shopline-richmenu.js --dry    … 送る中身を表示するだけ（LINEには何も送らない）
const config = require('../src/config');
const { openDb } = require('../src/db');
const shopline = require('../src/shopline');

(async () => {
  if (process.argv.includes('--dry')) { console.log(JSON.stringify(shopline.richMenuObject(), null, 2)); return; }
  const db = openDb(config.dbPath);
  require('../src/appsettings').init(db);
  if (!shopline.configured()) throw new Error('公式LINEがまだつながっていません（運営画面の「つなぐ」から）');
  const token = await shopline.getToken(db);
  if (!token) throw new Error('トークンを発行できませんでした');
  const r = await shopline.applyRichMenu(db, token);
  if (!r.ok) throw new Error('反映できませんでした: ' + r.step);
  console.log('メニューを反映しました:', r.richMenuId);
})().catch((e) => { console.error(String((e && e.message) || e)); process.exit(1); });
