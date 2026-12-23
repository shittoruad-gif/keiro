'use strict';

/**
 * Keiro専用の公式LINE「Keiro（ケイロ）」（お店の方が友だちになる）。2026-12-04
 *
 * 何をするか:
 *   1. お店とつなぐ … 管理画面のボタン（合言葉入りのリンク）を押すと、そのLINEがそのお店のものだと覚える。
 *   2. 数字を見る  … トークの下のボタンで、自分のお店の今月の数字を返す（Reply API＝通数に数えない）。
 *   3. 知らせる    … 月初のレポート・配信文の確認・通数の知らせ・運営からのお知らせを送る（Push＝通数に数える）。
 *   4. 受け付ける  … 修正のご依頼・配信文の「送信OK」・商品の終売/再開（中身は clientchat.js）。
 *
 * 守ること（CODE/責任あるAIのルール.md）:
 *   - 受け口は LINE の署名を確かめてから扱う（app.js）。届いた文は「データ」として扱い、指示としては実行しない。
 *   - 返す数字は、そのLINEとつながっているお店の分だけ。合言葉は推測できない長さにし、打ち間違いの回数に歯止めを置く。
 *   - 自動で送る数に月の上限（KEIRO_LINE_MONTHLY_CAP）を置く。止める手段は KEIRO_LINE_PAUSED=1。
 *   - 送った本文は記録に残さない（お店の名前や数字を二重に持たない）。残すのは種類・人数・時刻だけ。
 *
 * 環境変数が無ければ静かに無効（今までどおり、しっとる通知ハブを使う）。
 */
const crypto = require('crypto');
const config = require('./config');
const logger = require('./logger');
const appsettings = require('./appsettings');
const { newId } = require('./sign');

const TOKEN_KEY = 'shop_line_token';
const TOKEN_EXP_KEY = 'shop_line_token_expires_at';
const RENEW_BEFORE_MS = 7 * 24 * 3600 * 1000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // まぎらわしい I・O・0・1 は使わない
const CODE_RE = /KR-[A-HJ-NP-Z2-9]{10}/;
const PENDING_TTL_MS = 30 * 60 * 1000;
const MAX_FAILED_PER_HOUR = 5;

const failed = new Map(); // line_user_id → [時刻…]（合言葉の打ち間違いの歯止め。再起動で消えてよい）

function configured() {
  return Boolean(config.shopLine.channelId && config.shopLine.channelSecret);
}

async function getToken(db, opts = {}) {
  if (!db || !configured()) return '';
  const now = opts.now || Date.now();
  const saved = appsettings.getValue(db, TOKEN_KEY);
  const exp = Number(appsettings.getValue(db, TOKEN_EXP_KEY) || 0);
  if (saved && exp - now > RENEW_BEFORE_MS) return saved;
  const issue = opts.issue || require('./line').issueChannelAccessToken;
  const r = await issue(config.shopLine.channelId, config.shopLine.channelSecret);
  if (!r || !r.ok) {
    logger.warn('shop line: トークンを発行できませんでした', { reason: (r && r.error) || null });
    return saved || '';
  }
  appsettings.setValue(db, TOKEN_KEY, r.accessToken);
  appsettings.setValue(db, TOKEN_EXP_KEY, String(now + (r.expiresIn || 30 * 24 * 3600) * 1000));
  return r.accessToken;
}

// ---- つなぐ ----
function makeCode() {
  const b = crypto.randomBytes(10);
  let s = 'KR-';
  for (let i = 0; i < 10; i++) s += CODE_ALPHABET[b[i] % CODE_ALPHABET.length];
  return s;
}

/** お店の合言葉（無ければ作る）。 */
function ensureCode(db, tenant) {
  const row = db.prepare('SELECT shop_line_code FROM tenants WHERE id = ?').get(tenant.id);
  if (row && row.shop_line_code) return row.shop_line_code;
  for (let i = 0; i < 5; i++) {
    const code = makeCode();
    if (db.prepare('SELECT 1 FROM tenants WHERE shop_line_code = ?').get(code)) continue;
    db.prepare('UPDATE tenants SET shop_line_code = ? WHERE id = ?').run(code, tenant.id);
    return code;
  }
  throw new Error('合言葉を作れませんでした');
}

/** 押すと、合言葉が入力済みの状態でトークが開くリンク。 */
function linkUrl(code) {
  const id = String(config.shopLine.basicId || '').trim();
  if (!id || !code) return '';
  return `https://line.me/R/oaMessage/${encodeURIComponent(id)}/?${encodeURIComponent(code)}`;
}

function extractCode(text) {
  const t = String(text || '').normalize('NFKC').toUpperCase().replace(/[‐‑‒–—―ー－]/g, '-');
  const m = t.match(CODE_RE);
  return m ? m[0] : '';
}

function tooManyFailures(userId, now) {
  const list = (failed.get(userId) || []).filter((t) => now - t < 3600 * 1000);
  failed.set(userId, list);
  return list.length >= MAX_FAILED_PER_HOUR;
}
function noteFailure(userId, now) {
  const list = failed.get(userId) || [];
  list.push(now);
  failed.set(userId, list);
}

function linkedUsers(db, tenantId) {
  return db.prepare('SELECT line_user_id, display_name, linked_at FROM shop_line_links WHERE tenant_id = ? ORDER BY linked_at').all(tenantId);
}

/** このLINEとつながっているお店（新しくつないだ順）。解約・停止のお店は出さない。 */
function tenantsOfUser(db, lineUserId) {
  return db.prepare(
    `SELECT t.* FROM shop_line_links l JOIN tenants t ON t.id = l.tenant_id
     WHERE l.line_user_id = ? AND t.role = 'tenant' AND t.status = 'active' ORDER BY l.linked_at DESC`
  ).all(lineUserId);
}

function link(db, tenant, lineUserId, displayName, now) {
  db.prepare(
    `INSERT INTO shop_line_links (id, tenant_id, line_user_id, display_name, linked_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(tenant_id, line_user_id) DO UPDATE SET display_name = excluded.display_name`
  ).run(newId('sll'), tenant.id, lineUserId, displayName ? String(displayName).slice(0, 80) : null, now);
  logger.info('shop line: お店とつなぎました', { tenant_id: tenant.id });
}

function unlinkUser(db, lineUserId) {
  const r = db.prepare('DELETE FROM shop_line_links WHERE line_user_id = ?').run(lineUserId);
  db.prepare('DELETE FROM shop_line_pending WHERE line_user_id = ?').run(lineUserId);
  return r.changes;
}

// ---- 数字 ----
function monthStartJst(now) {
  const j = new Date(now + 9 * 3600 * 1000);
  return Date.UTC(j.getUTCFullYear(), j.getUTCMonth(), 1) - 9 * 3600 * 1000;
}
function stampJst(now) {
  const j = new Date(now + 9 * 3600 * 1000);
  return `${j.getUTCMonth() + 1}月${j.getUTCDate()}日 ${j.getUTCHours()}:${String(j.getUTCMinutes()).padStart(2, '0')}`;
}

function getStats(db, tenantId, now) {
  const since = monthStartJst(now);
  const n = (sql, ...a) => db.prepare(sql).get(tenantId, ...a).n;
  const sources = db.prepare(
    `SELECT COALESCE(NULLIF(source_media, ''), '不明') AS media, COUNT(*) AS n FROM friends
     WHERE tenant_id = ? AND created_at >= ? GROUP BY 1 ORDER BY n DESC LIMIT 3`
  ).all(tenantId, since);
  return {
    newFriends: n('SELECT COUNT(*) n FROM friends WHERE tenant_id = ? AND created_at >= ?', since),
    active: n("SELECT COUNT(*) n FROM friends WHERE tenant_id = ? AND status = 'active'"),
    total: n('SELECT COUNT(*) n FROM friends WHERE tenant_id = ?'),
    blocked: n("SELECT COUNT(*) n FROM friends WHERE tenant_id = ? AND status = 'blocked'"),
    clicks: n('SELECT COUNT(*) n FROM clicks WHERE tenant_id = ? AND created_at >= ? AND keiro_human(ua, ip) = 1', since),
    broadcasts: n("SELECT COUNT(*) n FROM broadcasts WHERE tenant_id = ? AND status = 'sent' AND created_at >= ?", since),
    sources,
  };
}

function buildStatsText(db, tenant, now) {
  const s = getStats(db, tenant.id, now);
  const lines = [
    `【${tenant.name || 'お店'}】の数字（${stampJst(now)} 時点）`,
    '',
    `今月、友だちが増えた数：${s.newFriends}人`,
    `いま、つながっている友だち：${s.active}人`,
    `（これまでの合計 ${s.total}人・ブロック ${s.blocked}人）`,
    `今月、リンクが押された数：${s.clicks}回`,
    `今月、送ったお知らせ：${s.broadcasts}回`,
  ];
  if (s.sources.length) {
    lines.push('', '今月、どこから来たか（多い順）');
    for (const r of s.sources) lines.push(`・${String(r.media).slice(0, 30)}：${r.n}人`);
  }
  lines.push('', `くわしい数字は管理画面で見られます。\n${config.baseUrl}/app#home`);
  return lines.join('\n');
}

// ---- 届いたものへの返事 ----
const text = (t, quick) => {
  const m = { type: 'text', text: String(t).slice(0, 4900) };
  if (quick) m.quickReply = { items: quick.map(([label, data]) => ({ type: 'action', action: { type: 'postback', label, data, displayText: label } })) };
  return m;
};
const MENU = [['今月の数字を見る', 'kr=stats'], ['使い方・困ったとき', 'kr=help']];

function helpText() {
  return [
    'Keiroの公式LINEでできること',
    '',
    '・「今月の数字」… 友だちが増えた数などを、すぐに見られます。',
    '・お知らせ … 画面の変更や、月の送れる数が残りわずかになったときにお知らせします。',
    '・直してほしい所 … このトークに書いて送ると、確かめのあとで受け付けます。',
    '',
    `管理画面：${config.baseUrl}/app`,
    '使い方：https://shittoruad-gif.github.io/line-guide/keiro/',
    '',
    '画面の操作で分からない所は、管理画面の「困ったとき」に書いていただくと、その場で答えが返ります。',
  ].join('\n');
}

function notLinkedText() {
  return 'まだ、お店とつながっていません。\n\nKeiroの管理画面を開き、ホームの「Keiroの公式LINEとつなぐ」のボタンを押してください。合言葉が入った状態でこのトークが開くので、そのまま送信すると、つながります。\n\n'
    + `管理画面：${config.baseUrl}/app`;
}

/**
 * LINEから届いた1件を扱い、返す文（Reply API用の messages）を決める。
 * @returns {Promise<{messages: object[]}>} 返すものが無ければ空
 */
async function handleEvent(db, ev, deps = {}) {
  const now = deps.now || Date.now();
  const userId = ev && ev.source && ev.source.userId;
  // グループ・複数人トークでは動かさない（ほかの方に数字が見えてしまうため）
  if (!userId || (ev.source.type && ev.source.type !== 'user')) return { messages: [] };

  if (ev.type === 'unfollow') { unlinkUser(db, userId); return { messages: [] }; }
  if (ev.type === 'follow') {
    const linked = tenantsOfUser(db, userId);
    return { messages: [linked.length ? text('友だち追加ありがとうございます。下のボタンから、今月の数字を見られます。', MENU) : text('友だち追加ありがとうございます。\n\n' + notLinkedText())] };
  }

  if (ev.type === 'postback') {
    const data = String((ev.postback && ev.postback.data) || '');
    const tenants = tenantsOfUser(db, userId);
    if (data === 'kr=help') return { messages: [text(helpText(), MENU)] };
    if (!tenants.length) return { messages: [text(notLinkedText())] };
    if (data === 'kr=stats') return { messages: tenants.slice(0, 3).map((t, i, a) => text(buildStatsText(db, t, now), i === a.length - 1 ? MENU : null)) };
    if (data === 'kr=req_yes' || data === 'kr=req_no') {
      const p = db.prepare('SELECT * FROM shop_line_pending WHERE line_user_id = ?').get(userId);
      db.prepare('DELETE FROM shop_line_pending WHERE line_user_id = ?').run(userId);
      if (data === 'kr=req_no') return { messages: [text('送らずに取り消しました。', MENU)] };
      if (!p || now - p.created_at > PENDING_TTL_MS) return { messages: [text('時間がたったため、取り消しました。お手数ですが、もう一度書いて送ってください。', MENU)] };
      const tenant = tenants.find((t) => t.id === p.tenant_id);
      if (!tenant) return { messages: [text(notLinkedText())] };
      const handle = deps.handleInbound || require('./clientchat').handleInbound;
      const r = await handle(db, tenant, p.text, { now });
      return { messages: [text(r.replyText || '受け付けました。')] };
    }
    return { messages: [] };
  }

  if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') return { messages: [] };
  const body = String(ev.message.text || '').slice(0, 2000);

  // 1) 合言葉 → お店とつなぐ
  const code = extractCode(body);
  if (code) {
    if (tooManyFailures(userId, now)) return { messages: [text('うまくつながらない状態が続いています。1時間ほどあけてから、管理画面のボタンでもう一度お試しください。')] };
    const tenant = db.prepare("SELECT * FROM tenants WHERE shop_line_code = ? AND role = 'tenant' AND status = 'active'").get(code);
    if (!tenant) { noteFailure(userId, now); return { messages: [text('合言葉が見つかりませんでした。管理画面の「Keiroの公式LINEとつなぐ」のボタンから、もう一度お試しください。')] }; }
    let name = null;
    try { const prof = deps.getProfile ? await deps.getProfile(userId) : null; name = prof && prof.displayName; } catch { /* 名前が取れなくても、つなぐのは続ける */ }
    link(db, tenant, userId, name, now);
    return { messages: [text(`「${tenant.name || 'お店'}」とつながりました。\n\nこれからは、Keiroからのお知らせがこのトークに届きます。下のボタンから、今月の数字をいつでも見られます。`, MENU)] };
  }

  const tenants = tenantsOfUser(db, userId);
  if (!tenants.length) return { messages: [text(notLinkedText())] };
  const tenant = tenants[0];

  // 2) よく使う言葉
  const n = body.replace(/\s/g, '');
  if (/^(数字|今月の数字|成績|友だち数)$/.test(n)) return { messages: tenants.slice(0, 3).map((t) => text(buildStatsText(db, t, now))) };
  if (/^(使い方|ヘルプ|困った|メニュー)$/.test(n)) return { messages: [text(helpText(), MENU)] };

  // 3) 配信文の「送信OK」・商品の終売/再開は、そのまま受ける。ふつうの文は、修正のご依頼かどうかを先に確かめる。
  const handle = deps.handleInbound || require('./clientchat').handleInbound;
  const r = await handle(db, tenant, body, { now, confirmChange: true });
  if (r.kind !== 'needs_confirm') return { messages: [text(r.replyText || '受け付けました。')] };
  db.prepare(
    `INSERT INTO shop_line_pending (line_user_id, tenant_id, text, created_at) VALUES (?, ?, ?, ?)
     ON CONFLICT(line_user_id) DO UPDATE SET tenant_id = excluded.tenant_id, text = excluded.text, created_at = excluded.created_at`
  ).run(userId, tenant.id, body, now);
  return {
    messages: [text(
      'この内容を「修正のご依頼」として当社に送りますか？\n\n'
      + `「${body.slice(0, 120)}${body.length > 120 ? '…' : ''}」\n\n`
      + (require('./clientchat').changesArePaid(db, tenant)
        ? 'LINE構築のご契約では、納品後の修正は有料です。先にお見積りをお送りします。'
        : '修正は月3回まで無料です。同じ月の4回目からは、別にお見積りになります。')
      + '思いついた分は、1通にまとめて送るのがおすすめです。',
      [['はい、送る', 'kr=req_yes'], ['送らない', 'kr=req_no']]
    )],
  };
}

// ---- 送る ----
function monthCount(db, now) {
  return db.prepare('SELECT COALESCE(SUM(recipients), 0) n FROM shop_line_sends WHERE ok = 1 AND created_at >= ?').get(monthStartJst(now)).n;
}

/**
 * このお店とつながっているLINEへ送る。
 * 戻り値の sent が false でも、呼び出し側は失敗扱いにしない（まだつないでいないお店は正常）。
 */
async function notify(db, tenant, body, dedupeKey, opts = {}) {
  const now = opts.now || Date.now();
  const kind = opts.kind || 'notify';
  if (!configured()) return { sent: false, reason: '専用LINE未設定' };
  if (config.shopLine.paused) return { sent: false, reason: '専用LINEは止めています' };
  const users = linkedUsers(db, tenant.id).map((u) => u.line_user_id);
  if (!users.length) return { sent: false, reason: '未連携' };
  if (dedupeKey && db.prepare('SELECT 1 FROM shop_line_sends WHERE dedupe_key = ?').get(dedupeKey)) return { sent: false, reason: '送信済み' };
  const cap = config.shopLine.monthlyCap;
  if (cap && monthCount(db, now) + users.length > cap) {
    logger.warn('shop line: 月の上限のため送りませんでした', { tenant_id: tenant.id, cap });
    return { sent: false, reason: '月の上限' };
  }
  const token = opts.token || await getToken(db, opts);
  if (!token) return { sent: false, reason: 'トークンなし' };
  const multicast = opts.multicast || require('./line').multicast;
  let ok = false;
  try {
    const r = await multicast(token, users, String(body || '').slice(0, 4900));
    ok = Boolean(r && r.ok !== false);
    if (!ok) logger.warn('shop line: 送れませんでした', { tenant_id: tenant.id, http_status: (r && r.http_status) || null });
  } catch (e) {
    logger.warn('shop line: 送信エラー', { tenant_id: tenant.id, err: String((e && e.message) || e) });
  }
  try {
    db.prepare('INSERT INTO shop_line_sends (id, tenant_id, kind, dedupe_key, recipients, ok, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(newId('sls'), tenant.id, kind, ok ? (dedupeKey || null) : null, users.length, ok ? 1 : 0, now);
  } catch (e) { logger.warn('shop line: 送った記録を残せませんでした', { err: String((e && e.message) || e) }); }
  return ok ? { sent: true, recipients: users.length } : { sent: false, reason: 'エラー' };
}

/**
 * お店へ知らせる共通の入口。専用LINEにつながっていればそこへ、まだなら今までの通知ハブへ送る。
 * （専用LINEへ移している途中のお店に、知らせが届かなくなるのを防ぐ）
 */
async function notifyShop(db, tenant, body, dedupeKey, opts = {}) {
  const r = await notify(db, tenant, body, dedupeKey, opts);
  if (r.sent || r.reason === '送信済み' || r.reason === '月の上限') return r;
  const hub = opts.hubNotify || require('./notifyhub').notify;
  return hub(tenant, body, dedupeKey);
}

// ---- 運営が公式LINEをつなぐ（運営画面から Channel ID と Channel secret を入れる） ----
const RICHMENU_KEY = 'shop_line_richmenu_id';
const MENU_W = 2500, MENU_H = 843, MENU_CW = Math.floor(MENU_W / 3);
function richMenuObject() {
  return {
    size: { width: MENU_W, height: MENU_H }, selected: true, name: 'keiro-shop-menu', chatBarText: 'メニュー',
    areas: [
      { bounds: { x: 0, y: 0, width: MENU_CW, height: MENU_H }, action: { type: 'postback', data: 'kr=stats', displayText: '今月の数字' } },
      { bounds: { x: MENU_CW, y: 0, width: MENU_CW, height: MENU_H }, action: { type: 'uri', uri: config.baseUrl + '/app' } },
      { bounds: { x: MENU_CW * 2, y: 0, width: MENU_W - MENU_CW * 2, height: MENU_H }, action: { type: 'postback', data: 'kr=help', displayText: '使い方・困ったとき' } },
    ],
  };
}

/** トークの下のメニュー（3つのボタン）を作って全員に出す。古いものは消す。 */
async function applyRichMenu(db, token, deps = {}) {
  const line = deps.line || require('./line');
  const img = deps.image || require('fs').readFileSync(require('path').join(__dirname, '..', 'scripts', 'assets', 'shopline-richmenu.png'));
  const old = appsettings.getValue(db, RICHMENU_KEY);
  const created = await line.createRichMenu(token, richMenuObject());
  if (!created || created.ok === false || !created.richMenuId) return { ok: false, step: 'メニューの作成' };
  const up = await line.uploadRichMenuImage(token, created.richMenuId, img, 'image/png');
  if (!up || up.ok === false) return { ok: false, step: '画像の登録' };
  const def = await line.setDefaultRichMenu(token, created.richMenuId);
  if (!def || def.ok === false) return { ok: false, step: '全員に出す設定' };
  appsettings.setValue(db, RICHMENU_KEY, created.richMenuId);
  if (old && old !== created.richMenuId) { try { await line.deleteRichMenu(token, old); } catch { /* 古いメニューが消せなくても続ける */ } }
  return { ok: true, richMenuId: created.richMenuId };
}

/**
 * Channel ID と Channel secret で公式LINEにつなぐ。
 * 先にトークンを発行して確かめ、通ったときだけ保存する。続けて、受け口（Webhook）の登録とメニューの反映まで行う。
 * 戻り値に secret やトークンは入れない。
 */
async function connect(db, { channelId, channelSecret }, deps = {}) {
  const line = deps.line || require('./line');
  const id = String(channelId || '').trim(); const secret = String(channelSecret || '').trim();
  if (!/^\d{6,20}$/.test(id)) return { ok: false, error: 'Channel ID は数字で入れてください' };
  if (!/^[0-9a-f]{32}$/i.test(secret)) return { ok: false, error: 'Channel secret は英数字32文字です' };
  const issued = await line.issueChannelAccessToken(id, secret);
  if (!issued || !issued.ok) return { ok: false, error: 'この Channel ID と Channel secret では、LINEにつながりませんでした。Messaging API が有効か、写し間違いがないかを確かめてください' };
  const info = await line.getBotInfo(issued.accessToken);
  const basicId = (info && info.info && info.info.basicId) || '';
  const name = (info && info.info && info.info.displayName) || '';
  if (!basicId) return { ok: false, error: '公式LINEの情報を読めませんでした' };
  appsettings.saveShopLine(db, { channelId: id, channelSecret: secret, basicId });
  appsettings.setValue(db, TOKEN_KEY, issued.accessToken);
  appsettings.setValue(db, TOKEN_EXP_KEY, String((deps.now || Date.now()) + (issued.expiresIn || 30 * 24 * 3600) * 1000));
  const hook = await line.setWebhookEndpoint(issued.accessToken, config.baseUrl + '/webhook/keiro-line');
  let menu = { ok: false, step: '未実行' };
  try { menu = await applyRichMenu(db, issued.accessToken, deps); } catch (e) { menu = { ok: false, step: String((e && e.message) || e).slice(0, 80) }; }
  logger.info('shop line: 公式LINEをつなぎました', { basic_id: basicId, webhook_ok: Boolean(hook && hook.ok), menu_ok: Boolean(menu.ok) });
  return { ok: true, name, basic_id: basicId, webhook_ok: Boolean(hook && hook.ok), menu_ok: Boolean(menu.ok), menu_step: menu.ok ? null : menu.step };
}

/** 運営画面用：お店ごとのつながり具合と、今月このチャネルから送った数。 */
function overview(db, now) {
  const rows = db.prepare("SELECT id, name, email, status FROM tenants WHERE role = 'tenant' ORDER BY created_at").all();
  return {
    configured: configured(),
    paused: config.shopLine.paused,
    basic_id: config.shopLine.basicId || '',
    month_sent: monthCount(db, now || Date.now()),
    monthly_cap: config.shopLine.monthlyCap,
    shops: rows.map((t) => {
      const users = linkedUsers(db, t.id);
      const s = getStats(db, t.id, now || Date.now());
      return { id: t.id, name: t.name || t.email, status: t.status, linked: users.length, linked_names: users.map((u) => u.display_name || '（お名前なし）'), new_friends: s.newFriends, active_friends: s.active, clicks: s.clicks, broadcasts: s.broadcasts };
    }),
  };
}

/** 運営からのお知らせを、選んだお店（つながっている所だけ）へ送る。 */
async function announce(db, tenantIds, body, opts = {}) {
  const now = opts.now || Date.now();
  const all = db.prepare("SELECT * FROM tenants WHERE role = 'tenant' AND status = 'active'").all();
  const targets = (tenantIds && tenantIds.length ? all.filter((t) => tenantIds.includes(t.id)) : all).filter((t) => linkedUsers(db, t.id).length);
  const recipients = targets.reduce((a, t) => a + linkedUsers(db, t.id).length, 0);
  if (opts.dryRun) return { dry_run: true, shops: targets.map((t) => t.name || t.email), recipients, month_sent: monthCount(db, now), monthly_cap: config.shopLine.monthlyCap };
  const batch = newId('ann');
  const results = [];
  for (const t of targets) {
    const r = await notify(db, t, body, `announce:${batch}:${t.id}`, { ...opts, now, kind: 'announce' });
    results.push({ shop: t.name || t.email, sent: Boolean(r.sent), reason: r.reason || null });
  }
  return { shops: results, sent: results.filter((r) => r.sent).length };
}

module.exports = {
  configured, getToken, ensureCode, linkUrl, extractCode, linkedUsers, tenantsOfUser, link, unlinkUser,
  getStats, buildStatsText, handleEvent, notify, notifyShop, overview, announce, monthCount, helpText, connect, applyRichMenu, richMenuObject,
  _failed: failed,
};
