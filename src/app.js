'use strict';

const path = require('path');
const fs = require('fs');
const express = require('express');
const cookieParser = require('cookie-parser');

const config = require('./config');
const logger = require('./logger');
const { getIp, escapeHtml } = require('./util');
const { signToken, verifyToken, verifyLineSignature, verifyForwardToken, newId, sha256hex } = require('./sign');
const mailer = require('./mailer');
const terms = require('./terms');
const cancel = require('./cancel');
const linetoken = require('./linetoken');
const { applyMatch, applyFollowHint } = require('./match');
const { deleteLinkCascade } = require('./links');
const { replyGreeting, replyText, replyMessages, pushMessages, getProfile: lineProfile, getBotInfo, buildTextImageMessages } = require('./line');
const { dispatchPostbacks } = require('./postback');
const { createRateLimiter } = require('./ratelimit');
const authmod = require('./auth');
const tenantmod = require('./tenant');
const billing = require('./billing');
const codes = require('./codes');
const pwreset = require('./pwreset');
const appsettings = require('./appsettings');
const univapay = require('./univapay');
const steps = require('./steps');
const friends = require('./friends');
const broadcast = require('./broadcast');
const autoreply = require('./autoreply');
const identify = require('./identify');
const diagnosis = require('./diagnosis');
const richmenu = require('./richmenu');
const presets = require('./presets');
const analytics = require('./analytics');
const clientreports = require('./clientreports');
const coupons = require('./coupons');
const birthday = require('./birthday');
const stampcard = require('./stampcard');
const tickets = require('./tickets');
const inbox = require('./inbox');
const reminders = require('./reminders');
const vacancy = require('./vacancy');
const usage = require('./usage');
const report = require('./report');
const preview = require('./preview');
const templating = require('./templating');
const support = require('./support');
const forms = require('./forms');
const trackurl = require('./trackurl');
const launch = require('./launch');
const aisetup = require('./aisetup');
const prokit = require('./prokit');

const CLAIM_TOKEN_MAX_AGE_SEC = 60 * 60 * 24 * 7;
const PUB = path.join(__dirname, '..', 'public');

function sendPage(res, file) {
  res.sendFile(path.join(PUB, file));
}

function createApp(db) {
  const app = express();
  // 信頼するプロキシは1段（Coolify/Traefikのリバースプロキシ）。true(全段信頼)にすると
  // クライアントが X-Forwarded-For を偽装して req.ip を乗っ取れ、レート制限を回避できる。
  app.set('trust proxy', 1);
  app.disable('x-powered-by');
  app.use(cookieParser());

  const limiter = createRateLimiter(config.rateLimit);
  const authLimiter = createRateLimiter({ windowSec: 60, max: 20 });
  const codeLimiter = createRateLimiter({ windowSec: 60, max: 10 }); // パスコード総当たり抑止
  // 公開フォームの送信（セキュリティ点検 2026-10-09）: 1回の送信ごとに院へメール＋LINE通知（無料通数を消費）と
  // Metaへの成果送信が走るため、汎用の120回/分では連打で通数切れ・広告の学習汚染が起きる。IPごと10分10回まで。
  const formSubmitLimiter = createRateLimiter({ windowSec: 600, max: 10 });
  const { requireAuth, requireOperator } = authmod.makeAuth(db);

  billing.ensureDefaultPlan(db);
  appsettings.init(db); // 運営画面で保存したUnivaPay設定をconfigへ反映

  // 誕生日配信：毎時実行（processBirthdays内部で0時台のみ実際に送信）。
  // unref: テスト・graceful shutdown時にプロセスを塞がない
  const birthdayTimer = setInterval(() => birthday.processBirthdays(db).catch((e) => logger.error('birthday scheduler', { err: String(e && e.message || e) })), 60 * 60 * 1000);
  if (birthdayTimer.unref) birthdayTimer.unref();

  // 月次成果レポート: 毎時チェック（毎月1〜3日9時以降に前月ぶんを送信）
  const reportTimer = setInterval(() => report.processMonthlyReports(db).catch((e) => logger.error('monthly report scheduler', { err: String(e && e.message || e) })), 60 * 60 * 1000);
  if (reportTimer.unref) reportTimer.unref();

  // LINEトークンの能動疎通チェック: 毎時タイマー・8時台のみ・1日1回。
  // 失効（401/403）へ遷移したら院と運営へメール、回復したらフラグをクリア。
  // ネットワークエラーや5xxは一時障害の可能性があるため失効扱いにしない。
  let lastTokenCheckDay = null;
  async function checkLineTokens() {
    const d = new Date();
    const day = d.toDateString();
    if (d.getHours() !== 8 || lastTokenCheckDay === day) return;
    lastTokenCheckDay = day;
    const rows = db.prepare("SELECT * FROM tenants WHERE role='tenant' AND status='active' AND line_channel_access_token IS NOT NULL").all();
    for (const t of rows) {
      try {
        const token = tenantmod.resolveSettings(t).line.channelAccessToken;
        if (!token) continue;
        const r = await getBotInfo(token);
        if (r.ok) {
          if (t.line_token_error_at) {
            db.prepare('UPDATE tenants SET line_token_error_at = NULL WHERE id = ?').run(t.id);
            logger.info('line token recovered', { tenant_id: t.id });
          }
        } else if (r.http_status === 401 || r.http_status === 403) {
          if (!t.line_token_error_at) {
            db.prepare('UPDATE tenants SET line_token_error_at = ? WHERE id = ?').run(Date.now(), t.id);
            logger.warn('line token invalid', { tenant_id: t.id, status: r.http_status });
            mailer.sendMail({
              to: t.email,
              subject: '[Keiro] ⚠️ LINEとの接続が切れています（要ご確認）',
              text: `${t.name || ''} 様\n\nKeiroとLINE公式アカウントの接続が切れていることを検知しました。\nこのままでは自動返信・配信・計測が動きません。\n\nお手数ですが、Keiroの「かんたんスタート（LINE連携ウィザード）」の手順で、アクセストークンを再発行して貼り直してください。\n${config.baseUrl}/app\n\nご不明な場合は、アプリ内の「質問・サポート」からご連絡ください。すぐにお手伝いします。`,
            }).catch(() => {});
            if (config.operator.email) {
              mailer.sendMail({
                to: config.operator.email,
                subject: `[Keiro] ⚠️ LINEトークン失効: ${t.name || t.email}`,
                text: `院: ${t.name || ''}（${t.email}）\nHTTP ${r.http_status}\n院にも再設定案内メールを送信済み。フォローアップ推奨。`,
              }).catch(() => {});
            }
          }
        }
      } catch (e) { logger.error('token check error', { tenant_id: t.id, err: String((e && e.message) || e) }); }
    }
  }
  const tokenTimer = setInterval(() => checkLineTokens().catch((e) => logger.error('token check scheduler', { err: String(e && e.message || e) })), 60 * 60 * 1000);
  if (tokenTimer.unref) tokenTimer.unref();

  // ---- ヘルスチェック ----
  app.get('/healthz', (req, res) => {
    try { db.prepare('SELECT 1').get(); res.json({ ok: true, ts: Date.now() }); }
    catch (e) { logger.error('healthz db error', { err: String((e && e.message) || e) }); res.status(503).json({ ok: false }); }
  });

  // ---- 外部連携API: 合言葉ヒット集計（Threads Studio等の投稿別問い合わせ計測用） ----
  // 受信メッセージ（inbox_messages direction='in'）から、指定キーワードを含む
  // メッセージの発生時刻を返す。呼び出し側が「どの投稿の合言葉か」を紐付ける。
  // 認可: app_settings の integ_hits_key_<tenantId> に保存された SHA-256 と
  //       x-api-key ヘッダのハッシュを照合（キー未設定のテナントは常に404）。
  app.get('/api/integ/:tenantId/inquiry-hits', limiter, (req, res) => {
    try {
      const tenantId = String(req.params.tenantId || '');
      if (!/^tnt_[0-9a-f]{16,64}$/.test(tenantId)) return res.status(404).json({ error: 'not found' });
      const stored = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`integ_hits_key_${tenantId}`);
      const apiKey = String(req.get('x-api-key') || '');
      if (!stored || !stored.value || !apiKey || sha256hex(apiKey) !== stored.value) {
        return res.status(404).json({ error: 'not found' });
      }
      const keywords = String(req.query.keywords || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 20);
      if (!keywords.length) return res.status(400).json({ error: 'keywords required' });
      const minSince = Date.now() - 90 * 24 * 60 * 60 * 1000; // 最大90日
      const since = Math.max(Number(req.query.since) || minSince, minSince);
      const rows = db.prepare(
        `SELECT text, created_at FROM inbox_messages
         WHERE tenant_id = ? AND direction = 'in' AND created_at >= ?
         ORDER BY created_at ASC LIMIT 5000`
      ).all(tenantId, since);
      const hits = [];
      for (const r of rows) {
        const kw = keywords.find((k) => String(r.text || '').includes(k));
        if (kw) hits.push({ keyword: kw, at: r.created_at });
      }
      res.json({ ok: true, since, count: hits.length, hits });
    } catch (e) {
      logger.error('inquiry-hits error', { err: String((e && e.message) || e) });
      res.status(500).json({ error: 'internal' });
    }
  });

  // ブラウザからのワンタイムLINE連携（webhook_tokenで認可・no-cors POST対応）。
  // LINE Developers画面から secret/token を直接Keiroへ送るために使用。
  app.options('/connect/line', (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Access-Control-Allow-Headers', 'Content-Type');
    res.status(204).end();
  });
  app.post('/connect/line', limiter, express.json({ type: () => true, limit: '64kb' }), async (req, res) => {
    res.set('Access-Control-Allow-Origin', '*');
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    const tenant = b.webhook_token ? db.prepare('SELECT * FROM tenants WHERE webhook_token = ?').get(b.webhook_token) : null;
    if (!tenant) return res.status(404).json({ error: 'not found' });
    if (b.oa_add_url) tenantmod.updateTenantSettings(db, tenant.id, { line_oa_add_url: b.oa_add_url });
    // 既に接続済みのアカウントのLINE認証情報が上書きされる場合は、乗っ取り検知のため運営へ通知（初回接続は通知しない）
    const wasConnected = !!tenant.line_channel_access_token;
    const notifyOverwrite = () => {
      if (!wasConnected || !config.operator.email) return;
      mailer.sendMail({
        to: config.operator.email,
        subject: `[Keiro] LINE接続情報が再設定されました: ${tenant.name || tenant.email}`,
        text: `テナント: ${tenant.name || ''}（${tenant.email}）のLINE接続情報が、接続用ページから再設定されました。\nご本人による再接続であれば問題ありません。心当たりがない場合はご確認ください。`,
      }).catch(() => {});
    };
    // Channel ID か長期トークンがあれば、LINEにつながることを確かめてから保存する（2026-10-25：失敗したら今の設定を変えない）
    if (b.channel_id || b.channel_access_token) {
      try {
        const r = await linetoken.connect(db, tenant, { channelId: b.channel_id, channelSecret: b.channel_secret, accessToken: b.channel_access_token, by: 'connect-page' });
        logger.info('line connected via browser', { tenant_id: tenant.id, ok: r.ok, mode: r.mode || null, overwrite: wasConnected });
        if (!r.ok) return res.status(400).json({ ok: false, error: r.error });
        notifyOverwrite();
        return res.json({ ok: true, token_issued: r.mode === 'auto', expires_at: r.expires_at, bot_name: r.bot_name, basic_id: r.basic_id });
      } catch (e) {
        return res.status(500).json({ ok: false, error: String((e && e.message) || e) });
      }
    }
    // Channel secret だけ（トークンはあとで）：これまでどおり保存だけ
    if (b.channel_secret) tenantmod.updateTenantSettings(db, tenant.id, { line_channel_secret: b.channel_secret });
    logger.info('line secret saved via browser', { tenant_id: tenant.id, has_secret: !!b.channel_secret, has_oa: !!b.oa_add_url });
    res.json({ ok: true });
  });

  // 接続テスト（webhook_tokenで認可）: 保存済みトークンでLINEのbot情報が取れるか確認。秘密情報は返さない。
  app.post('/connect/line/check', limiter, express.json({ type: () => true, limit: '8kb' }), async (req, res) => {
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    const tenant = b.webhook_token ? db.prepare('SELECT * FROM tenants WHERE webhook_token = ?').get(b.webhook_token) : null;
    if (!tenant) return res.status(404).json({ error: 'not found' });
    try {
      const settings = tenantmod.resolveSettings(tenant);
      if (!settings.line.channelAccessToken) return res.json({ ok: false, error: 'トークン未設定' });
      const r = await getBotInfo(settings.line.channelAccessToken);
      if (!r || !r.ok) return res.json({ ok: false, error: 'LINE接続エラー' });
      res.json({ ok: true, bot_name: (r.info && r.info.displayName) || null });
    } catch (e) {
      logger.error('connect check error', { err: String((e && e.message) || e) });
      res.json({ ok: false, error: 'check failed' });
    }
  });

  // =====================================================================
  // 公開ページ（認証不要）
  // =====================================================================

  // クーポン公開ページ：/p/:public_token/coupon
  // 公開URLには public_token を使う（webhook_token=LINE連携の書き換え権限は公開しない）。
  // クーポンページ（?u=友だき別トークンがあれば、有効期限・使用状況を本人向けに表示し「使用済みにする」ボタンを出す）
  function couponPageContext(req) {
    const tenant = db.prepare('SELECT id, name, line_oa_add_url FROM tenants WHERE public_token = ?').get(req.params.token);
    if (!tenant) return null;
    let friend = null;
    const u = (req.query && req.query.u) || (req.body && req.body.u) || null;
    if (u) {
      const payload = verifyToken(config.secret, String(u), 365 * 24 * 3600);
      if (payload && payload.t === tenant.id && payload.u) {
        friend = db.prepare('SELECT id, line_user_id, display_name, created_at FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(tenant.id, payload.u) || null;
      }
    }
    return { tenant, friend, u: friend ? String(u) : null };
  }
  const fmtDate = (ms) => new Date(ms).toLocaleDateString('ja-JP', { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Tokyo' });
  const fmtDateWd = (ms) => { const d = new Date(ms + 9 * 3600 * 1000); return `${d.getUTCMonth() + 1}月${d.getUTCDate()}日（${'日月火水木金土'[d.getUTCDay()]}）`; };
  const fmtDateTime = (ms) => new Date(ms).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });

  // 友だちに見せるクーポンの一覧（クーポンページと来店カードの画面で共用）
  function couponEntries(tenant, friend) {
    const allList = db.prepare(
      'SELECT id, title, description, discount_text, expires_at, valid_days, audience_type, audience_value FROM coupons WHERE tenant_id = ? AND active = 1 ORDER BY created_at DESC'
    ).all(tenant.id);
    const now = Date.now();
    const friendFull = friend ? db.prepare('SELECT tags, birthday FROM friends WHERE id = ?').get(friend.id) : null;
    const friendTags = String((friendFull && friendFull.tags) || '').split(',').map((s) => s.trim()).filter(Boolean);
    // 誕生日クーポン: 誕生月とその前月だけ表示し、有効期限＝誕生月の末日
    const bdMonth = friendFull && /^\d{2}-\d{2}$/.test(friendFull.birthday || '') ? parseInt(friendFull.birthday.slice(0, 2), 10) : null;
    const nowJst = new Date(now + 9 * 3600 * 1000);
    const curM = nowJst.getUTCMonth() + 1, curY = nowJst.getUTCFullYear();
    const nextM = curM === 12 ? 1 : curM + 1;
    const birthdayWindow = bdMonth != null && (bdMonth === curM || bdMonth === nextM);
    const birthdayExpAt = bdMonth != null ? (() => { const y = bdMonth >= curM ? curY : curY + 1; return Date.UTC(y, bdMonth, 0, 23 - 9, 59, 59); })() : null; // 誕生月の末日23:59 JST
    const list = allList.filter((c) => {
      if (c.audience_type === 'tag') return friend ? friendTags.includes(String(c.audience_value || '')) : false;
      if (c.audience_type === 'birthday') return friend ? birthdayWindow : false;
      return true;
    });
    return list.map((c) => {
      // 有効期限: 固定日付 > 友だち追加からN日 > 誕生月の末日 > 期限なし
      const expAt = c.expires_at || (c.valid_days && friend ? friend.created_at + c.valid_days * 86400000 : null) || (c.audience_type === 'birthday' ? birthdayExpAt : null);
      const expired = !!(expAt && expAt < now);
      let use = null;
      if (friend) {
        use = db.prepare('SELECT id, used_at FROM coupon_uses WHERE coupon_id = ? AND tenant_id = ? AND (friend_id = ? OR line_user_id = ?) ORDER BY used_at DESC, sent_at DESC LIMIT 1')
          .get(c.id, tenant.id, friend.id, friend.line_user_id);
        if (!use && !expired) {
          // 初めて開いた時点で「受け取り」を記録（使用済みマークの対象にする）
          db.prepare('INSERT OR IGNORE INTO coupon_uses (id, coupon_id, tenant_id, friend_id, line_user_id, sent_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(newId('cuse'), c.id, tenant.id, friend.id, friend.line_user_id, now);
          use = { used_at: null };
        }
      }
      const used = !!(use && use.used_at);
      const daysLeft = expAt ? Math.max(0, Math.ceil((expAt - now) / 86400000)) : null;
      const expStr = expAt ? `${fmtDate(expAt)}まで${!expired && daysLeft != null ? `（あと${daysLeft}日）` : ''}` : (c.valid_days ? `友だち追加から${c.valid_days}日間` : '期限なし');
      return { c, expired, used, usedAt: used ? use.used_at : null, canUndo: used && now - use.used_at < coupons.UNDO_MS, expStr };
    });
  }

  // クーポン1枚のHTML（使用済みにする／5分以内の取り消し）。back=card のときは来店カードの画面へ戻す
  function couponItemHtml(e, { token, u, friend, ctaUrl, back }) {
    const { c, expired, used } = e;
    const hidden = `<input type="hidden" name="coupon_id" value="${escapeHtml(c.id)}"><input type="hidden" name="u" value="${escapeHtml(u || '')}">${back ? `<input type="hidden" name="back" value="${escapeHtml(back)}">` : ''}`;
    const status = used ? `<div class="status used"><b>使用済み</b><span>${escapeHtml(fmtDateTime(e.usedAt))} に使用</span></div>`
      : expired ? '<div class="status expired-s">期限切れ</div>'
      : friend ? '<div class="status ok"><i></i>未使用（ご利用いただけます）</div>' : '';
    // 確認の文にクーポン名を入れる（どれを使用済みにするか、店員が見て分かるように）
    const ask = escapeHtml(JSON.stringify(`「${c.title}」を使用済みにしますか？\n店員の方が押してください。`));
    const useBtn = (friend && !used && !expired)
      ? `<form method="post" action="/p/${escapeHtml(token)}/coupon/use" onsubmit="return confirm(${ask})">${hidden}
           <button class="usebtn" type="submit">店員が押す：使用済みにする</button></form>` : '';
    const undoBtn = (friend && used && e.canUndo)
      ? `<form method="post" action="/p/${escapeHtml(token)}/coupon/undo" onsubmit="return confirm('使用済みを取り消して、未使用に戻しますか？')">${hidden}
           <button class="undobtn" type="submit">押し間違えたときは取り消す（5分以内）</button></form>` : '';
    return `
        <div class="coupon${expired || used ? ' expired' : ''}${used ? ' is-used' : ''}">
          ${used ? '<div class="stamp">使用済</div>' : ''}
          <div class="badge">${escapeHtml(c.discount_text || 'クーポン')}</div>
          <h2>${escapeHtml(c.title)}</h2>
          ${c.description ? `<p>${escapeHtml(c.description).replace(/\n/g, '<br>')}</p>` : ''}
          <div class="exp">有効期限：${escapeHtml(e.expStr)}</div>
          ${status}
          ${useBtn}${undoBtn}
          ${ctaUrl && !friend ? `<a class="btn" href="${escapeHtml(ctaUrl)}">LINEで友だち追加して受け取る →</a>` : ''}
        </div>`;
  }

  app.get('/p/:token/coupon', limiter, (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    // href に javascript: 等を出さない（セキュリティ点検 2026-10-09）。友だち追加URLは院が自由に入力できるため、
    // 「javascript:…」を入れられると、このページ（Keiroと同じドメイン）でボタンを押した人のログイン状態で
    // スクリプトが動き、運営アカウントが開けば全院の管理操作ができてしまう。http(s)/line のみ通す。
    const ctaRaw = (tenant.line_oa_add_url || '').trim();
    const ctaUrl = /^(https?:\/\/|line:\/\/)/i.test(ctaRaw) ? ctaRaw : '';
    const items = couponEntries(tenant, friend).map((e) => couponItemHtml(e, { token: req.params.token, u, friend, ctaUrl })).join('');
    const who = friend ? `<p class="sub">${escapeHtml(friend.display_name || 'お客様')}さんのクーポン</p>` : '<p class="sub note">LINEのメニュー「クーポン」から開くと、有効期限と使用状況が表示されます</p>';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>クーポン | ${escapeHtml(tenant.name || '')}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Helvetica Neue',Arial,sans-serif;background:#f6f3ee;color:#333;padding:16px}
h1{text-align:center;font-size:20px;padding:20px 0 4px;color:#a82c3e}
.sub{text-align:center;color:#666;font-size:13px;margin-bottom:20px}.note{color:#999}
.coupon{background:#fff;border-radius:16px;padding:24px 20px;margin-bottom:16px;box-shadow:0 2px 8px rgba(0,0,0,.08);position:relative;overflow:hidden}
.coupon::before{content:'';position:absolute;top:0;left:0;width:6px;height:100%;background:#a82c3e}
.coupon.is-used::before{background:#999}
.stamp{position:absolute;top:18px;right:14px;transform:rotate(10deg);border:3px solid #b02828;color:#b02828;font-weight:bold;font-size:20px;padding:2px 12px;border-radius:8px;opacity:.85}
.badge{display:inline-block;background:#a82c3e;color:#fff;font-size:14px;font-weight:bold;padding:4px 12px;border-radius:20px;margin-bottom:12px}
.coupon h2{font-size:18px;margin-bottom:8px;line-height:1.4}
.coupon p{font-size:14px;color:#555;line-height:1.6;margin-bottom:10px;white-space:pre-wrap}
.exp{font-size:14px;color:#a82c3e;font-weight:bold;margin-bottom:10px}
.status{font-size:14px;font-weight:bold;padding:10px 12px;border-radius:10px;margin-bottom:12px}
.status.ok{background:#e9f7ec;color:#2e5e40}.status.ok i{display:inline-block;width:9px;height:9px;border-radius:50%;background:#28a050;margin-right:6px}
.status.used{background:#8f877c;color:#fff;text-align:center}.status.used b{display:block;font-size:18px}.status.used span{font-weight:normal;font-size:13px}
.status.expired-s{background:#fdecec;color:#a33}
.usebtn{width:100%;background:#fff;color:#a82c3e;border:2px solid #a82c3e;padding:12px;border-radius:10px;font-weight:bold;font-size:15px;cursor:pointer}
.undobtn{width:100%;background:none;border:1px solid #999;color:#555;padding:9px;border-radius:10px;font-size:13px;cursor:pointer}
.btn{display:block;background:#06c755;color:#fff;text-align:center;padding:12px;border-radius:10px;text-decoration:none;font-weight:bold;font-size:15px;margin-top:8px}
.expired{opacity:.75}
.empty{text-align:center;padding:40px;color:#999}
</style></head><body>
<h1>${escapeHtml(tenant.name || '')}</h1>
${who}
${items || '<div class="empty">現在利用できるクーポンはありません</div>'}
</body></html>`);
  });

  const backTo = (req, u) => `/p/${encodeURIComponent(req.params.token)}/${req.body && req.body.back === 'card' ? 'card' : 'coupon'}?u=${encodeURIComponent(u)}`;

  // 使用済みマーク（店員がお客様の画面で押す）
  app.post('/p/:token/coupon/use', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ使用済みにできます');
    const couponId = String((req.body && req.body.coupon_id) || '');
    const r = coupons.markUsed(db, tenant.id, couponId, { friendId: friend.id });
    if (r.error) logger.warn('coupon use mark failed', { tenant_id: tenant.id, couponId, err: r.error });
    else logger.info('coupon used', { tenant_id: tenant.id, couponId, friend_id: friend.id });
    res.redirect(302, backTo(req, u));
  });

  // 押し間違いの取り消し（使用済みにしてから5分以内）2026-10-22
  app.post('/p/:token/coupon/undo', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ取り消せます');
    const couponId = String((req.body && req.body.coupon_id) || '');
    const r = coupons.undoUse(db, tenant.id, couponId, { friendId: friend.id });
    if (r.error) logger.warn('coupon undo failed', { tenant_id: tenant.id, couponId, err: r.error });
    else logger.info('coupon use undone', { tenant_id: tenant.id, couponId, friend_id: friend.id });
    res.redirect(302, backTo(req, u));
  });

  // =====================================================================
  // 来店カード：/p/:token/card?u=友だち別トークン（2026-10-22 BORDER様）
  //   ポイント（チップの丸）＋達成の特典＋その人が使えるクーポンを1つの画面に
  // =====================================================================
  app.get('/p/:token/card', limiter, (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    const token = req.params.token;
    const card = stampcard.getVisitCard(db, tenant.id);
    const st = card ? stampcard.cardState(db, card, friend && friend.id) : null;
    const poker = card && card.style === 'poker';
    const SUITS = ['♠', '♥', '♦', '♣'];
    // 最後の丸の中の文字（例: 入店料無料 → 入店料／無料 の2行）
    const goalLabel = (t) => { const x = String(t || '').slice(0, 10); const k = Math.ceil(x.length / 2); return x.length > 3 ? `${escapeHtml(x.slice(0, k))}<br>${escapeHtml(x.slice(k))}` : escapeHtml(x); };
    let cardHtml = '';
    if (card) {
      const req_ = card.required_stamps;
      // 達成直後は0に戻っているが、特典が残っている間はカードを満タンで見せる
      const shown = st.available > 0 && st.stamps === 0 ? req_ : st.stamps;
      const chips = Array.from({ length: req_ }, (_, i) => {
        if (i < shown) {
          const s = poker ? SUITS[i % 4] : '';
          return `<div class="chip on">${s ? `<span class="${s === '♥' || s === '♦' ? 'red' : ''}">${s}</span>` : `<span>${i + 1}</span>`}</div>`;
        }
        return i === req_ - 1 ? `<div class="chip goal"><span>${goalLabel(card.reward_text)}</span></div>` : `<div class="chip"><span>${i + 1}</span></div>`;
      }).join('');
      const msg = st.available > 0 ? `${escapeHtml(card.reward_text)}のクーポンが使えます` : `あと${req_ - shown}回で${escapeHtml(card.reward_text)}`;
      cardHtml = `
        <div class="vcard">
          <div class="chips" style="--n:${Math.min(5, req_)}">${chips}</div>
          <div class="rule"></div>
          <div class="count">${shown} / ${req_}</div>
          <div class="msg">${msg}</div>
        </div>
        ${st.lastAt ? `<p class="last">最後のご来店　${escapeHtml(fmtDateWd(st.lastAt))}</p>` : '<p class="last">ご来店のときに、受付のQRを読み取るとポイントが付きます</p>'}`;
    }
    // 達成の特典（クーポンと同じ見た目）
    let rewardHtml = ''; let rewardUsedHtml = '';
    if (card && friend) {
      const hidden = `<input type="hidden" name="card_id" value="${escapeHtml(card.id)}"><input type="hidden" name="u" value="${escapeHtml(u)}">`;
      const title = `来店カード達成 ${card.reward_text}`;
      if (st.available > 0) {
        const ask = escapeHtml(JSON.stringify(`「${title}」を使用済みにしますか？\n店員の方が押してください。`));
        rewardHtml += `
        <div class="coupon"><div class="badge">${escapeHtml(card.reward_text)}</div><h2>${escapeHtml(title)}</h2>
          <p>${card.required_stamps}ポイント達成・1回分${st.available > 1 ? `（あと${st.available}回分）` : ''}</p>
          <div class="status ok"><i></i>未使用（ご利用いただけます）</div>
          <form method="post" action="/p/${escapeHtml(token)}/card/use" onsubmit="return confirm(${ask})">${hidden}<button class="usebtn" type="submit">店員が押す：使用済みにする</button></form></div>`;
      }
      if (st.canUndo) {
        rewardUsedHtml += `
        <div class="coupon expired is-used"><div class="stamp">使用済</div><div class="badge">${escapeHtml(card.reward_text)}</div><h2>${escapeHtml(title)}</h2>
          <div class="status used"><b>使用済み</b><span>${escapeHtml(fmtDateTime(st.lastUse.used_at))} に使用</span></div>
          <form method="post" action="/p/${escapeHtml(token)}/card/undo" onsubmit="return confirm('使用済みを取り消して、未使用に戻しますか？')">${hidden}<button class="undobtn" type="submit">押し間違えたときは取り消す（5分以内）</button></form></div>`;
      }
    }
    const entries = couponEntries(tenant, friend);
    // 使えるものを上、使用済み・期限切れを下に
    entries.sort((a, b) => (a.used || a.expired) - (b.used || b.expired));
    const items = entries.map((e) => couponItemHtml(e, { token, u, friend, ctaUrl: '', back: 'card' })).join('');
    const logo = card && card.logo_url && /^https:\/\//.test(card.logo_url) ? `<img class="logo" src="${escapeHtml(card.logo_url)}" alt="">` : `<h1>${escapeHtml(tenant.name || '')}</h1>`;
    const who = friend ? `${escapeHtml(friend.display_name || 'お客様')}様の来店カード` : 'LINEのメニューから開くと、ご自身のポイントが表示されます';
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>来店カード | ${escapeHtml(tenant.name || '')}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:radial-gradient(ellipse at 50% 30%,#2a1e13 0%,#0d0b09 70%) fixed;background-color:#0d0b09;color:#f0e9da;padding:20px 16px 40px;min-height:100vh}
.logo{display:block;width:120px;margin:6px auto 10px}
h1{text-align:center;font-size:22px;letter-spacing:.2em;color:#e2c58a;padding:8px 0}
.eyebrow{display:flex;align-items:center;justify-content:center;gap:12px;color:#d7b56d;font-family:Didot,'Times New Roman',serif;font-style:italic;letter-spacing:.25em;font-size:18px;margin:4px 0 10px}
.eyebrow:before,.eyebrow:after{content:'';width:46px;height:1px;background:#be9650}
.who{text-align:center;font-size:16px;margin-bottom:18px}
.vcard{border:2px solid #c49c54;border-radius:18px;padding:22px 14px 18px;background:linear-gradient(#241f18,#12100d);box-shadow:0 10px 30px rgba(0,0,0,.6),inset 0 0 0 6px #12100d,inset 0 0 0 7px #5c4c2c}
.chips{display:grid;grid-template-columns:repeat(var(--n),1fr);gap:14px 8px;justify-items:center}
.chip{width:100%;max-width:58px;aspect-ratio:1;border-radius:50%;border:2px solid #605032;display:flex;align-items:center;justify-content:center;color:#5c4e36;font-family:Didot,serif;font-size:20px}
.chip.goal span{font-family:'Hiragino Sans',sans-serif;font-size:10px;font-weight:bold;color:#c49c54;text-align:center;line-height:1.25;padding:2px}
.chip.on{border:none;background:radial-gradient(circle,#18140f 0 52%,transparent 53%),repeating-conic-gradient(#f8e3a6 0 18deg,#a9792f 18deg 27deg,#e2bb6a 27deg 45deg);box-shadow:0 0 12px rgba(214,160,70,.55);color:#f0d8a0}
.chip.on span{font-size:20px;font-family:'Hiragino Sans',sans-serif}.chip.on span.red{color:#d8423c}
.rule{height:1px;background:#4d4028;margin:20px 16px 12px}
.count{text-align:center;font-family:Didot,'Times New Roman',serif;font-size:46px;background:linear-gradient(#fff0c2,#c99a4c 55%,#f4d993);-webkit-background-clip:text;background-clip:text;color:transparent}
.msg{text-align:center;font-weight:bold;font-size:16px;margin-top:2px}
.last{text-align:center;color:#beb4a2;font-size:13px;margin:14px 0 22px}
.sec{color:#e2c482;font-weight:bold;font-size:16px;margin:6px 4px 10px}
.coupon{background:#f6f0e2;color:#1e1812;border-radius:14px;padding:18px 16px 16px 22px;margin-bottom:14px;position:relative;overflow:hidden}
.coupon::before{content:'';position:absolute;top:0;left:0;width:7px;height:100%;background:#b02828}
.coupon.is-used{background:#cdc6ba}.coupon.is-used::before{background:#7a7064}.coupon.is-used h2,.coupon.is-used p{color:#6e655a}
.stamp{position:absolute;top:14px;right:12px;transform:rotate(10deg);border:3px solid #b02828;color:#b02828;font-weight:bold;font-size:18px;padding:1px 10px;border-radius:7px;opacity:.85}
.badge{display:inline-block;background:#b02828;color:#fff;font-size:12px;font-weight:bold;padding:3px 10px;border-radius:20px;margin-bottom:8px}
.coupon.is-used .badge{background:#7a7064}
.coupon h2{font-size:17px;line-height:1.4;margin-bottom:6px}
.coupon p{font-size:13px;color:#6e604c;line-height:1.6;margin-bottom:8px}
.exp{font-size:12px;color:#8a6f45;margin-bottom:8px}
.status{font-size:14px;font-weight:bold;padding:8px 10px;border-radius:9px;margin-bottom:10px}
.status.ok{background:#deefe1;color:#1e6e3c}.status.ok i{display:inline-block;width:9px;height:9px;border-radius:50%;background:#28a050;margin-right:6px}
.status.used{background:#968c7e;color:#fff;text-align:center}.status.used b{display:block;font-size:18px}.status.used span{font-weight:normal;font-size:13px}
.status.expired-s{background:#eadcd8;color:#8a2a2a}
.usebtn{width:100%;background:#b02828;color:#fff;border:none;padding:13px;border-radius:10px;font-weight:bold;font-size:15px;cursor:pointer}
.undobtn{width:100%;background:none;border:1px solid #7a7064;color:#4d453b;padding:9px;border-radius:10px;font-size:13px;cursor:pointer}
.expired:not(.is-used){opacity:.7}
.empty{text-align:center;color:#8f8676;font-size:13px;padding:10px 0 20px}
.foot{text-align:center;color:#8f8676;font-size:12px;line-height:1.8;margin-top:18px}
</style></head><body>
${logo}
<div class="eyebrow">VISIT CARD</div>
<p class="who">${who}</p>
${cardHtml}
<div class="sec">使えるクーポン</div>
${rewardHtml}${items}${rewardUsedHtml}${items || rewardHtml || rewardUsedHtml ? '' : '<div class="empty">今使えるクーポンはありません</div>'}
${card && card.min_interval_hours ? `<p class="foot">ポイントは受付のQRで付きます（${card.min_interval_hours}時間に1回まで）</p>` : ''}
</body></html>`);
  });

  // 来店ポイントのQR画像（お店に「合言葉変更」の返事で渡す。署名は今の合言葉に結び付くので、変えると古いURLは使えない）
  app.get('/p/:token/visit-qr.png', limiter, async (req, res) => {
    const tenant = db.prepare('SELECT id, line_oa_add_url FROM tenants WHERE public_token = ?').get(req.params.token);
    if (!tenant) return res.status(404).send('not found');
    const card = db.prepare('SELECT * FROM stamp_cards WHERE id=? AND tenant_id=? AND active=1').get(String(req.query.c || ''), tenant.id);
    if (!card || !card.trigger_keyword) return res.status(404).send('not found');
    const want = stampcard.qrSig(config.secret, card.id, card.trigger_keyword);
    const got = String(req.query.s || '');
    if (got.length !== want.length || !require('crypto').timingSafeEqual(Buffer.from(got), Buffer.from(want))) return res.status(404).send('not found');
    const url = stampcard.visitUrl(tenant, card.trigger_keyword);
    if (!url) return res.status(404).send('not found');
    const buf = await require('qrcode').toBuffer(url, { width: 1000, margin: 2 });
    res.setHeader('Content-Type', 'image/png'); res.setHeader('Cache-Control', 'no-store');
    res.send(buf);
  });

  app.post('/p/:token/card/use', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ使用済みにできます');
    const r = stampcard.useReward(db, tenant.id, String((req.body && req.body.card_id) || ''), friend.id);
    if (r.error) logger.warn('visit reward use failed', { tenant_id: tenant.id, err: r.error });
    else logger.info('visit reward used', { tenant_id: tenant.id, friend_id: friend.id });
    res.redirect(302, `/p/${encodeURIComponent(req.params.token)}/card?u=${encodeURIComponent(u)}`);
  });

  app.post('/p/:token/card/undo', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ取り消せます');
    const r = stampcard.undoReward(db, tenant.id, String((req.body && req.body.card_id) || ''), friend.id);
    if (r.error) logger.warn('visit reward undo failed', { tenant_id: tenant.id, err: r.error });
    else logger.info('visit reward use undone', { tenant_id: tenant.id, friend_id: friend.id });
    res.redirect(302, `/p/${encodeURIComponent(req.params.token)}/card?u=${encodeURIComponent(u)}`);
  });

  // =====================================================================
  // 回数券・コース：/p/:token/tickets?u=友だち別トークン（2026-12-12）
  //   お客様のLINEで開く画面。受付で見せてもらい、店員が「1回使う」を押す（5分以内なら取り消せる）。
  //   時計が動き続ける＝今開いている画面（スクリーンショットの使い回しを見分ける）。
  // =====================================================================
  async function notifyTicketUse(tenantId, friend, holdingId, state) {
    try {
      const h = tickets.getHolding(db, tenantId, holdingId);
      const plan = h && tickets.getPlan(db, tenantId, h.plan_id);
      if (!plan || !plan.notify_use) return;
      const t = db.prepare('SELECT * FROM tenants WHERE id=?').get(tenantId);
      const token = t && tenantmod.resolveSettings(t).line.channelAccessToken;
      if (!token) return;
      const text = templating.renderMessage(tickets.usedText(state), { tenantId, lineUserId: friend.line_user_id, displayName: friend.display_name, db });
      await require('./line').pushMessage(token, friend.line_user_id, text);
    } catch (e) { logger.error('ticket use notify error', { err: String((e && e.message) || e) }); }
  }

  app.get('/p/:token/tickets', limiter, (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    const token = req.params.token;
    const now = Date.now();
    const list = friend ? tickets.friendHoldings(db, tenant.id, friend.id, now) : [];
    const flash = String(req.query.m || '');
    const flashText = { used: '1回使用しました', undone: '取り消しました', stale: '画面が古くなっていたため、使用していません。もう一度押してください', err: '使用できませんでした' }[flash] || '';
    const hiddenBase = `<input type="hidden" name="u" value="${escapeHtml(u || '')}">`;
    const cards = list.map((s) => {
      const hidden = `${hiddenBase}<input type="hidden" name="holding_id" value="${escapeHtml(s.id)}"><input type="hidden" name="expect" value="${s.used}">`;
      const isCourse = s.kind === 'course';
      const max = isCourse ? s.per_month : s.total;
      const dots = max <= 30 ? Array.from({ length: max }, (_, i) => `<i class="${i < max - s.remaining ? 'u' : ''}"></i>`).join('') : '';
      const head = isCourse ? `今月の残り` : `残り`;
      const sub = isCourse ? `月${s.per_month}回まで・${escapeHtml(tickets.fmtDay(s.resets_at))}に${s.per_month}回へ戻ります` : `${s.total}回分のうち ${s.used}回使用`;
      const exp = s.expires_at ? `<p class="exp">有効期限　${escapeHtml(tickets.fmtDay(s.expires_at))}まで</p>` : '<p class="exp">有効期限なし</p>';
      const ask = escapeHtml(JSON.stringify(`「${s.name}」を1回使いますか？\n店員の方が押してください。`));
      const useBtn = s.usable
        ? `<form method="post" action="/p/${escapeHtml(token)}/tickets/use" onsubmit="if(!confirm(${ask}))return false;this.querySelector('button').disabled=true;return true">${hidden}<button class="use" type="submit">店員が押す：1回使う</button></form>`
        : `<div class="ng">${escapeHtml(s.reason || '使えません')}</div>`;
      const undo = s.can_undo
        ? `<form method="post" action="/p/${escapeHtml(token)}/tickets/undo" onsubmit="return confirm('直前の1回を取り消して、回数を戻しますか？')">${hidden}<button class="undo" type="submit">押し間違えたときは取り消す（5分以内・${escapeHtml(fmtDateTime(s.last_use.used_at))} に使用）</button></form>`
        : '';
      return `<div class="tk ${s.usable ? '' : 'off'}">
        <div class="kind">${isCourse ? 'コース' : '回数券'}</div>
        <h2>${escapeHtml(s.name)}</h2>
        <div class="big"><span>${head}</span><b>${s.remaining}</b><span>回</span></div>
        ${dots ? `<div class="dots">${dots}</div>` : ''}
        <p class="sub">${sub}</p>
        ${exp}
        ${useBtn}${undo}
      </div>`;
    }).join('');
    const who = friend ? `${escapeHtml(friend.display_name || 'お客様')}様` : '';
    const body = !friend
      ? '<div class="empty">公式LINEのメニュー、またはお店から届いたメッセージのリンクから開くと、お持ちの回数券が表示されます。</div>'
      : (cards || '<div class="empty">お持ちの回数券・コースはまだありません。<br>ご購入後、お店で発行するとここに表示されます。</div>');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(`<!DOCTYPE html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>回数券 | ${escapeHtml(tenant.name || '')}</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:'Hiragino Sans','Helvetica Neue',Arial,sans-serif;background:#f3f1ec;color:#22201c;padding:18px 14px 40px;min-height:100vh}
h1{text-align:center;font-size:18px;letter-spacing:.08em;padding:4px 0 2px}
.who{text-align:center;font-size:14px;color:#6b655b;margin-bottom:10px}
.live{position:sticky;top:0;z-index:5;display:flex;align-items:center;justify-content:center;gap:10px;background:#22201c;color:#fff;border-radius:12px;padding:9px 12px;margin-bottom:14px;overflow:hidden}
.live .pulse{width:10px;height:10px;border-radius:50%;background:#3ccf73;animation:p 1s infinite}
@keyframes p{50%{opacity:.25;transform:scale(.7)}}
.live .clock{font-variant-numeric:tabular-nums;font-size:20px;font-weight:bold;letter-spacing:.04em}
.live small{font-size:11px;color:#cfc9bd}
.live:after{content:'';position:absolute;top:0;bottom:0;width:60px;left:-60px;background:linear-gradient(90deg,transparent,rgba(255,255,255,.18),transparent);animation:s 2.4s linear infinite}
@keyframes s{to{left:110%}}
.flash{background:#e3f4e8;color:#1d6b3a;font-weight:bold;text-align:center;border-radius:10px;padding:10px;margin-bottom:12px}
.flash.w{background:#fbe9e7;color:#8a2a2a}
.tk{background:#fff;border-radius:16px;padding:16px 16px 14px;margin-bottom:14px;box-shadow:0 2px 10px rgba(0,0,0,.06);border-top:6px solid #1f7a5a}
.tk.off{border-top-color:#a9a397;opacity:.75}
.kind{display:inline-block;font-size:11px;font-weight:bold;color:#1f7a5a;border:1px solid #1f7a5a;border-radius:20px;padding:1px 9px;margin-bottom:6px}
.tk.off .kind{color:#7d776c;border-color:#a9a397}
.tk h2{font-size:17px;line-height:1.4}
.big{display:flex;align-items:baseline;justify-content:center;gap:6px;margin:10px 0 4px}
.big b{font-size:52px;line-height:1;color:#1f7a5a;font-variant-numeric:tabular-nums}
.tk.off .big b{color:#7d776c}
.big span{font-size:14px;color:#6b655b}
.dots{display:flex;flex-wrap:wrap;justify-content:center;gap:6px;margin:6px 0 8px}
.dots i{width:16px;height:16px;border-radius:50%;background:#1f7a5a}
.dots i.u{background:#e2ded6}
.sub{text-align:center;font-size:13px;color:#6b655b}
.exp{text-align:center;font-size:12px;color:#8a6f45;margin:4px 0 12px}
.use{width:100%;background:#1f7a5a;color:#fff;border:none;padding:14px;border-radius:12px;font-weight:bold;font-size:16px;cursor:pointer}
.use:disabled{opacity:.5}
.undo{width:100%;background:none;border:1px solid #a9a397;color:#4d473d;padding:9px;border-radius:10px;font-size:12px;cursor:pointer;margin-top:8px}
.ng{text-align:center;background:#efece6;color:#6b655b;border-radius:10px;padding:11px;font-weight:bold;font-size:14px}
.empty{text-align:center;color:#6b655b;font-size:14px;line-height:1.8;background:#fff;border-radius:14px;padding:26px 14px}
.foot{text-align:center;color:#8f887b;font-size:11px;line-height:1.8;margin-top:16px}
</style></head><body>
<h1>${escapeHtml(tenant.name || '')}</h1>
${who ? `<p class="who">${who}の回数券</p>` : ''}
<div class="live"><span class="pulse"></span><span class="clock" id="clk">--:--:--</span><small>時計が動いている<br>画面だけ有効</small></div>
${flashText ? `<div class="flash ${flash === 'used' || flash === 'undone' ? '' : 'w'}">${escapeHtml(flashText)}</div>` : ''}
${body}
<p class="foot">お支払いはお店でお願いします（この画面では代金のやりとりはありません）。<br>スクリーンショットでは使えません。</p>
<script>(function(){var e=document.getElementById('clk');function t(){var d=new Date();e.textContent=d.toLocaleTimeString('ja-JP',{hour:'2-digit',minute:'2-digit',second:'2-digit',timeZone:'Asia/Tokyo'});}t();setInterval(t,1000);})();</script>
</body></html>`);
  });

  app.post('/p/:token/tickets/use', limiter, express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ使えます');
    const hid = String((req.body && req.body.holding_id) || '');
    const r = tickets.useOnce(db, tenant.id, hid, { friendId: friend.id, expect: req.body && req.body.expect, by: 'screen' });
    let m = 'used';
    if (r.error) { m = r.stale ? 'stale' : 'err'; logger.warn('ticket use failed', { tenant_id: tenant.id, err: r.error }); }
    else { logger.info('ticket used', { tenant_id: tenant.id, friend_id: friend.id, holding_id: hid }); notifyTicketUse(tenant.id, friend, hid, r.state); }
    res.redirect(302, `/p/${encodeURIComponent(req.params.token)}/tickets?u=${encodeURIComponent(u)}&m=${m}`);
  });

  app.post('/p/:token/tickets/undo', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = couponPageContext(req);
    if (!ctx) return res.status(404).send('not found');
    const { tenant, friend, u } = ctx;
    if (!friend) return res.status(400).send('お客様のLINEから開いた画面でのみ取り消せます');
    const r = tickets.undoLast(db, tenant.id, String((req.body && req.body.holding_id) || ''), { friendId: friend.id });
    if (r.error) logger.warn('ticket undo failed', { tenant_id: tenant.id, err: r.error });
    else logger.info('ticket use undone', { tenant_id: tenant.id, friend_id: friend.id });
    res.redirect(302, `/p/${encodeURIComponent(req.params.token)}/tickets?u=${encodeURIComponent(u)}&m=${r.error ? 'err' : 'undone'}`);
  });

  // =====================================================================
  // 外部予約システム連携フック（認証: URL内のwebhook_token）
  //   予約確定時に呼ぶと ①LINEに予約確認を自動送信 ②前日リマインドを自動登録。
  //   POST /hooks/:token/booking        {line_user_id, date:"YYYY-MM-DD", time:"HH:MM"?, menu?, message?}
  //   POST /hooks/:token/booking/cancel {line_user_id}
  //   message省略時は既定文。{name}/{date}/{time}/{menu} が差し込み可能。
  // =====================================================================
  function bookingHookTenant(req, res) {
    const tenant = db.prepare('SELECT * FROM tenants WHERE webhook_token = ?').get(req.params.token);
    if (!tenant) { res.status(404).json({ ok: false, error: 'not found' }); return null; }
    return tenant;
  }

  // ---------------------------------------------------------------------
  // 友だち追加の経路を返す（2026-12-21・Moveactの予約システムが、あいさつの1文を経路に合わせるために使う）
  //   POST /hooks/:token/route {line_user_id}  ヘッダ x-keiro-forward-token 必須（転送と同じ合言葉）
  //   ①この方の友だち追加が10分以内に紐づいていればそのリンク
  //   ②まだなら、直前 followHintWindowSec 秒の人のクリックが1種類のリンクだけのとき、そのリンク（読むだけ・記録は変えない）
  //   ③分からなければ link_id: null。呼ぶ側は分からないときは今までのあいさつを返す。
  //   返すのはリンクのIDと名前だけ（IP・端末の情報は返さない）。
  // ---------------------------------------------------------------------
  app.post('/hooks/:token/route', limiter, express.json({ type: () => true, limit: '8kb' }), (req, res) => {
    if (!verifyForwardToken(config.forwardToken, req.headers['x-keiro-forward-token'])) return res.status(401).json({ ok: false });
    const tenant = bookingHookTenant(req, res);
    if (!tenant) return;
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    const uid = String((b && b.line_user_id) || '').trim();
    if (!uid || uid.length > 64) return res.status(400).json({ ok: false, error: 'line_user_id は必須です' });
    try {
      const now = Date.now();
      const linkName = (id) => (db.prepare('SELECT name FROM links WHERE id = ? AND tenant_id = ?').get(id, tenant.id) || {}).name || null;
      const f = db.prepare(
        `SELECT c.link_id, f.match_method FROM follows f JOIN clicks c ON c.id = f.click_id
         WHERE f.tenant_id = ? AND f.line_user_id = ? AND f.status = 'matched' AND f.created_at >= ?
         ORDER BY f.created_at DESC LIMIT 1`
      ).get(tenant.id, uid, now - 10 * 60 * 1000);
      if (f && f.link_id) return res.json({ ok: true, link_id: f.link_id, link_name: linkName(f.link_id), method: f.match_method || 'matched' });
      const win = Math.max(0, config.followHintWindowSec || 0);
      if (win > 0) {
        const { isHumanClick } = require('./botua');
        const cands = db.prepare(
          `SELECT link_id, ip, ua FROM clicks WHERE tenant_id = ? AND matched = 0 AND created_at >= ? AND created_at <= ?
           ORDER BY created_at DESC LIMIT 100`
        ).all(tenant.id, now - win * 1000, now).filter((c) => isHumanClick(c.ua, c.ip));
        const ids = new Set(cands.map((c) => c.link_id));
        if (ids.size === 1) { const id = cands[0].link_id; return res.json({ ok: true, link_id: id, link_name: linkName(id), method: 'hint' }); }
      }
      return res.json({ ok: true, link_id: null });
    } catch (e) {
      logger.error('route lookup failed', { err: String((e && e.message) || e) });
      return res.json({ ok: true, link_id: null });
    }
  });

  app.post('/hooks/:token/booking', limiter, express.json({ type: () => true, limit: '32kb' }), async (req, res) => {
    const tenant = bookingHookTenant(req, res);
    if (!tenant) return;
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};

    const lineUserId = String(b.line_user_id || '').trim();
    if (!lineUserId) return res.status(400).json({ ok: false, error: 'line_user_id は必須です' });

    // 日時: date+time または datetime("YYYY-MM-DDTHH:MM" / "YYYY-MM-DD HH:MM")
    let date = String(b.date || '').trim();
    let time = String(b.time || '').trim();
    if (!date && b.datetime) {
      const m = String(b.datetime).trim().match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/);
      if (m) { date = m[1]; time = m[2]; }
      else if (/^\d{4}-\d{2}-\d{2}$/.test(String(b.datetime).trim())) date = String(b.datetime).trim();
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ ok: false, error: 'date は YYYY-MM-DD 形式で指定してください（datetime="YYYY-MM-DDTHH:MM" でも可）' });
    if (time && !/^\d{2}:\d{2}$/.test(time)) return res.status(400).json({ ok: false, error: 'time は HH:MM 形式で指定してください' });

    // 友だちレコードを確保（LINE未友だちの場合は送信自体がLINE側で失敗する）
    friends.upsertFollow(db, { tenantId: tenant.id, lineUserId, displayName: b.name ? String(b.name).slice(0, 100) : undefined });
    const friend = db.prepare('SELECT * FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(tenant.id, lineUserId);

    // 確認メッセージ（既定文 or カスタム。{name}/{date}/{time}/{menu} を差し込み）
    const fb = reminders.formatBase(date, time);
    const menu = b.menu ? String(b.menu).slice(0, 100) : '';
    const nameStr = (friend && friend.display_name) || (b.name ? String(b.name).slice(0, 100) : '');
    let text = b.message ? String(b.message).slice(0, 2000)
      : `{name}さん、ご予約を承りました。\n\n日時：{date} {time}〜${menu ? `\nメニュー：${menu}` : ''}\n\n前日にもこのLINEでリマインドをお送りします。\nご変更・キャンセルの際は、このLINEにご連絡ください。`;
    if (!nameStr) text = text.replace(/\{name\}さん/g, 'お客さま'); // 名前不明時は「お客さまさん」にならないように
    text = text.replace(/\{name\}/g, nameStr || 'お客さま').replace(/\{date\}/g, fb.date).replace(/\{time\}/g, fb.time).replace(/\{menu\}/g, menu);

    // LINE送信
    let sent = false; let sendError = null;
    try {
      const settings = tenantmod.resolveSettings(tenant);
      if (!settings.line.channelAccessToken) sendError = 'LINEアクセストークンが未設定です';
      else {
        const r = await require('./line').pushMessage(settings.line.channelAccessToken, lineUserId, text);
        sent = !!(r && r.ok);
        if (sent) { try { inbox.saveMessage(db, { tenantId: tenant.id, lineUserId, direction: 'out', text }); } catch { /* 受信箱記録は補助 */ } }
        else sendError = (r && (r.response || r.reason)) || 'LINE送信に失敗しました（友だち追加済みかご確認ください）';
      }
    } catch (e) { sendError = String((e && e.message) || e); }

    // 前日リマインドの自動登録（リマインダ機能が使えるプランのみ）
    let reminder = 'skipped';
    if (billing.planLimits(tenant).reminders) {
      const camp = reminders.ensureQuickCampaign(db, tenant.id);
      const en = reminders.enroll(db, tenant.id, camp.id, lineUserId, date, time || null);
      reminder = en.ok ? 'enrolled' : (en.error || 'error');
    } else reminder = 'plan_not_supported';

    logger.info('booking hook', { tenant_id: tenant.id, sent, reminder, date, time: time || null });
    res.json({ ok: true, sent, send_error: sendError, reminder });
  });

  app.post('/hooks/:token/booking/cancel', limiter, express.json({ type: () => true, limit: '16kb' }), async (req, res) => {
    const tenant = bookingHookTenant(req, res);
    if (!tenant) return;
    let b = req.body;
    if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
    b = b || {};
    const lineUserId = String((b && b.line_user_id) || '').trim();
    if (!lineUserId) return res.status(400).json({ ok: false, error: 'line_user_id は必須です' });
    // 自動リマインドキャンペーンの登録だけを停止（他のリマインダには触れない）
    const camp = db.prepare('SELECT id FROM reminder_campaigns WHERE tenant_id = ? AND name = ?').get(tenant.id, reminders.QUICK_CAMPAIGN_NAME);
    let stopped = 0;
    if (camp) {
      stopped = db.prepare("UPDATE reminder_enrollments SET status='stopped' WHERE tenant_id = ? AND campaign_id = ? AND line_user_id = ? AND status = 'active'")
        .run(tenant.id, camp.id, lineUserId).changes;
    }
    logger.info('booking hook cancel', { tenant_id: tenant.id, stopped });
    res.json({ ok: true, stopped });
  });

  // 回答フォーム公開ページ：/f/:formId（?u=署名付きトークンで友だち自動特定）
  // スタッフ用の予約一覧（代済／代未）。鍵は tenants.staff_token（お客様向けの public_token とは別）。
  // 予約一覧（スタッフ用）の共通の入口（2026-12-04）:
  //   - 検索に載せない・端末に保存させない・リンク元を外へ渡さない
  //   - 初めての端末は、使う方のお名前を登録してから開く（誰が操作したかを履歴に残す）
  //   - 止めた端末は開けない
  const sdev = require('./staffdevice');
  const watch = require('./watch');
  const staffGateLimiter = createRateLimiter({ windowSec: 60, max: 240 });
  const staffDeviceLimiter = createRateLimiter({ windowSec: 600, max: 12 });
  const sendHtml = (res, status, html) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.status(status).send(html); };
  app.use('/staff/:token', staffGateLimiter, (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const t = req.params.token ? db.prepare('SELECT * FROM tenants WHERE staff_token = ?').get(String(req.params.token)) : null;
    if (!t) return res.status(404).send('ページが見つかりません');
    req.staffTenant = t;
    const dev = sdev.fromReq(db, t.id, req);
    if (dev && dev.revoked_at) return sendHtml(res, 403, sdev.renderStoppedPage({ tenantName: t.name }));
    if (dev) { req.staffDevice = dev; sdev.touch(db, dev); return next(); }
    if (req.path === '/device') return next();
    const base = `/staff/${encodeURIComponent(req.params.token)}`;
    if (req.method !== 'GET') { // 登録の印が無いまま操作が届いた：何も変えずに一覧へ戻し、お名前の登録から
      const m = /^\/forms\/([^/]+)/.exec(req.path);
      return res.redirect(303, m ? `${base}/forms/${m[1]}` : `${base}/device`);
    }
    return sendHtml(res, 200, sdev.renderNamePage({ tenantName: t.name, action: `${base}/device`, back: req.originalUrl }));
  });
  const staffBack = (req, v) => { // 戻り先は、この店の予約一覧の中だけ
    const s2 = String(v || '');
    return s2.startsWith(`/staff/${encodeURIComponent(req.params.token)}/forms/`) && !/[\r\n\\]/.test(s2) && !s2.includes('//') ? s2.slice(0, 300) : '';
  };
  // 新しい端末の知らせ：お店の通知先LINE（無ければメール）と、運営へ
  function noticeNewDevice(t, dev) {
    try {
      const label = require('./reservations').deviceLabel(dev.ip, dev.ua);
      const url = `${config.baseUrl}/staff-device/stop?t=${encodeURIComponent(sdev.stopToken(dev))}`;
      const text = `【予約一覧】新しい端末が登録されました\n\nお名前：${dev.name}\n端末：${label}\n時刻：${watch.jst(dev.created_at)}\n\nお店の方でしたら、何もしなくて大丈夫です。\n心当たりがない場合は、下のリンクからこの端末を止められます。\n${url}`;
      const token = tenantmod.resolveSettings(t).line.channelAccessToken;
      const mailIt = () => mailer.sendMail({ to: t.email, subject: '[Keiro] 予約一覧に新しい端末が登録されました', text: `${t.name || ''} 様\n\n${text}` })
        .catch((e) => logger.error('device notice mail error', { err: String((e && e.message) || e) }));
      if (t.owner_line_user_id && token) {
        require('./line').pushMessage(token, t.owner_line_user_id, text)
          .then((r) => { if (!r || r.ok === false) mailIt(); })
          .catch(() => mailIt());
      } else mailIt();
      watch.raiseLater(db, { tenantId: t.id, kind: 'new_device', key: `dev:${dev.id}`, title: '予約一覧に新しい端末が登録されました',
        lines: [`お名前：${dev.name}`, `端末：${label}`, `時刻：${watch.jst(dev.created_at)}`, 'お店の通知先にも知らせています（心当たりがなければ、お店がリンクから止められます）。'] });
    } catch (e) { logger.error('device notice error', { err: String((e && e.message) || e) }); }
  }
  app.get('/staff/:token/device', (req, res) => {
    const base = `/staff/${encodeURIComponent(req.params.token)}`;
    sendHtml(res, 200, sdev.renderNamePage({ tenantName: req.staffTenant.name, action: `${base}/device`, back: staffBack(req, req.query.back),
      current: req.staffDevice ? req.staffDevice.name : '' }));
  });
  app.post('/staff/:token/device', staffDeviceLimiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const t = req.staffTenant;
    const base = `/staff/${encodeURIComponent(req.params.token)}`;
    const back = staffBack(req, req.body && req.body.back);
    const r = req.staffDevice ? sdev.rename(db, req.staffDevice, req.body && req.body.name) : sdev.register(db, t.id, req.body && req.body.name, req);
    if (r.error) {
      return sendHtml(res, 400, sdev.renderNamePage({ tenantName: t.name, action: `${base}/device`, back, error: r.error, current: req.staffDevice ? req.staffDevice.name : '' }));
    }
    if (!req.staffDevice) { sdev.setCookie(res, t.id, r.device.id); noticeNewDevice(t, r.device); }
    if (back) return res.redirect(303, back);
    sendHtml(res, 200, '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>登録しました</title></head><body style="font-family:sans-serif;padding:32px 16px;text-align:center">登録しました。<br>ご予約一覧のリンクを、もう一度開いてください。</body></html>');
  });
  // 端末を止める（新しい端末の知らせに入っているリンクから。知らせを受け取った方だけが開ける）
  const stopPage = (req, res, doStop) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('Referrer-Policy', 'no-referrer'); res.setHeader('X-Robots-Tag', 'noindex, nofollow');
    const dev = sdev.readStopToken(db, req.query.t);
    if (!dev) return res.status(404).send('リンクの期限が切れているか、正しくありません');
    const t = db.prepare('SELECT id, name FROM tenants WHERE id = ?').get(dev.tenant_id) || {};
    const label = require('./reservations').deviceLabel(dev.ip, dev.ua);
    if (doStop && sdev.revoke(db, dev)) {
      logger.info('staff device stopped', { tenant_id: dev.tenant_id, device_id: dev.id });
      watch.raiseLater(db, { tenantId: dev.tenant_id, kind: 'device_stopped', key: `devstop:${dev.id}`, title: 'お店が、予約一覧の端末を止めました',
        lines: [`お名前：${dev.name}`, `端末：${label}`, '見覚えのない端末だった可能性があります。お店に事情を確かめ、必要なら予約一覧のURLを作り直してください。'] });
    }
    const now = db.prepare('SELECT revoked_at FROM staff_devices WHERE id = ?').get(dev.id);
    sendHtml(res, 200, sdev.renderStopPage({ tenantName: t.name, device: dev, label, action: `/staff-device/stop?t=${encodeURIComponent(String(req.query.t))}`, done: Boolean(now && now.revoked_at) }));
  };
  app.get('/staff-device/stop', limiter, (req, res) => stopPage(req, res, false));
  app.post('/staff-device/stop', limiter, (req, res) => stopPage(req, res, true));

  const slots = require('./slots');
  function staffCtx(req) {
    const t = db.prepare('SELECT * FROM tenants WHERE staff_token = ?').get(String(req.params.token || ''));
    if (!t || !req.params.token) return null;
    const data = require('./reservations').listForForm(db, t.id, req.params.formId);
    if (data) { // 時間枠の予約（slots.js）
      data.slot = slots.slotField(data.form.fields);
      data.form.closed_dates = t.closed_dates;
    }
    return data ? { t, data } : null;
  }
  app.get('/staff/:token/forms/:formId', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const rsv = require('./reservations');
    const notice = req.query.done ? `${String(req.query.done).slice(0, 12)} を代済にしました。お客様にLINEでお知らせしました。`
      : req.query.undone ? `${String(req.query.undone).slice(0, 12)} を代未に戻しました。`
      : req.query.changed ? `${String(req.query.changed).slice(0, 12)} の内容を変更しました。${req.query.n === '1' ? 'お客様にLINEでお知らせしました。' : 'お客様へのLINEのお知らせはしていません。'}`
      : req.query.nochange ? `${String(req.query.nochange).slice(0, 12)} は変わった所がなかったため、そのままです。`
      : req.query.cancelled ? `${String(req.query.cancelled).slice(0, 12)} をキャンセルにしました。${req.query.n === '1' ? 'お客様にLINEでお知らせしました。' : 'お客様へのLINEのお知らせはしていません。'}`
      : req.query.uncancelled ? `${String(req.query.uncancelled).slice(0, 12)} のキャンセルを取り消して、ご予約に戻しました。`
      : req.query.came ? `${String(req.query.came).slice(0, 12)} を来店済みにしました。`
      : req.query.notcame ? `${String(req.query.notcame).slice(0, 12)} を来店未に戻しました。`
      : req.query.confirmed ? `${String(req.query.confirmed).slice(0, 12)} を確定しました。${req.query.n === '1' ? 'お客様にLINEでお知らせしました。' : 'お客様へのLINEのお知らせは送れていません。お店から直接お伝えください。'}`
      : req.query.slotfull ? `${String(req.query.slotfull).slice(0, 12)} の時間は、ほかのご予約で埋まっているため、戻せませんでした。`
      : req.query.slot ? (req.query.slot === 'close' ? 'お客様の画面で、満席にしました。' : '受付を再開しました。') : '';
    if (ctx.data.slot) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
      return res.send(slots.renderStaffPage({ tenantName: ctx.t.name, form: ctx.data.form, field: ctx.data.slot, rows: ctx.data.rows,
        days: slots.markAllBlocked(db, ctx.data.form.id, slots.openDays(db, ctx.data.form, ctx.data.slot)), base, notice, day: String(req.query.d || ''),
        today: require('./businessdays').ymdOf(Date.now()), showAll: req.query.all === '1', ops: rsv.listOps(db, ctx.t.id, req.params.formId), me: req.staffDevice || null,
        deviceUrl: `/staff/${encodeURIComponent(req.params.token)}/device?back=${encodeURIComponent(base)}`, esc: rsv.esc, fmtTime: rsv.fmtTime }));
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(rsv.renderStaffPage({ tenantName: ctx.t.name, form: ctx.data.form, rows: ctx.data.rows, ops: rsv.listOps(db, ctx.t.id, req.params.formId),
      me: req.staffDevice || null, devices: sdev.list(db, ctx.t.id),
      deviceUrl: `/staff/${encodeURIComponent(req.params.token)}/device?back=${encodeURIComponent(`/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`)}`,
      actionBase: `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`, notice }));
  });
  // 時間枠の予約：枠を止める・開ける
  app.post('/staff/:token/forms/:formId/slots', limiter, express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx || !ctx.data.slot) return res.status(404).send('ページが見つかりません');
    const b = req.body || {}; const close = b.close === '1';
    if (slots.setBlock(db, ctx.data.form, { ymd: b.ymd, time: b.time, close })) {
      require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: `${b.ymd} ${b.time}`, action: close ? 'slot_close' : 'slot_open', req });
    }
    res.redirect(303, `${`/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`}?d=${encodeURIComponent(String(b.ymd || ''))}&slot=${close ? 'close' : 'open'}`);
  });
  // 時間枠の予約：確定にして、お客様へLINEで知らせる（二度押しでは二度送らない）
  app.post('/staff/:token/forms/:formId/answers/:answerId/confirm', limiter, async (req, res) => {
    const ctx = staffCtx(req);
    const row = ctx && ctx.data.slot && ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row || !row.slotYmd) return res.status(404).send('ご予約が見つかりません');
    const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
    const now = Date.now();
    const hit = db.prepare('UPDATE form_answers SET confirmed_at = ? WHERE id = ? AND tenant_id = ? AND confirmed_at IS NULL AND cancelled_at IS NULL').run(now, row.id, ctx.t.id).changes;
    if (!hit) return res.redirect(303, base);
    require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'confirm', at: now, req });
    require('./reminders').syncForAnswer(db, ctx.t.id, row.id);
    let sent = 0;
    try {
      const token = tenantmod.resolveSettings(ctx.t).line.channelAccessToken;
      if (token && row.lineUserId) {
        const r = await require('./line').pushMessage(token, row.lineUserId, slots.confirmedText(ctx.data.slot, row));
        if (r && r.ok !== false) sent = 1;
        else logger.warn('slot confirm push failed', { tenant_id: ctx.t.id, http_status: r && r.http_status });
      }
    } catch (e) { logger.warn('slot confirm error', { err: String((e && e.message) || e) }); }
    res.redirect(303, `${base}?confirmed=${encodeURIComponent(row.no)}&n=${sent}`);
  });
  // 「代済にする」の確かめ画面（押したらすぐ確定しない。お名前・内容・合計を出してから）
  app.get('/staff/:token/forms/:formId/answers/:answerId/paid', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
    if (row.paidAt || row.cancelledAt) return res.redirect(303, base);
    const sameRows = ctx.data.rows.filter((r) => r.id !== row.id && !r.cancelledAt && !r.paidAt
      && r.date === row.date && r.time === row.time && (r.itemText || r.item || '') === (row.itemText || row.item || ''));
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(require('./reservations').renderPaidPage({ tenantName: ctx.t.name, row, actionBase: base, sameRows,
      ownerEntered: Boolean(row.lineUserId && row.lineUserId === ctx.t.owner_line_user_id) }));
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/paid', limiter, async (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const rsv = require('./reservations');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    const now = Date.now();
    const changed = rsv.markPaid(db, ctx.t.id, row.id, now);
    if (changed) rsv.logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'paid', at: now, req });
    if (changed && row.lineUserId) {
      try {
        const token = tenantmod.resolveSettings(ctx.t).line.channelAccessToken;
        if (token) {
          const r = await require('./line').pushMessage(token, row.lineUserId, rsv.buildPaidText(row));
          if (r && r.ok === false) {
            logger.warn('paid notice push failed', { tenant_id: ctx.t.id, http_status: r.http_status });
            watch.raiseLater(db, { tenantId: ctx.t.id, kind: 'push_failed', key: `pushfail:paid:${row.id}`, title: 'お客様への「お支払いを確認しました」が送れませんでした', lines: [`受付番号：${row.no}`, `LINEの応答：${r.http_status}`, '代済の印は付いています。お客様には届いていません。'] });
          }
        }
      } catch (e) { logger.warn('paid notice error', { err: String((e && e.message) || e) }); }
    }
    res.redirect(303, `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}?done=${encodeURIComponent(row.no)}`);
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/unpaid', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    if (require('./reservations').unmarkPaid(db, ctx.t.id, row.id) && row.paidAt) {
      require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'unpaid', req });
      watch.raiseLater(db, { tenantId: ctx.t.id, kind: 'undo', key: `undo:unpaid:${row.id}:${row.paidAt}`, title: '代済が取り消されました（押し間違いの可能性）',
        lines: [`受付番号：${row.no}`, `代済にした時刻：${watch.jst(row.paidAt)}`, `取り消した方：${req.staffDevice ? req.staffDevice.name : '—'}`,
          row.lineUserId ? 'お客様には、すでに「お支払いを確認しました」のLINEが届いています。お店がお客様へ一言伝えたか確かめてください。' : 'お客様へのLINEは送られていません（LINEと結び付いていないご予約）。'] });
    }
    res.redirect(303, `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}?undone=${encodeURIComponent(row.no)}`);
  });

  // お渡し当日の「来店済み」（picked_up_at）。お客様へのLINEは送らない。
  app.post('/staff/:token/forms/:formId/answers/:answerId/came', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    { const now = Date.now(); if (require('./reservations').markPickedUp(db, ctx.t.id, row.id, now)) require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'came', at: now, req }); }
    res.redirect(303, `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}?came=${encodeURIComponent(row.no)}`);
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/notcame', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    if (require('./reservations').unmarkPickedUp(db, ctx.t.id, row.id) && row.pickedUpAt) require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'notcame', req });
    res.redirect(303, `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}?notcame=${encodeURIComponent(row.no)}`);
  });

  // キャンセル（予約は消さず cancelled_at を入れるだけ）。確かめ画面 → POST。
  app.get('/staff/:token/forms/:formId/answers/:answerId/cancel', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
    if (row.cancelledAt) return res.redirect(303, base);
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(require('./reservations').renderCancelPage({ tenantName: ctx.t.name, row, actionBase: base }));
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/cancel', limiter, express.urlencoded({ extended: false, limit: '8kb' }), async (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const rsv = require('./reservations');
    const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    const now = Date.now();
    const changed = rsv.markCancelled(db, ctx.t.id, row.id, now);
    if (changed) rsv.logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'cancel', at: now, req });
    if (changed && ctx.data.slot) require('./reminders').syncForAnswer(db, ctx.t.id, row.id);
    let notified = 0;
    if (changed && req.body && req.body.notify && row.lineUserId) {
      try {
        const token = tenantmod.resolveSettings(ctx.t).line.channelAccessToken;
        if (token) {
          const r = await require('./line').pushMessage(token, row.lineUserId, rsv.buildCancelledText(row));
          if (r && r.ok === false) {
            logger.warn('cancel notice push failed', { tenant_id: ctx.t.id, http_status: r.http_status });
            watch.raiseLater(db, { tenantId: ctx.t.id, kind: 'push_failed', key: `pushfail:cancel:${row.id}`, title: 'お客様への「キャンセルを承りました」が送れませんでした', lines: [`受付番号：${row.no}`, `LINEの応答：${r.http_status}`] });
          }
          else notified = 1;
        }
      } catch (e) { logger.warn('cancel notice error', { err: String((e && e.message) || e) }); }
    }
    res.redirect(303, `${base}?cancelled=${encodeURIComponent(row.no)}&n=${notified}`);
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/uncancel', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    if (ctx.data.slot && row.slotYmd && row.cancelledAt) { // 空いた枠に、ほかの方が入っていたら戻せない
      const n = db.prepare('SELECT COUNT(*) n FROM form_answers WHERE form_id = ? AND slot_ymd = ? AND slot_time = ? AND cancelled_at IS NULL').get(ctx.data.form.id, row.slotYmd, row.slotTime).n;
      if (n >= ctx.data.slot.capacity) return res.redirect(303, `${`/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`}?slotfull=${encodeURIComponent(row.no)}`);
    }
    if (require('./reservations').unmarkCancelled(db, ctx.t.id, row.id) && row.cancelledAt) {
      require('./reservations').logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: row.id, action: 'uncancel', req });
      if (ctx.data.slot) require('./reminders').syncForAnswer(db, ctx.t.id, row.id);
      watch.raiseLater(db, { tenantId: ctx.t.id, kind: 'undo', key: `undo:uncancel:${row.id}:${row.cancelledAt}`, title: 'キャンセルが取り消されました（押し間違いの可能性）',
        lines: [`受付番号：${row.no}`, `キャンセルにした時刻：${watch.jst(row.cancelledAt)}`, `取り消した方：${req.staffDevice ? req.staffDevice.name : '—'}`, 'キャンセルのLINEがお客様に届いていた場合は、お店から一言が要ります。'] });
    }
    res.redirect(303, `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}?uncancelled=${encodeURIComponent(row.no)}`);
  });

  // 予約内容の変更（来店日時・商品など）。変更前の内容は form_answer_changes に残す。
  app.get('/staff/:token/forms/:formId/answers/:answerId/edit', limiter, (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const row = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row) return res.status(404).send('ご予約が見つかりません');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    if (ctx.data.slot) ctx.data.form.slot_days = slots.openDays(db, ctx.data.form, ctx.data.slot, { exceptId: row.id });
    res.send(require('./reservations').renderEditPage({ tenantName: ctx.t.name, form: ctx.data.form, row,
      actionBase: `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}` }));
  });
  app.post('/staff/:token/forms/:formId/answers/:answerId/edit', limiter, express.urlencoded({ extended: false, limit: '64kb' }), async (req, res) => {
    const ctx = staffCtx(req);
    if (!ctx) return res.status(404).send('ページが見つかりません');
    const rsv = require('./reservations');
    const base = `/staff/${encodeURIComponent(req.params.token)}/forms/${encodeURIComponent(req.params.formId)}`;
    const row0 = ctx.data.rows.find((r) => r.id === req.params.answerId);
    if (!row0) return res.status(404).send('ご予約が見つかりません');
    let result;
    try {
      result = rsv.applyEdit(db, ctx.t.id, req.params.formId, req.params.answerId, req.body || {});
    } catch (e) {
      if (ctx.data.slot) ctx.data.form.slot_days = slots.openDays(db, ctx.data.form, ctx.data.slot, { exceptId: row0.id });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(e.statusCode || 500).send(rsv.renderEditPage({ tenantName: ctx.t.name, form: ctx.data.form, row: row0, actionBase: base, error: String(e.message || e) }));
    }
    if (!result.ok) return res.status(404).send(result.error);
    if (!result.changed.length) return res.redirect(303, `${base}?nochange=${encodeURIComponent(row0.no)}`);
    { // 履歴の時刻は、変更の記録（form_answer_changes）と同じにする
      const c = db.prepare('SELECT MAX(changed_at) t FROM form_answer_changes WHERE answer_id = ?').get(req.params.answerId);
      rsv.logOp(db, { tenantId: ctx.t.id, formId: req.params.formId, answerId: req.params.answerId, action: 'edit', at: (c && c.t) || Date.now(), req });
      if (ctx.data.slot) require('./reminders').syncForAnswer(db, ctx.t.id, req.params.answerId);
    }
    let notified = 0;
    if (req.body && req.body.notify && result.row.lineUserId) {
      try {
        const token = tenantmod.resolveSettings(ctx.t).line.channelAccessToken;
        if (token) {
          const r = await require('./line').pushMessage(token, result.row.lineUserId, rsv.buildChangedText(result.row));
          if (r && r.ok === false) {
            logger.warn('change notice push failed', { tenant_id: ctx.t.id, http_status: r.http_status });
            watch.raiseLater(db, { tenantId: ctx.t.id, kind: 'push_failed', key: `pushfail:change:${req.params.answerId}:${Date.now()}`, title: 'お客様への「内容を変更しました」が送れませんでした', lines: [`受付番号：${row0.no}`, `LINEの応答：${r.http_status}`] });
          }
          else notified = 1;
        }
      } catch (e) { logger.warn('change notice error', { err: String((e && e.message) || e) }); }
    }
    res.redirect(303, `${base}?changed=${encodeURIComponent(row0.no)}&n=${notified}`);
  });

  app.get('/f/:formId', limiter, (req, res) => {
    const f = db.prepare('SELECT * FROM forms WHERE id = ? AND active = 1').get(req.params.formId);
    if (!f) return res.status(404).send('フォームが見つかりません');
    const tenant = db.prepare('SELECT name FROM tenants WHERE id = ?').get(f.tenant_id);
    if (require('./reservations').isNotOpenYet(f)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(require('./reservations').renderClosedPage(f, tenant && tenant.name, { notOpen: true }));
    }
    if (require('./reservations').isClosed(f)) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.send(require('./reservations').renderClosedPage(f, tenant && tenant.name));
    }
    const off = db.prepare('SELECT closed_dates FROM tenants WHERE id = ?').get(f.tenant_id);
    const form = { ...f, fields: JSON.parse(f.fields_json || '[]'), closed_dates: off && off.closed_dates };
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store'); // 選べる日は日ごとに変わる
    const sf = slots.slotField(form.fields);
    if (sf) {
      form.slot_days = slots.openDays(db, form, sf);
      const p = req.query.u ? require('./sign').verifyToken(config.secret, String(req.query.u), 365 * 24 * 3600) : null;
      form.slot_guest = !(p && p.t === f.tenant_id && p.u);
    }
    res.send(forms.renderPublicPage(form, tenant && tenant.name));
  });
  app.post('/f/:formId', limiter, formSubmitLimiter, express.urlencoded({ extended: false, limit: '64kb' }), (req, res) => {
    const f = db.prepare('SELECT * FROM forms WHERE id = ? AND active = 1').get(req.params.formId);
    if (!f) return res.status(404).send('フォームが見つかりません');
    if (require('./reservations').isNotOpenYet(f)) {
      const tn = db.prepare('SELECT name FROM tenants WHERE id = ?').get(f.tenant_id);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(403).send(require('./reservations').renderClosedPage(f, tn && tn.name, { notOpen: true }));
    }
    if (require('./reservations').isClosed(f)) {
      const tn = db.prepare('SELECT name FROM tenants WHERE id = ?').get(f.tenant_id);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(410).send(require('./reservations').renderClosedPage(f, tn && tn.name));
    }
    const off = db.prepare('SELECT name, closed_dates FROM tenants WHERE id = ?').get(f.tenant_id);
    const form = { ...f, fields: JSON.parse(f.fields_json || '[]'), closed_dates: off && off.closed_dates };
    let result;
    try {
      result = forms.submitAnswer(db, form, req.body || {}, req.query.u || null);
    } catch (e) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      return res.status(e.statusCode || 400).send(forms.renderErrorPage(String((e && e.message) || '入力内容を確認してください'), off && off.name));
    }
    // 送信後は「送信しました」の画面へ移す（POSTの結果をそのまま出すと、画面が開き直されたときに同じ送信がもう一度届く）
    const doneUrl = (pushed) => `/f/${encodeURIComponent(f.id)}/done?n=${encodeURIComponent(result.receipt_no || '')}${pushed ? '&p=1' : ''}`;
    // 同じ送信がもう一度届いたとき：回答は増やさず、お客様・お店へのお知らせも送らない
    if (result && result.duplicate) {
      logger.info('form duplicate submit ignored', { form_id: f.id, receipt_no: result.receipt_no });
      require('./watch').raiseLater(db, { tenantId: f.tenant_id, kind: 'dup_blocked', key: `dupblock:${result.answer_id}:${new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10)}`,
        title: '同じ送信がもう一度届いたので、止めました', lines: [`フォーム：${f.title || f.name}`, `受付番号：${result.receipt_no}`, '予約は増えていません。お客様・お店へのお知らせも送っていません（歯止めが働いた記録です）。'] });
      return res.redirect(303, doneUrl(Boolean(result.line_user_id)));
    }
    // 広告の成果としてMetaへ（フォームに設定がある場合だけ・失敗しても回答の受け付けは止めない）2026-10-06
    if (form.meta_event) {
      try {
        const tFull = db.prepare('SELECT * FROM tenants WHERE id = ?').get(form.tenant_id);
        require('./postback').dispatchFormConversion(db, {
          tenant: tFull, form, result,
          ip: (req.ip || '').replace(/^::ffff:/, '') || null, ua: String(req.headers['user-agent'] || '').slice(0, 400) || null,
        }).catch((e) => logger.error('form conversion error', { err: String((e && e.message) || e) }));
      } catch (e) { logger.error('form conversion error', { err: String((e && e.message) || e) }); }
    }
    // 回答者をLINEで特定できた場合は、受付内容と受付番号をLINEへ自動送信（予約の確認・当日提示用）
    let pushed = false;
    if (result && result.line_user_id) {
      const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(form.tenant_id);
      const token = t && tenantmod.resolveSettings(t).line.channelAccessToken;
      if (token && !tenantmod.resolveSettings(t).line.silentMode) {
        const text = forms.buildConfirmText(form, result);
        pushed = true;
        require('./line').pushMessage(token, result.line_user_id, text)
          .then((r) => {
            if (r.ok) return;
            logger.warn('form confirm push failed', { form_id: form.id, http_status: r.http_status });
            require('./watch').raiseLater(db, { tenantId: form.tenant_id, kind: 'push_failed', key: `pushfail:confirm:${result.answer_id}`, title: 'お客様への受付のLINEが送れませんでした',
              lines: [`フォーム：${form.title || form.name}`, `受付番号：${result.receipt_no}`, `LINEの応答：${r.http_status}`, '予約は入っています。お客様には受付の文が届いていません。'] });
          })
          .catch((e) => logger.error('form confirm push error', { err: String((e && e.message) || e) }));
      }
    }
    // お店への新着通知（予約フォーム等）。通知先LINE（オーナー）が設定済みならLINE、失敗・未設定ならメール。
    try {
      const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(form.tenant_id);
      if (t) {
        const summary = Object.keys(result.answers || {}).filter((k) => String(result.answers[k] || '').trim())
          .map((k) => `・${k}: ${String(result.answers[k]).slice(0, 80)}`).join('\n');
        const title = form.title || form.name || 'フォーム';
        const noticeText = `📝 新しい回答「${title}」\n受付番号: ${result.receipt_no || ''}\n\n${summary}\n\nKeiroの「回答フォーム」から一覧を確認できます👇\n${config.baseUrl}/app`;
        const mailIt = () => mailer.sendMail({
          to: t.email,
          subject: `[Keiro] 新しい回答: ${title}（受付番号 ${result.receipt_no || ''}）`,
          text: `${t.name || ''} 様\n\n「${title}」に新しい回答が届きました。\n受付番号: ${result.receipt_no || ''}\n\n${summary}\n\nKeiroの「回答フォーム」から一覧を確認できます。\n${config.baseUrl}/app`,
        }).catch((e2) => logger.error('form notice mail error', { err: String((e2 && e2.message) || e2) }));
        const ownerToken = tenantmod.resolveSettings(t).line.channelAccessToken;
        // メールは常に送る。ただし「通知はLINEだけ」の店（notice_mail_off）で通知先LINEがあるときは送らない
        if (!(t.notice_mail_off && t.owner_line_user_id && ownerToken)) mailIt();
        if (t.owner_line_user_id && ownerToken) {
          require('./line').pushMessage(ownerToken, t.owner_line_user_id, noticeText).catch((e2) => logger.error('form notice line error', { err: String((e2 && e2.message) || e2) }));
        }
      }
    } catch (e) { logger.error('form notice error', { err: String((e && e.message) || e) }); }
    res.redirect(303, doneUrl(pushed));
  });
  // 送信後の画面。開き直されても回答は増えない（表示するだけ）
  app.get('/f/:formId/done', limiter, (req, res) => {
    const f = db.prepare('SELECT * FROM forms WHERE id = ?').get(req.params.formId);
    if (!f) return res.status(404).send('フォームが見つかりません');
    const no = /^[0-9A-F]{6}$/.test(String(req.query.n || '')) ? String(req.query.n) : ''; // 受付番号の形だけ通す
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.send(forms.renderDonePage(f, { pushed: req.query.p === '1' && Boolean(no), receiptNo: no }));
  });

  // 配信内リンクのタップ計測：/r/:urlId（?u=署名付きトークンで友だち別クリックを記録）
  // 短縮URL（配信文用）
  app.get('/s/:code', limiter, (req, res) => {
    const dest = require('./shorturl').recordClick(db, req.params.code);
    if (!dest) return res.status(404).send('リンクが見つかりません');
    res.redirect(302, dest);
  });

  app.get('/r/:urlId', limiter, (req, res) => {
    const dest = trackurl.recordClick(db, req.params.urlId, req.query.u || null);
    if (!dest) return res.status(404).send('リンクが見つかりません');
    res.redirect(302, dest);
  });

  // 画像配信（配信・カルーセル用にアップロードした画像。LINEがhttpsで取得する）
  app.get('/img/:id', (req, res) => {
    const img = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(req.params.id);
    if (!img) return res.status(404).end();
    res.setHeader('Content-Type', img.mime);
    res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(img.data);
  });

  // =====================================================================
  // 計測フロー（テナント別）
  // =====================================================================

  // 1) クリック計測 + リダイレクト
  app.get('/c/:linkId', limiter, (req, res) => {
    const link = db.prepare('SELECT * FROM links WHERE id = ?').get(req.params.linkId);
    if (!link) return res.status(404).send('リンクが見つかりません');
    const tenant = link.tenant_id ? db.prepare('SELECT * FROM tenants WHERE id = ?').get(link.tenant_id) : null;

    // 計測停止中（未契約/停止）の院でも、友だち追加の導線は壊さずリダイレクトだけ行う
    if (tenant && billing.isMeasurementActive(db, tenant)) {
      const q = req.query || {};
      const clickId = newId('clk');
      db.prepare(
        `INSERT INTO clicks (id, tenant_id, link_id, fp, ip, ua, fbclid, gclid, ttclid,
            utm_source, utm_medium, utm_campaign, utm_content, params_json, matched, created_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
      ).run(
        clickId, link.tenant_id, link.id, getIp(req), req.headers['user-agent'] || null,
        q.fbclid || null, q.gclid || null, q.ttclid || null,
        q.utm_source || null, q.utm_medium || null, q.utm_campaign || null, q.utm_content || null,
        JSON.stringify(q), Date.now()
      );
      res.cookie('keiro_cid', clickId, { maxAge: config.matchWindowSec * 1000, httpOnly: false, sameSite: 'lax' });
    }
    return res.redirect(302, link.oa_add_url);
  });

  // =====================================================================
  // UnivaPay Webhook（サブスク状態の同期）
  // 署名検証(HMAC-SHA256)には生ボディが必須のため、express.json()より前・raw()で受ける。
  // ※ 固定パス '/webhook/univapay' は、下の '/webhook/:token'（ワイルドカード）より
  //   必ず前に登録すること。Expressはルートを登録順にマッチするため、逆順だと
  //   'univapay' が :token として解釈され、この専用ハンドラに一切到達できなくなる
  //   （tenants.webhook_token='univapay' は存在しないため常に404）。
  // 以下の冪等性・常時ログ・未特定時アラートは、Threads Studio（同社の稼働中プロダクト）の
  // 本番運用実績に基づく設計を移植したもの（UnivaPayの実イベント構造・再送挙動は
  // 環境により差があるため、事前に決め打ちせず生ログと防御的な運用で吸収する）。
  // =====================================================================
  const univapayWebhookSeen = []; // 冪等性: 同一ボディの再送（UnivaPayのリトライ）を一定時間は無視
  const UNIVAPAY_WEBHOOK_DEDUP_MS = 10 * 60 * 1000;
  const UNIVAPAY_WEBHOOK_DEDUP_MAX = 500;
  // ⚠️ UnivaPayのストアは全事業で共用（Threads Studio・交通事故・Instagram広告・Keiro が同じストア）。
  // Webhookの送り先はストア単位でしか設定できないため、**Keiro と無関係な決済の通知もここへ届く**
  // （2026-09時点で継続課金125件のうちKeiroのテナントは数件）。
  // よって「知らないメールアドレスの決済」は異常ではなく通常なので、運営へのメール通知はしない。
  // 月末に定期課金がまとまって動くと、通知していた場合は1日で100通を超える。
  // 本当に異常なもの（ペイロードからメールが取れない＝UnivaPayの仕様変更の疑い）だけを、
  // 1日1通に絞って知らせる。
  const univapayAlertSentAt = new Map(); // alertKey -> ts
  const UNIVAPAY_ALERT_THROTTLE_MS = 24 * 3600 * 1000;
  function univapayAlertAllowed(key) {
    const now = Date.now();
    const last = univapayAlertSentAt.get(key) || 0;
    if (now - last < UNIVAPAY_ALERT_THROTTLE_MS) return false;
    univapayAlertSentAt.set(key, now);
    return true;
  }
  // LINE Webhookイベントの重複排除（LINEの再送で友だち追加/質問が二重処理されるのを防ぐ）。
  // webhookEventId はイベント単位で一意。一定時間分を保持して既処理IDはスキップする。
  const lineEventSeen = new Map(); // webhookEventId -> ts
  const LINE_EVENT_DEDUP_MS = 30 * 60 * 1000;
  const LINE_EVENT_DEDUP_MAX = 5000;
  function lineEventIsDup(id) {
    if (!id) return false;
    const now = Date.now();
    for (const [k, ts] of lineEventSeen) { if (now - ts > LINE_EVENT_DEDUP_MS) lineEventSeen.delete(k); else break; }
    if (lineEventSeen.has(id)) return true;
    lineEventSeen.set(id, now);
    if (lineEventSeen.size > LINE_EVENT_DEDUP_MAX) lineEventSeen.delete(lineEventSeen.keys().next().value);
    return false;
  }

  // Threads Studio方式: サブスクは固定の決済リンク（プランごとに手動作成）から作られるため、
  // Webhookペイロードにこちら発行のsubscription_idは事前に存在しない。
  // そこで「メールアドレス」でテナントを、「金額」でプラン(light/pro)を特定する。
  function findEmailInPayload(o, depth) {
    depth = depth || 0;
    if (o == null || depth > 6) return null;
    if (typeof o === 'string') {
      const m = o.match(/[\w.+-]+@[\w-]+\.[\w.-]+/);
      return m ? m[0] : null;
    }
    if (typeof o !== 'object') return null;
    for (const k of Object.keys(o)) {
      if (/email/i.test(k) && typeof o[k] === 'string' && o[k].includes('@')) return o[k];
    }
    for (const k of Object.keys(o)) {
      const r = findEmailInPayload(o[k], depth + 1);
      if (r) return r;
    }
    return null;
  }

  function toNum(v) {
    if (v === null || v === undefined || v === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }

  function planKeyForAmount(amount) {
    if (amount == null) return null;
    if (amount === config.planAmounts.pro) return 'pro';
    if (amount === config.planAmounts.light) return 'light';
    return null;
  }

  // 決済リンクIDの集合は起動後に1度だけ解決して持っておく（Webhookは同期ハンドラのため）。
  let keiroLinkIds = new Set();
  univapay.resolveLinkIds().then((s) => {
    keiroLinkIds = s;
    logger.info('決済リンクIDを解決しました', { count: s.size });
  }).catch(() => {});

  // しっとる通知ハブ（@163zhsmk）から、お店が書いた内容を受け取る。
  // ハブは配達係に徹し、判断と返す文面はここで決める。
  app.post('/api/hub/inbound', express.json({ limit: '64kb' }), async (req, res) => {
    const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!config.notifyHub.key || !verifyForwardToken(config.notifyHub.key, key)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    const code = String(b.code || '').trim();
    const text = String(b.text || '').trim();
    if (!code || !text) return res.status(400).json({ error: 'code と text は必須です' });
    const tenant = db.prepare('SELECT * FROM tenants WHERE notify_code = ?').get(code);
    if (!tenant) return res.status(404).json({ error: 'この宛先コードのご契約が見つかりません' });
    try {
      const r = await require('./clientchat').handleInbound(db, tenant, text);
      return res.json({ ok: true, kind: r.kind, replyText: r.replyText });
    } catch (e) {
      logger.error('hub inbound error', { err: String((e && e.message) || e), tenant_id: tenant.id });
      return res.status(500).json({ error: 'internal' });
    }
  });

  // しっとる通知ハブから、お店が送った写真を受け取る（新作の写真）。返す文面はここで決める。
  app.post('/api/hub/inbound-image', express.json({ limit: '15mb' }), async (req, res) => {
    const key = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
    if (!config.notifyHub.key || !verifyForwardToken(config.notifyHub.key, key)) return res.status(401).json({ error: 'unauthorized' });
    const b = req.body || {};
    const code = String(b.code || '').trim();
    const ct = String(b.contentType || 'image/jpeg');
    if (!code || !b.imageBase64) return res.status(400).json({ error: 'code と imageBase64 は必須です' });
    if (!/^image\/(jpeg|png)$/.test(ct)) return res.status(400).json({ error: 'jpeg/png のみ' });
    const tenant = db.prepare('SELECT * FROM tenants WHERE notify_code = ?').get(code);
    if (!tenant) return res.status(404).json({ error: 'この宛先コードのご契約が見つかりません' });
    try {
      const r = await require('./clientchat').handleInboundImage(db, tenant, Buffer.from(String(b.imageBase64), 'base64'), ct);
      return res.json({ ok: true, kind: r.kind, replyText: r.replyText });
    } catch (e) {
      logger.error('hub inbound image error', { err: String((e && e.message) || e), tenant_id: tenant.id });
      return res.status(500).json({ error: 'internal' });
    }
  });

  // 【Keiro報告用】公式LINEのWebhook。合言葉を受け取って報告先を覚えるためだけに使う。
  // 友だち一覧APIは未認証アカウントで使えない（403）ため、本人に一度送ってもらう方式にしている。
  app.post('/webhook/ops-line', express.raw({ type: '*/*' }), async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    const secret = config.opsLine.channelSecret;
    if (!secret) return res.status(404).send('not configured');
    if (!require('./sign').verifyLineSignature(secret, rawBody, req.headers['x-line-signature'])) {
      return res.status(401).send('invalid signature');
    }
    res.status(200).end(); // LINEには先に200を返す
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { return; }
    const opsnotify = require('./opsnotify');
    for (const ev of (body.events || [])) {
      if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') continue;
      const r = opsnotify.claimFrom(db, ev);
      if (!r.ok || !ev.replyToken) continue;
      try {
        const token = await opsnotify.getToken(db);
        if (token) await require('./line').replyMessages(token, ev.replyToken, [{ type: 'text', text: r.replyText }]);
      } catch (e) { logger.warn('ops line reply error', { err: String((e && e.message) || e) }); }
    }
  });

  // Keiro専用の公式LINE「Keiro（ケイロ）」のWebhook（お店の方が友だちになる。2026-12-04）。
  // 署名を確かめてから扱う。届いた文は shopline.js が「データ」として扱い、返事はすべて Reply API（通数に数えない）。
  app.post('/webhook/keiro-line', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    const secret = config.shopLine.channelSecret;
    if (!secret) return res.status(404).send('not configured');
    if (!require('./sign').verifyLineSignature(secret, rawBody, req.headers['x-line-signature'])) {
      return res.status(401).send('invalid signature');
    }
    res.status(200).end(); // LINEには先に200を返す
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { return; }
    const shopline = require('./shopline');
    const events = Array.isArray(body.events) ? body.events.slice(0, 20) : [];
    for (const ev of events) {
      try {
        const token = await shopline.getToken(db);
        const r = await shopline.handleEvent(db, ev, { getProfile: (uid) => require('./line').getProfile(token, uid) });
        if (r.messages.length && ev.replyToken && token && !config.shopLine.paused) {
          await require('./line').replyMessages(token, ev.replyToken, r.messages.slice(0, 5));
        }
      } catch (e) { logger.warn('keiro line webhook error', { err: String((e && e.message) || e) }); }
    }
  });

  app.post('/webhook/univapay', express.raw({ type: '*/*' }), (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : String(req.body || '');
    if (!univapay.verifyWebhook(rawBody, req.headers)) return res.status(401).send('invalid');
    let body;
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch (e) {
      logger.warn('univapay webhook: invalid JSON body', { err: String((e && e.message) || e), preview: rawBody.slice(0, 200) });
      return res.status(400).send('invalid json');
    }
    // 実イベント構造の調査用に必ず生ログを残す（本番投入後、ここで実構造を確認する）
    logger.info('univapay webhook received', { preview: JSON.stringify(body).slice(0, 2000) });

    // 冪等性チェック（UnivaPayが同じ通知を再送しても二重処理しない）
    const now = Date.now();
    const bodyHash = sha256hex(rawBody);
    while (univapayWebhookSeen.length && now - univapayWebhookSeen[0].ts > UNIVAPAY_WEBHOOK_DEDUP_MS) univapayWebhookSeen.shift();
    if (univapayWebhookSeen.some((s) => s.h === bodyHash)) {
      return res.status(200).json({ received: true, duplicate: true });
    }
    univapayWebhookSeen.push({ h: bodyHash, ts: now });
    if (univapayWebhookSeen.length > UNIVAPAY_WEBHOOK_DEDUP_MAX) univapayWebhookSeen.shift();

    const data = body.data || body;
    try {
      const ev = univapay.classifyEvent(body);
      const { eventType, univapaySubId, chargeAmount, planAmount, isRefund, isCanceled, isFailed, isPaidCharge, isSubscriptionStart } = ev;
      const email = findEmailInPayload(body);
      const matchedPlanKey = planKeyForAmount(planAmount);
      // 継続課金（2回目以降）の通知にはメールアドレスが入っていない（2026-10-13 モンテローザ様の初回課金で判明）。
      // 契約ID（サブスクID）がすでにどこかの店舗に紐づいていれば、その店舗の入金として扱う。
      const tenantBySub = univapaySubId ? billing.findTenantBySubscriptionId(db, univapaySubId) : null;

      if (!email && !tenantBySub) {
        logger.warn('univapay webhook: email not found in payload', { type: eventType, keys: Object.keys(data || {}) });
        if (univapayAlertAllowed('no_email')) {
          mailer.sendMail({
            to: config.operator.email,
            subject: '[Keiro] UnivaPay Webhook: メールアドレス特定不可',
            text: `type=${eventType}\n※同種の通知は1日1通に絞っています。\n生データ: ${JSON.stringify(body).slice(0, 1500)}`,
          }).catch(() => {});
        }
        return res.status(200).json({ received: true, note: 'email not found' });
      }

      // マルチ店舗: 同一メールの店舗が複数ある場合の振り分け。
      // ①UnivaPayのsubscription_idが既にどこかの店舗に紐づいていればその店舗（継続課金）
      // ②未紐づけなら「アクティブな契約を持たない店舗」（=支払い待ちの新店舗）を優先
      // ③それも無ければ最古の店舗
      const candidates = email
        ? db.prepare("SELECT * FROM tenants WHERE email = ? AND role = 'tenant' ORDER BY created_at").all(email.toLowerCase())
        : [tenantBySub];
      if (!email) logger.info('univapay webhook: 契約IDで店舗を特定', { tenant_id: tenantBySub.id, type: eventType });
      let tenant = candidates[0] || null;
      if (candidates.length > 1) {
        let linked = null;
        if (univapaySubId) {
          linked = candidates.find((t) => {
            const s = billing.latestSubscription(db, t.id);
            return s && s.univapay_subscription_id === univapaySubId;
          });
        }
        const waiting = candidates.find((t) => {
          const s = billing.latestSubscription(db, t.id);
          return !s || s.status !== 'active';
        });
        tenant = linked || waiting || candidates[0];
        logger.info('univapay webhook: multi-store resolved', { email, stores: candidates.length, resolved: tenant.id, via: linked ? 'sub_id' : (waiting ? 'waiting' : 'oldest') });
      }
      if (!tenant) {
        // 他事業（Threads Studio・交通事故・Instagram広告）の決済。共用ストアの通知が回ってきた
        // だけなので、黙って受け流す（200）。メール通知はしない＝上の定数コメント参照。
        logger.info('univapay webhook: not a Keiro tenant, ignored', { email, type: eventType });
        return res.status(200).json({ received: true, note: 'tenant not found for email' });
      }

      // ⚠️ メールが一致してもKeiroの決済とは限らない。
      // 実例: でみず鍼灸整骨院の出水様はKeiroのテナントであり、同時に交通事故
      // （月16,500円・24回払い660,000円×3）のお客様でもある。ここで絞らないと、
      // 交通事故の入金でKeiroの契約が有効になり、停止済みのテナントが復活してしまう。
      const evLinkId = univapay.linkIdOf(data) || univapay.linkIdOf(data.subscription) || univapay.linkIdOf(body);
      if (!univapay.belongsToKeiro(keiroLinkIds, evLinkId, planAmount)) {
        logger.info('univapay webhook: 同じメールだがKeiro以外の商品の決済のため無視', {
          tenant_id: tenant.id, email, type: eventType, amount: planAmount, link_id: evLinkId,
        });
        return res.status(200).json({ received: true, note: 'not a keiro product' });
      }

      const existing = billing.latestSubscription(db, tenant.id);

      if (!email && (isCanceled || isFailed || isRefund)) {
        // 契約IDだけで店舗を特定した通知は、失敗・解約・返金で店舗を止めない（月末の一時的な失敗で止めないため）。
        // 状態は毎日の照合（reconcile）でUnivaPayの実際の状態に合わせる。運営へは知らせる。
        logger.warn('univapay webhook: 継続課金の失敗・解約・返金（状態は照合で反映）', { tenant_id: tenant.id, type: eventType });
        mailer.sendMail({
          to: config.operator.email,
          subject: `[Keiro] ${isRefund ? '返金' : isCanceled ? '解約' : '決済失敗'}の通知（${tenant.name || tenant.email}）`,
          text: `テナント: ${tenant.email}（${tenant.name || ''}）\ntype=${eventType}\n※契約状態は毎日の照合でUnivaPayに合わせます。\n生データ: ${JSON.stringify(body).slice(0, 1500)}`,
        }).catch(() => {});
        return res.status(200).json({ received: true, note: 'notified' });
      }

      if (isCanceled) {
        billing.upsertSubscription(db, { tenantId: tenant.id, univapaySubId: univapaySubId || (existing && existing.univapay_subscription_id), status: 'canceled' });
        billing.syncTenantStatus(db, tenant.id);
        logger.info('univapay webhook: canceled', { tenant_id: tenant.id, type: eventType });
      } else if (isFailed) {
        billing.upsertSubscription(db, { tenantId: tenant.id, univapaySubId: univapaySubId || (existing && existing.univapay_subscription_id), status: 'past_due' });
        billing.syncTenantStatus(db, tenant.id);
        logger.warn('univapay webhook: payment failed', { tenant_id: tenant.id, type: eventType });
        mailer.sendMail({
          to: config.operator.email,
          subject: '[Keiro] 決済失敗',
          text: `テナント: ${tenant.email}（${tenant.name || ''}）\ntype=${eventType}\n生データ: ${JSON.stringify(body).slice(0, 1500)}`,
        }).catch(() => {});
      } else if (isPaidCharge) {
        let planKey = matchedPlanKey || (tenant.plan === 'light' ? 'light' : 'pro');
        // ★2026-11 ライトプランは新規受付を終了。ライトの金額の入金でも、ライトでご契約中でない店舗はライトにしない
        //   （古いライトの決済リンクから申し込まれた場合など）。プランは変えずに運営へ知らせる。
        if (planKey === 'light' && tenant.plan !== 'light') {
          planKey = tenant.plan === 'light' ? 'light' : 'pro';
          logger.warn('univapay webhook: light amount for a non-light tenant (light is closed for new signups)', { tenant_id: tenant.id, amount: planAmount });
          mailer.sendMail({
            to: config.operator.email,
            subject: '[Keiro] 新規受付を終了したライトの金額で入金がありました',
            text: `店舗: ${tenant.email}（${tenant.name || ''}）\n金額: ${planAmount}円\nライトプランは新規受付を終了しているため、プランは月9,800円のままにしています。\n古いライトの決済リンクから申し込まれた可能性があります。金額の差（9,800円との差）をご確認ください。`,
          }).catch(() => {});
        }
        if (!matchedPlanKey) {
          logger.warn('univapay webhook: charge amount did not match a known plan', { tenant_id: tenant.id, amount: planAmount });
        }
        const plan = billing.ensureDefaultPlan(db);
        if (tenant.plan !== planKey) {
          db.prepare('UPDATE tenants SET plan = ?, updated_at = ? WHERE id = ?').run(planKey, Date.now(), tenant.id);
        }
        const sub = billing.upsertSubscription(db, { tenantId: tenant.id, planId: plan.id, univapaySubId: univapaySubId || (existing && existing.univapay_subscription_id), status: 'active', currentPeriodEnd: ev.nextDueAt });
        billing.recordPayment(db, { tenantId: tenant.id, subscriptionId: sub.id, chargeId: ev.chargeId, amount: chargeAmount, status: eventType, raw: body });
        billing.syncTenantStatus(db, tenant.id);
        logger.info('univapay webhook: paid', { tenant_id: tenant.id, plan: planKey, amount: chargeAmount });
      } else if (isRefund) {
        // 返金: サブスク状態は変えず、運営へ通知のみ（必要なら手動対応）。
        logger.info('univapay webhook: refund', { tenant_id: tenant.id, type: eventType });
        mailer.sendMail({
          to: config.operator.email,
          subject: '[Keiro] 返金イベントを受信',
          text: `テナント: ${tenant.email}（${tenant.name || ''}）\ntype=${eventType}\n※契約状態は自動変更していません。必要に応じてご確認ください。\n生データ: ${JSON.stringify(body).slice(0, 1500)}`,
        }).catch(() => {});
      } else if (isSubscriptionStart) {
        // 既に有効な契約があるものを "trialing" に降格させない（支払い中の顧客の計測停止を防止）。
        if (univapaySubId && !(existing && existing.status === 'active')) {
          billing.upsertSubscription(db, { tenantId: tenant.id, univapaySubId, status: 'trialing' });
        }
        // カード初回登録（＝このテナントで初めての繰り延べサブスク作成）を受けて、無料期間を
        // 「登録日＋初回請求までの日数」に合わせて延長する。これにより無料期間終了〜初回請求の
        // 間に一時停止する隙間を無くす（＝実質「カード登録から◯日」で課金開始に揃う）。
        //   繰り延べ日数: プロ＋パスコード適用(LINE構築客)=30日 / それ以外(ライト・通常プロ)=14日
        if (!existing) {
          //   2026-12 からのお申し込み: LINE構築=30日 / 最初からKeiro=14日（2026-12-28 全員14日間無料に戻した）/ ライト=なし
          const deferralDays = tenant.course === 'build' ? 30
            : tenant.course === 'keiro' ? codes.keiroFreeDays(db, tenant) // 14日（30日のパスコードつきは30日）
            : tenant.course === 'light' ? 0
            : (tenant.plan === 'pro' && tenant.code_redeemed) ? 30 : 14;
          const alignedEnd = Date.now() + deferralDays * 24 * 3600 * 1000;
          if ((tenant.trial_ends_at || 0) < alignedEnd) {
            db.prepare('UPDATE tenants SET trial_ends_at = ?, updated_at = ? WHERE id = ?').run(alignedEnd, Date.now(), tenant.id);
            logger.info('trial aligned to card registration', { tenant_id: tenant.id, deferral_days: deferralDays, trial_ends_at: alignedEnd });
          }
        }
        logger.info('univapay webhook: subscription registered', { tenant_id: tenant.id, type: eventType });
      }
    } catch (e) { logger.error('univapay webhook error', { err: String((e && e.message) || e) }); }
    res.status(200).end();
  });

  // 2) LINE Webhook（院ごとの専用URL・raw bodyで署名検証）
  app.post('/webhook/:token', limiter, express.raw({ type: '*/*' }), (req, res) => {
    const tenant = db.prepare('SELECT * FROM tenants WHERE webhook_token = ?').get(req.params.token);
    if (!tenant) return res.status(404).send('not found');
    const settings = tenantmod.resolveSettings(tenant);

    const signature = req.headers['x-line-signature'];
    const raw = req.body;
    // Channel Secret 未登録＝まだ連携作業の途中。検証しようがないので中身は一切見ずに
    // 受け取るだけにする（200）。401を返し続けるとLINE側・転送元にエラーが溜まり、
    // 本当の不具合が埋もれるため。登録された時点で下の検証が効き始める。
    // 計測専用モード（silent_mode）の院で、他システム（予約システムのLINE Webhook等）が
    // 署名検証を済ませたうえで転送してくる場合は、合言葉ヘッダで受け付ける。
    // Channel Secret が登録されたら、そちら（LINE署名）を優先して検証する。
    const forwarded = !settings.line.channelSecret && !!settings.line.silentMode
      && verifyForwardToken(config.forwardToken, req.headers['x-keiro-forward-token']);
    if (!settings.line.channelSecret && !forwarded) {
      logger.warn('webhook received before channel secret is set', { tenant_id: tenant.id });
      return res.status(200).end();
    }
    if (!forwarded && !verifyLineSignature(settings.line.channelSecret, raw, signature)) {
      return res.status(401).send('invalid signature');
    }
    let parsed;
    try { parsed = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : raw); }
    catch { return res.status(400).send('bad request'); }

    // 連携ウィザードの「Webhook受信確認」用（検証ボタンの空イベントでも記録）
    try { db.prepare('UPDATE tenants SET webhook_last_at = ? WHERE id = ?').run(Date.now(), tenant.id); } catch (e) { /* noop */ }

    const active = billing.isMeasurementActive(db, tenant);
    const accessToken = settings.line.channelAccessToken;
    // 計測専用モード: 公式LINEの応答は他ツールが担当し、Keiroは記録と突合だけを行う。
    // このとき Keiro は一切メッセージを送らない（二重あいさつ・返信トークンの奪い合いを防ぐ）。
    const silent = !!settings.line.silentMode;
    const events = (parsed && parsed.events) || [];
    const pendingReplies = [];     // 友だち追加の挨拶（claimリンク）
    const pendingAutoReplies = []; // キーワード自動応答
    const newFollowUserIds = [];   // プロフィール取得対象
    const pendingIdentify = [];    // 自己申告フロー（follow時・push）
    const pendingDiagIntro = [];   // 診断の案内（follow時・push）
    const pendingRich = [];        // 会話ボット リッチ返信（ボタン/カルーセル/多段分岐・reply）
    const pendingOwner = [];       // お店の方（通知先LINE）からの商品の連絡：終売・再開・一覧・新作・写真（2026-10-09）
    for (const ev of events) {
      // 再送（redelivery）や重複配信の二重処理を防ぐ。
      if (lineEventIsDup(ev.webhookEventId) || (ev.deliveryContext && ev.deliveryContext.isRedelivery)) continue;
      const lineUserId = ev.source && ev.source.userId;

      // postback（クイックリプライのタップ）→ 自己申告：タグ付与＋対応ステップ配信へ登録
      if (ev.type === 'postback' && lineUserId && ev.postback && ev.postback.data) {
        // 計測専用モードでは、そのpostbackは他ツールのメニュー操作。Keiroは介入しない。
        if (silent) continue;
        // 診断（体質チェックなど）：答えを数えて次の質問／結果を返す
        if (String(ev.postback.data).startsWith('dg:')) {
          try {
            const dg = diagnosis.handlePostback(db, tenant, lineUserId, ev.postback.data);
            if (dg && dg.tag) richmenu.applyMenuForUser(db, tenant, lineUserId).catch(() => {});
            if (dg && dg.messages.length && ev.replyToken) pendingRich.push({ replyToken: ev.replyToken, messages: dg.messages.slice(0, 5) });
          } catch (e) { logger.error('diag postback error', { err: String((e && e.message) || e) }); }
          continue;
        }
        try {
          const out = identify.handlePostback(db, tenant, lineUserId, ev.postback.data);
          friends.addScore(db, tenant.id, lineUserId, 2);
          richmenu.applyMenuForUser(db, tenant, lineUserId).catch(() => {});
          if (out && ev.replyToken) {
            const msgs = [];
            if (out.replyText) msgs.push({ type: 'text', text: out.replyText });
            if (out.nextFlowId) {
              const nf = identify.getFlow(db, tenant.id, out.nextFlowId); // 多段分岐：次のフローを送る
              if (nf) msgs.push(...identify.buildFlowMessages(nf));
            }
            if (msgs.length) pendingRich.push({ replyToken: ev.replyToken, messages: msgs.slice(0, 5) });
          }
        } catch (e) { logger.error('identify postback error', { err: String((e && e.message) || e) }); }
        continue;
      }

      // ブロック/友だち解除 → ステップ配信停止＋friend.blocked
      if (ev.type === 'unfollow' && lineUserId) {
        try { steps.stopEnrollments(db, tenant.id, lineUserId); friends.markBlocked(db, tenant.id, lineUserId); reminders.stopAllForUser(db, tenant.id, lineUserId); }
        catch (e) { logger.error('unfollow handling error', { err: String((e && e.message) || e) }); }
        continue;
      }

      // お店の方（通知先LINE）が自店の公式LINEに送った写真 → 直近の新作の返事に付ける
      if (ev.type === 'message' && ev.message && ev.message.type === 'image' && ev.replyToken
          && tenant.owner_line_user_id && lineUserId === tenant.owner_line_user_id && !silent) {
        pendingOwner.push({ replyToken: ev.replyToken, imageId: ev.message.id });
        continue;
      }

      // テキスト受信 → 受信箱へ保存（1:1チャット履歴）→ キーワード自動応答
      if (ev.type === 'message' && ev.message && ev.message.type === 'text' && ev.replyToken) {
        // 友だちの記録が無い人（Keiroをつなぐ前からの友だち・友だち追加の知らせを取りこぼした人）から届いたら、記録を作る。
        // 無いままだと来店ポイントが「友だち追加してから」と断られ、来店カード・クーポンの画面も本人として開けない（2026-10-29 BORDER様 実例6人）
        try {
          if (lineUserId && !db.prepare('SELECT 1 FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId)) {
            friends.upsertFollow(db, { tenantId: tenant.id, lineUserId });
            require('./line').getProfile(accessToken, lineUserId)
              .then((p) => { if (p && p.displayName) db.prepare('UPDATE friends SET display_name=COALESCE(display_name, ?) WHERE tenant_id=? AND line_user_id=?').run(p.displayName, tenant.id, lineUserId); })
              .catch(() => {});
            logger.info('friend row created from message', { tenant_id: tenant.id });
          }
        } catch (e) { logger.error('friend ensure error', { err: String((e && e.message) || e) }); }
        try {
          inbox.saveMessage(db, { tenantId: tenant.id, lineUserId, direction: 'in', text: ev.message.text });
          friends.addScore(db, tenant.id, lineUserId, 1);
        } catch (e) { logger.error('inbox save error', { err: String((e && e.message) || e) }); }
        // リッチメニュー（メッセージ送信型ボタン）のタップ計測: 稼働中メニューのボタン文言と完全一致した受信をカウント
        try {
          const activeMenus = db.prepare("SELECT id, config_json FROM rich_menus WHERE tenant_id=? AND status='active'").all(tenant.id);
          for (const m of activeMenus) {
            const cells = (JSON.parse(m.config_json || '{}').cells || []);
            const hit = cells.find((c) => c && c.action_type === 'message' && String(c.action_value || '').trim() === ev.message.text.trim());
            if (hit) {
              db.prepare('INSERT INTO richmenu_taps (id, tenant_id, menu_id, cell_label, created_at) VALUES (?, ?, ?, ?, ?)')
                .run(newId('rmt'), tenant.id, m.id, String(hit.label || hit.action_value).slice(0, 40), Date.now());
              break;
            }
          }
        } catch (e) { logger.error('richmenu tap count error', { err: String((e && e.message) || e) }); }
        // 新着通知: お客様が「ご自身で書いた文」だけを院へ知らせる。
        //   ・メニューのボタン／自動応答の言葉／合言葉と完全一致するものは知らせない（自動で返事済み）
        //   ・同じお客様から続けて届いたときだけ10分に1回へまとめる。別のお客様の質問は必ず知らせる
        //   （旧: 院全体で30分に1回。ボタン押下が枠を取り、本当の質問が通知されない事故があった＝2026-09-21）
        // オーナー自身の発言（自分のOAへのテスト送信など）は通知しない。
        try {
          const isOwnerSelf = tenant.owner_line_user_id && lineUserId === tenant.owner_line_user_id;
          const canned = inbox.isCannedText(db, tenant, ev.message.text);
          if (!isOwnerSelf && !canned && inbox.shouldNotify(tenant.id, lineUserId)) {
            db.prepare('UPDATE tenants SET inbox_notice_at = ? WHERE id = ?').run(Date.now(), tenant.id);
            tenant.inbox_notice_at = Date.now(); // 同一Webhook内の連続イベントで二重送信しない
            const fr = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
            const who = (fr && fr.display_name) ? fr.display_name + 'さん' : 'お客さま';
            const preview_ = String(ev.message.text).slice(0, 120);
            // 返事のしかたの案内：受信箱はプロだけ。ライトのお店には LINE公式アカウントのアプリのチャットを案内する（2026-10-29 Auto Shop ZERO 様）
            const hasInbox = billing.planLimits(tenant).inbox;
            const howToReply = hasInbox
              ? `Keiroの「受信箱」から返信できます（キーワード自動応答が返信済みの場合もあります）。\n${config.baseUrl}/app`
              : '「LINE公式アカウント」アプリ（またはパソコンの管理画面）の「チャット」から返信できます。';
            const notifyByMail = () => mailer.sendMail({
              to: tenant.email,
              subject: '[Keiro] お客さまからLINEメッセージが届いています',
              text: `${tenant.name || ''} 様\n\nお客さまからメッセージが届きました。\n\n${who}:\n「${String(ev.message.text).slice(0, 200)}」\n\n${howToReply}\n\n※メニューのボタンなど自動で返事が済むものはお知らせしていません。同じお客さまから続けて届いた場合は10分に1回までにまとめています。`,
            }).catch((e2) => logger.error('inbox notice mail error', { err: String((e2 && e2.message) || e2) }));
            // メールは常に送り、通知先LINEが設定されていればLINEにも送る（両方に届く）
            // 「通知はLINEだけ」の店（notice_mail_off）で通知先LINEがあるときはメールを送らない
            if (!(tenant.notice_mail_off && tenant.owner_line_user_id)) notifyByMail();
            if (tenant.owner_line_user_id) {
              const noticeText = hasInbox
                ? `📬 ${who}からメッセージ\n「${preview_}」\n\nKeiroの受信箱から返信できます（自動応答が返信済みの場合もあります）👇\n${config.baseUrl}/app`
                : `${who}からメッセージ\n「${preview_}」\n\n「LINE公式アカウント」アプリの「チャット」から返信できます。`;
              require('./line').pushMessage(accessToken, tenant.owner_line_user_id, noticeText)
                .catch((e2) => logger.error('inbox notice line error', { err: String((e2 && e2.message) || e2) }));
            }
          }
        } catch (e) { logger.error('inbox notice error', { err: String((e && e.message) || e) }); }
        // 計測専用モードでは記録だけ行い、応答は他ツールに任せる
        if (silent) continue;
        try {
          const msgs = [];
          // 合言葉（owner_claim_code）を送った人を、お店への通知先LINEとして登録する（管理画面を開かずに設定できる）
          // 2026-10-09: 登録済みは上書きしない・1回で消える・発行した合言葉だけ変更に使える（src/ownerclaim.js）
          const claim = require('./ownerclaim').tryClaim(db, tenant, lineUserId, ev.message.text);
          if (claim) {
            logger.info('owner line registered by code', { tenant_id: tenant.id });
            pendingRich.push({ replyToken: ev.replyToken, messages: [{ type: 'text', text: claim.replyText }] });
            continue;
          }
          // 来店カード: お店（通知先LINE）からの「合言葉変更」「今の合言葉」2026-10-24
          if (tenant.owner_line_user_id && lineUserId === tenant.owner_line_user_id) {
            const pt = db.prepare('SELECT public_token FROM tenants WHERE id=?').get(tenant.id);
            const oc = stampcard.ownerCommand(db, tenant, ev.message.text, { baseUrl: config.baseUrl, publicToken: pt && pt.public_token, secret: config.secret });
            if (oc) { pendingRich.push({ replyToken: ev.replyToken, messages: oc.messages }); continue; }
          }
          // 来店カード: 受付のQRで届いた合言葉 → ポイント（返事は reply なので通数を使わない）2026-10-22
          const visit = stampcard.visitByKeyword(db, tenant, lineUserId, ev.message.text);
          if (visit) {
            const fr = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
            const vtext = templating.renderMessage(visit.text, { tenantId: tenant.id, lineUserId, displayName: (fr && fr.display_name) || 'お客様', db });
            pendingRich.push({ replyToken: ev.replyToken, messages: [{ type: 'text', text: vtext }] });
            if (visit.notify && tenant.owner_line_user_id) {
              require('./line').pushMessage(accessToken, tenant.owner_line_user_id, stampcard.tooSoonNoticeText(fr && fr.display_name, visit.notify))
                .catch((e2) => logger.error('visit too_soon notice error', { err: String((e2 && e2.message) || e2) }));
            }
            continue;
          }
          // お店の方（通知先LINE）が送った「終売 〇〇／再開 〇〇／販売中の一覧／新作 …」は、お客様向けの返事より先に受ける。
          // 通知先LINE以外の人（お客様）が同じ言葉を送っても、ここは通らない
          if (tenant.owner_line_user_id && lineUserId === tenant.owner_line_user_id
              && /^(終売|販売終了|休止|再開|販売再開|販売中の一覧|終売の一覧|止めている一覧|新作)/.test(String(ev.message.text).trim())) {
            pendingOwner.push({ replyToken: ev.replyToken, text: ev.message.text });
            continue;
          }
          // 回数券: お客様が「回数券」と送ったら、残りと本人用リンクを返す（reply＝通数を使わない）2026-12-12
          //   券の種類を1つも作っていないお店では反応しない（今までの自動応答のまま）
          if (lineUserId && tickets.isTicketKeyword(ev.message.text)
              && db.prepare('SELECT 1 FROM ticket_plans WHERE tenant_id=? LIMIT 1').get(tenant.id)) {
            const frt = db.prepare('SELECT id, display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
            const list = frt ? tickets.friendHoldings(db, tenant.id, frt.id) : [];
            const ttext = templating.renderMessage(tickets.summaryText(list), { tenantId: tenant.id, lineUserId, displayName: (frt && frt.display_name) || 'お客様', db });
            pendingRich.push({ replyToken: ev.replyToken, messages: [{ type: 'text', text: ttext }] });
            continue;
          }
          // キーワードで起動する会話ボット（ボタン/カルーセル）を優先。無ければ通常の自動応答。
          const kwFlow = identify.getKeywordFlow(db, tenant.id, ev.message.text);
          const kwQuiz = kwFlow ? null : diagnosis.getKeywordQuiz(db, tenant.id, ev.message.text);
          if (kwQuiz) {
            msgs.push(...diagnosis.buildIntroMessages(kwQuiz)); // 診断の案内（はじめるボタン）
          } else if (kwFlow) {
            const frk = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
            msgs.push(...identify.buildFlowMessages(identify.withName(kwFlow, frk && frk.display_name)));
          } else {
            const rule = autoreply.findRule(db, tenant.id, ev.message.text, lineUserId);
            const reply = rule ? rule.reply_text : null;
            // 店頭QRなどの言葉（完全一致）で目印を付ける。失敗しても返事は止めない
            try { if (autoreply.applyTag(db, tenant.id, lineUserId, rule)) logger.info('autoreply tag added', { tenant_id: tenant.id, rule_id: rule.id }); }
            catch (e) { logger.error('autoreply tag error', { err: String((e && e.message) || e) }); }
            if (reply) {
              // {name}/{form:ID}/{url:ID} の差し込み（友だち別のフォームURL等）に対応
              let text = reply;
              if (lineUserId && templating.hasPersonalization(reply)) {
                const fr = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
                text = templating.renderMessage(reply, { tenantId: tenant.id, lineUserId, displayName: (fr && fr.display_name) || 'お客様', db });
              }
              msgs.push({ type: 'text', text });
              // 写真つきの返事（お店がLINEで送った新作の写真など）
              if (rule.image_url && /^https:\/\//.test(rule.image_url)) msgs.push({ type: 'image', originalContentUrl: rule.image_url, previewImageUrl: rule.image_url });
            }
          }
          // 見逃し救済: 自己申告が未回答の友だちには、返信に質問を再掲（24h間隔・上限あり・トークに残るボタン形式）
          if (lineUserId) {
            const reask = identify.getReaskFlow(db, tenant, lineUserId);
            if (reask) {
              const frn = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, lineUserId);
              msgs.push(...identify.buildReaskMessages(reask, frn && frn.display_name));
              identify.markAsked(db, tenant.id, lineUserId);
            }
          }
          if (msgs.length) pendingRich.push({ replyToken: ev.replyToken, messages: msgs.slice(0, 5) });
        } catch (e) { logger.error('autoreply error', { err: String((e && e.message) || e) }); }
        continue;
      }

      if (ev.type !== 'follow' || !lineUserId) continue;
      if (!active) continue; // 計測停止中はfollow記録しない

      const followId = newId('flw');
      db.prepare(
        `INSERT INTO follows (id, tenant_id, line_user_id, fp, click_id, match_method, status, created_at, matched_at)
         VALUES (?, ?, ?, NULL, NULL, NULL, 'pending', ?, NULL)`
      ).run(followId, tenant.id, lineUserId, Date.now());
      logger.info('follow received', { tenant_id: tenant.id, follow_id: followId });

      // 友だち登録（CRM）
      try { friends.upsertFollow(db, { tenantId: tenant.id, lineUserId }); } catch (e) { logger.error('friend upsert error', { err: String((e && e.message) || e) }); }

      // ★計測専用モード: あいさつ（claimリンク）を送れないので、ここで突合まで済ませる。
      //   claim を挟まないため IP も Cookie も無く、時間窓のみで判定する
      //   （botのクリックは候補から除外する。match.js 参照）。
      //   突合できなければ status='unmatched' になるだけで、友だち追加の記録自体は残る。
      if (silent) {
        try {
          const follow = db.prepare('SELECT * FROM follows WHERE id = ?').get(followId);
          const r = applyMatch(db, follow, {
            tenantId: tenant.id,
            cookieClickId: null,
            ip: null,
            nowMs: Date.now(),
            windowSec: config.followMatchWindowSec,
          });
          logger.info('silent follow match', { tenant_id: tenant.id, follow_id: followId, matched: !!r.matched, method: r.method || null });
          if (r.matched) {
            const click = db.prepare('SELECT * FROM clicks WHERE id = ?').get(r.clickId);
            const link = click ? db.prepare('SELECT * FROM links WHERE id = ?').get(click.link_id) : null;
            try { friends.setSource(db, { tenantId: tenant.id, lineUserId, media: link && link.media, linkId: link && link.id }); }
            catch (e) { logger.error('friend setSource error', { err: String((e && e.message) || e) }); }
            try { friends.applyLinkTag(db, { tenantId: tenant.id, lineUserId, link, enroll: false }); }
            catch (e) { logger.error('link tag error', { err: String((e && e.message) || e) }); }
            dispatchPostbacks(db, { tenant, settings, follow, click, link, ip: null, ua: null, eventSourceUrl: `${config.baseUrl}/webhook` })
              .catch((e) => logger.error('silent postback dispatch error', { err: String((e && e.message) || e) }));
          }
        } catch (e) { logger.error('silent follow match error', { err: String((e && e.message) || e) }); }
        continue;
      }

      // 全員向けステップ配信に登録
      try { steps.enrollFriend(db, { tenantId: tenant.id, lineUserId, media: null }); } catch (e) { logger.error('step enroll error', { err: String((e && e.message) || e) }); }
      newFollowUserIds.push(lineUserId);

      // 友だち追加の時点での推定（登録リンクが押されない人向け。match.js applyFollowHint 参照）。
      // 直前の人のクリックが1種類のリンクだけなら紐づける。決まらなければ従来どおり claim を待つ。
      if (config.followHintWindowSec > 0) {
        try {
          const follow = db.prepare('SELECT * FROM follows WHERE id = ?').get(followId);
          const r = applyFollowHint(db, follow, { tenantId: tenant.id, nowMs: Date.now(), windowSec: config.followHintWindowSec });
          logger.info('follow hint match', { tenant_id: tenant.id, follow_id: followId, matched: !!r.matched, reason: r.reason || null });
          if (r.matched) {
            const click = db.prepare('SELECT * FROM clicks WHERE id = ?').get(r.clickId);
            const link = click ? db.prepare('SELECT * FROM links WHERE id = ?').get(click.link_id) : null;
            try { friends.addScore(db, tenant.id, lineUserId, 3); } catch (e) { /* noop */ }
            try { friends.setSource(db, { tenantId: tenant.id, lineUserId, media: link && link.media, linkId: link && link.id }); }
            catch (e) { logger.error('friend setSource error', { err: String((e && e.message) || e) }); }
            try { friends.applyLinkTag(db, { tenantId: tenant.id, lineUserId, link }); }
            catch (e) { logger.error('link tag error', { err: String((e && e.message) || e) }); }
            if (link && link.media) {
              try { steps.enrollFriend(db, { tenantId: tenant.id, lineUserId, media: link.media }); }
              catch (e) { logger.error('step enroll (media) error', { err: String((e && e.message) || e) }); }
            }
            dispatchPostbacks(db, { tenant, settings, follow, click, link, ip: click && click.ip, ua: click && click.ua, eventSourceUrl: `${config.baseUrl}/webhook` })
              .catch((e) => logger.error('follow hint postback error', { err: String((e && e.message) || e) }));
          }
        } catch (e) { logger.error('follow hint match error', { err: String((e && e.message) || e) }); }
      }

      // 自己申告フロー（新規/通院中の分岐）が有効なら、あいさつに続けて質問を送る
      try {
        const flow = identify.getActiveFollowFlow(db, tenant.id);
        const entry = db.prepare('SELECT l.skip_question s FROM follows f JOIN clicks c ON c.id = f.click_id JOIN links l ON l.id = c.link_id WHERE f.id = ? AND l.tenant_id = ?').get(followId, tenant.id);
        if (flow && entry && entry.s) { // この入口の方には質問しない（後からの聞き直しもしない）
          db.prepare('UPDATE friends SET identified_at = COALESCE(identified_at, ?) WHERE tenant_id = ? AND line_user_id = ?').run(Date.now(), tenant.id, lineUserId);
        } else if (flow) {
          pendingIdentify.push({ userId: lineUserId, flow });
          identify.markAsked(db, tenant.id, lineUserId); // 質問回数を記録（見逃し救済の起点）
        }
      } catch (e) { logger.error('identify flow lookup error', { err: String((e && e.message) || e) }); }
      // 診断（体質チェックなど）の案内を、あいさつの後に出す設定のお店
      try {
        const quiz = diagnosis.getFollowQuiz(db, tenant.id);
        if (quiz) pendingDiagIntro.push({ userId: lineUserId, quiz });
      } catch (e) { logger.error('diag follow lookup error', { err: String((e && e.message) || e) }); }

      let entryGreeting = null;
      try { const l = db.prepare('SELECT l.greeting_text g FROM follows f JOIN clicks c ON c.id = f.click_id JOIN links l ON l.id = c.link_id WHERE f.id = ? AND l.tenant_id = ?').get(followId, tenant.id); entryGreeting = (l && l.g) || null; }
      catch (e) { logger.error('entry greeting error', { err: String((e && e.message) || e) }); }
      const token = signToken(config.secret, { fid: followId, uid: lineUserId, iat: Date.now() });
      // 挨拶に載せるリンクは短縮（長い署名トークンをそのまま見せない）。/s/→/claim?t= に302で戻る。
      const claimUrl = require('./shorturl').shorten(db, tenant.id, `${config.baseUrl}/claim?t=${encodeURIComponent(token)}`);
      if (ev.replyToken) pendingReplies.push({ replyToken: ev.replyToken, claimUrl, followId, lineUserId, greeting: entryGreeting });
    }

    res.status(200).end();

    // 計測専用モードでは、ここから先の送信を一切行わない（保険。
    // 上の分岐で積まれないようにしてあるが、将来分岐を足したときの事故を防ぐ）。
    if (silent) return;

    // レスポンス後に外部API（返信・プロフィール取得）を実行
    for (const r of pendingAutoReplies) {
      replyText(accessToken, r.replyToken, r.text).catch((e) => logger.error('autoreply send error', { err: String((e && e.message) || e) }));
    }
    for (const r of pendingRich) {
      replyMessages(accessToken, r.replyToken, r.messages).catch((e) => logger.error('rich reply send error', { err: String((e && e.message) || e) }));
    }
    // お店の方からの商品の連絡（終売・再開・一覧・新作・写真）。返事の文面は clientchat が決める
    for (const r of pendingOwner) {
      (async () => {
        const cc = require('./clientchat');
        let out = null;
        if (r.text) {
          out = await cc.handleProductCommand(db, tenant, r.text, { now: Date.now(), notifyOps: (x) => require('./opsnotify').notifyOps(x, { db }) });
        } else if (r.imageId) {
          const res = await fetch(`https://api-data.line.me/v2/bot/message/${encodeURIComponent(r.imageId)}/content`, { headers: { Authorization: `Bearer ${accessToken}` } });
          if (!res.ok) { logger.warn('owner image content failed', { http_status: res.status }); return; }
          const ct = (res.headers.get('content-type') || 'image/jpeg').split(';')[0];
          out = await cc.handleInboundImage(db, tenant, Buffer.from(await res.arrayBuffer()), ct);
        }
        if (out && out.replyText) await replyMessages(accessToken, r.replyToken, [{ type: 'text', text: out.replyText.slice(0, 4900) }]);
      })().catch((e) => logger.error('owner product command error', { err: String((e && e.message) || e) }));
    }
    // 友だち追加の直後に送るあいさつと質問は {name} を表示名で埋めるため、先にプロフィールを取ってから送る
    // （以前はあいさつの後に取っていたので、{name} が「お客様」になり、質問文では {name} がそのまま出ていた）
    const nameOf = (uid) => {
      const fr = uid ? db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenant.id, uid) : null;
      return (fr && fr.display_name) || 'お客様';
    };
    (async () => {
      await Promise.all(newFollowUserIds.map((uid) => lineProfile(accessToken, uid).then((p) => {
        if (p && p.displayName) db.prepare('UPDATE friends SET display_name=? WHERE tenant_id=? AND line_user_id=?').run(p.displayName, tenant.id, uid);
      }).catch(() => {})));
      for (const r of pendingReplies) {
        // 店舗別あいさつ文は差し込み（{name}/{url:ID}/{coupon}/{form:ID}）を友だち別に展開してから送る
        let greet = r.greeting || tenant.greeting_text;
        try {
          if (greet && templating.hasPersonalization(greet)) {
            greet = templating.renderMessage(greet, { tenantId: tenant.id, lineUserId: r.lineUserId, displayName: nameOf(r.lineUserId), db });
          }
        } catch (e) { logger.error('greeting render error', { err: String((e && e.message) || e) }); }
        replyGreeting(accessToken, r.replyToken, r.claimUrl, greet).then((rr) => {
          if (rr && !rr.ok && !rr.skipped) logger.warn('line reply failed', { follow_id: r.followId, http_status: rr.http_status });
        }).catch((e) => logger.error('line reply error', { err: String((e && e.message) || e) }));
      }
      for (const r of pendingIdentify) {
        let flow = r.flow;
        if (templating.hasPersonalization(flow.question_text)) {
          const qt = templating.renderMessage(flow.question_text, { tenantId: tenant.id, lineUserId: r.userId, displayName: nameOf(r.userId), db });
          flow = { ...flow, question_text: qt, alt_text: flow.alt_text && templating.hasPersonalization(flow.alt_text) ? qt : flow.alt_text };
        }
        pushMessages(accessToken, r.userId, identify.buildFlowMessages(flow))
          .catch((e) => logger.error('identify send error', { err: String((e && e.message) || e) }));
      }
      for (const r of pendingDiagIntro) {
        pushMessages(accessToken, r.userId, diagnosis.buildIntroMessages(r.quiz))
          .catch((e) => logger.error('diag intro send error', { err: String((e && e.message) || e) }));
      }
    })().catch((e) => logger.error('follow send error', { err: String((e && e.message) || e) }));
  });

  // 3) claim 紐づけ + 完了画面
  app.get('/claim', limiter, async (req, res) => {
    const payload = verifyToken(config.secret, req.query.t, CLAIM_TOKEN_MAX_AGE_SEC);
    if (!payload || !payload.fid) return res.status(400).send(renderClaimPage({ ok: false, message: '無効なリンクです。' }));
    const follow = db.prepare('SELECT * FROM follows WHERE id = ?').get(payload.fid);
    if (!follow) return res.status(404).send(renderClaimPage({ ok: false, message: '対象が見つかりません。' }));
    if (follow.status === 'matched') return res.send(renderClaimPage({ ok: true, message: '登録は完了しています。' }));

    const tenant = follow.tenant_id ? db.prepare('SELECT * FROM tenants WHERE id = ?').get(follow.tenant_id) : null;
    const settings = tenant ? tenantmod.resolveSettings(tenant) : null;
    const ip = getIp(req);
    const ua = req.headers['user-agent'] || null;
    const cookieClickId = (req.cookies && req.cookies.keiro_cid) || null;

    const result = applyMatch(db, follow, {
      tenantId: follow.tenant_id,
      cookieClickId, ip,
      nowMs: Date.now(),
      windowSec: settings ? settings.matchWindowSec : config.matchWindowSec,
    });

    if (result.matched) {
      const click = db.prepare('SELECT * FROM clicks WHERE id = ?').get(result.clickId);
      const link = click ? db.prepare('SELECT * FROM links WHERE id = ?').get(click.link_id) : null;
      try {
        await dispatchPostbacks(db, { tenant, settings, follow, click, link, ip, ua, eventSourceUrl: `${config.baseUrl}/claim` });
      } catch (e) { logger.error('claim postback error', { follow_id: follow.id, err: String((e && e.message) || e) }); }
      // 友だちの流入経路を記録（CRM/セグメント用）＋スコア加点（広告経由の特定）
      try { friends.addScore(db, follow.tenant_id, follow.line_user_id, 3); } catch (e) { /* noop */ }
      try { friends.setSource(db, { tenantId: follow.tenant_id, lineUserId: follow.line_user_id, media: link && link.media, linkId: link && link.id }); }
      catch (e) { logger.error('friend setSource error', { err: String((e && e.message) || e) }); }
      try { friends.applyLinkTag(db, { tenantId: follow.tenant_id, lineUserId: follow.line_user_id, link }); }
      catch (e) { logger.error('link tag error', { err: String((e && e.message) || e) }); }
      // 流入経路（媒体）別のステップ配信に追加登録
      if (link && link.media) {
        try { steps.enrollFriend(db, { tenantId: follow.tenant_id, lineUserId: follow.line_user_id, media: link.media }); }
        catch (e) { logger.error('step enroll (media) error', { err: String((e && e.message) || e) }); }
      }
      logger.info('claim matched', { tenant_id: follow.tenant_id, follow_id: follow.id, method: result.method });
    }
    return res.send(renderClaimPage({ ok: true, message: '登録が完了しました。ありがとうございます！' }));
  });

  // =====================================================================
  // 認証
  // =====================================================================
  const auth = express.Router();
  auth.use(express.json());

  // 同意の控えをメールで送る（失敗しても登録・同意は成立）
  const sendTermsReceipt = (tenant, row) => Promise.resolve()
    .then(() => mailer.sendMail({ to: tenant.email, subject: '【Keiro】利用規約への同意の控え', text: terms.receiptText(tenant, row) }))
    .catch((e) => logger.error('terms receipt mail error', { tenant_id: tenant.id, err: String((e && e.message) || e) }));

  auth.get('/terms-summary', (req, res) => res.json(terms.publicInfo(req.query.course)));

  auth.post('/signup', authLimiter, (req, res) => {
    const { email, password, name, agree, course, terms_version: seenVersion } = req.body || {};
    if (!terms.isCourse(course)) return res.status(400).json({ error: 'お申し込みの内容を選んでください' });
    if (terms.isClosed(course)) return res.status(400).json({ error: 'この内容の新しいお申し込みは終了しました。画面を読み込み直してお選びください' });
    if (agree !== true || seenVersion !== terms.TERMS_VERSION) {
      return res.status(400).json({ error: '利用規約の内容を確認し、同意の欄にチェックを入れてください。チェックしても進めないときは、画面を読み込み直してください' });
    }
    if (!email || !password || String(password).length < 8) {
      return res.status(400).json({ error: 'メールアドレスと8文字以上のパスワードが必要です' });
    }
    // 登録と同意の記録は必ず一緒に残す（片方だけにしない）
    const { t, acceptance } = db.transaction(() => {
      const created = tenantmod.createTenant(db, { email, password, name });
      if (!created) return { t: null, acceptance: null };
      terms.setCourse(db, created.id, course);
      return { t: db.prepare('SELECT * FROM tenants WHERE id = ?').get(created.id), acceptance: terms.record(db, created, 'signup', course) };
    })();
    if (!t) return res.status(409).json({ error: 'このメールアドレスは既に登録されています' });
    sendTermsReceipt(t, acceptance);
    // 登録時パスコード（任意）: LINE構築客はここで30日プロを即適用
    let code_applied = false, code_error = null;
    const code = String((req.body || {}).code || '').trim();
    if (code && !terms.COURSES[course].hidden) { // 専用URLの申し込みにはパスコードを使わない
      const r = codes.redeemCode(db, t, code);
      if (r.ok) { code_applied = true; logger.info('signup code applied', { tenant_id: t.id, trial_days: r.trialDays }); }
      else code_error = r.error;
    }
    db.prepare('UPDATE tenants SET last_login_at = ?, pw_set_at = ? WHERE id = ?').run(Date.now(), Date.now(), t.id);
    authmod.setSessionCookie(res, authmod.signJwt({ sub: t.id, role: t.role }));
    logger.info('tenant signup', { tenant_id: t.id, code_applied });
    // 運営の事務グループへ「新規申込」を知らせる（担当スタッフ名つき・待たない・失敗しても登録は成立）
    require('./intakenotify').notifySignup({ name: t.name || name, email: t.email || email, course: terms.COURSES[course].name, codeApplied: code_applied, codeError: code_error }).catch(() => {});
    res.status(201).json({ ok: true, code_applied, code_error });
  });

  auth.post('/login', authLimiter, (req, res) => {
    const { email, password } = req.body || {};
    // マルチ店舗: 同一メールの店舗が複数ある場合は最初に作った店舗（本店）でログイン
    const cands = db.prepare('SELECT * FROM tenants WHERE email = ? ORDER BY created_at').all(String(email || '').toLowerCase());
    const t = cands.find((c) => authmod.verifyPassword(password || '', c.password_hash));
    if (!t) {
      return res.status(401).json({ error: 'メールアドレスまたはパスワードが違います' });
    }
    db.prepare('UPDATE tenants SET last_login_at = ? WHERE id = ?').run(Date.now(), t.id);
    authmod.setSessionCookie(res, authmod.signJwt({ sub: t.id, role: t.role }));
    res.json({ ok: true, role: t.role, stores: cands.length });
  });

  auth.post('/logout', (req, res) => { authmod.clearSessionCookie(res); res.json({ ok: true }); });

  // パスワードを忘れた場合（メールで再設定リンク送信）。ユーザー列挙防止のため常に200。
  auth.post('/forgot', authLimiter, (req, res) => {
    const email = String((req.body || {}).email || '').toLowerCase().trim();
    res.json({ ok: true }); // 先に応答（存在有無を漏らさない）
    if (!email) return;
    const t = db.prepare('SELECT * FROM tenants WHERE email = ?').get(email);
    if (!t) { logger.info('pwreset forgot: unknown email', {}); return; }
    const url = pwreset.makeResetUrl(t);
    mailer.sendMail({
      to: t.email,
      subject: '[Keiro] パスワード再設定のご案内',
      text: `Keiroをご利用いただきありがとうございます。\n\n以下のリンクから新しいパスワードを設定してください（有効期限：72時間）。\n${url}\n\n※このメールに心当たりがない場合は破棄してください。パスワードは変更されません。`,
    }).then((r) => {
      if (r && r.skipped) {
        // メール未設定環境では運営に通知（手動でリンクをお渡しできるように）
        logger.warn('pwreset mail skipped (RESEND未設定)', { tenant_id: t.id });
      }
    }).catch((e) => logger.error('pwreset mail error', { err: String((e && e.message) || e) }));
  });

  // 再設定リンクからの新パスワード設定
  auth.post('/reset', authLimiter, (req, res) => {
    const { token, password } = req.body || {};
    const t = pwreset.verifyResetToken(db, token);
    if (!t) return res.status(400).json({ error: 'リンクが無効か、期限切れです。もう一度発行してください。' });
    const r = pwreset.applyNewPassword(db, t.id, password);
    if (!r.ok) return res.status(400).json({ error: r.error });
    tenantmod.syncPasswordHashFrom(db, t.id); // マルチ店舗: 同一メールの全店舗に同期
    logger.info('password reset done', { tenant_id: t.id });
    authmod.setSessionCookie(res, authmod.signJwt({ sub: t.id, role: t.role })); // そのままログイン状態に
    res.json({ ok: true, role: t.role });
  });

  app.use('/auth', auth);

  // =====================================================================
  // テナントAPI（ログイン必須）
  // =====================================================================
  const api = express.Router();
  api.use(express.json({ limit: '8mb' })); // リッチメニュー画像(base64)を許容
  api.use(requireAuth);

  api.get('/me', (req, res) => {
    const st = billing.subscriptionState(db, req.tenant);
    const pi = billing.planInfo(req.tenant);
    res.json({
      id: req.tenant.id, email: req.tenant.email, name: req.tenant.name, role: req.tenant.role,
      plan: pi.key, plan_name: pi.name,
      limits: billing.planLimits(req.tenant),
      billing: { status: st.status, active: st.active, in_trial: st.inTrial, trial_ends_at: st.trialEndsAt },
      tutorial_seen_at: req.tenant.tutorial_seen_at || null,
      terms_required: terms.needsAcceptance(db, req.tenant),
    });
  });

  // 招待・店舗追加で作られた店舗の、初回ログイン時の同意
  api.post('/terms/accept', (req, res) => {
    const b = req.body || {};
    if (b.agree !== true || b.terms_version !== terms.TERMS_VERSION) {
      return res.status(400).json({ error: '画面を読み込み直して、利用規約をもう一度ご確認ください' });
    }
    if (!terms.isCourse(b.course)) return res.status(400).json({ error: 'お申し込みの内容を選んでください' });
    if (terms.isClosed(b.course)) return res.status(400).json({ error: 'この内容の新しいお申し込みは終了しました。画面を読み込み直してお選びください' });
    if (terms.needsAcceptance(db, req.tenant)) {
      const row = db.transaction(() => {
        terms.setCourse(db, req.tenant.id, b.course);
        return terms.record(db, req.tenant, 'app', b.course);
      })();
      sendTermsReceipt(req.tenant, row);
    }
    res.json({ ok: true });
  });

  // 使い方ツアーを見終えた（スキップ含む）。以後の自動表示を止める
  api.post('/tutorial/done', (req, res) => {
    db.prepare('UPDATE tenants SET tutorial_seen_at = ? WHERE id = ?').run(Date.now(), req.tenant.id);
    res.json({ ok: true });
  });

  api.get('/settings', (req, res) => {
    res.json(Object.assign(tenantmod.publicSettings(req.tenant), {
      coupon_page_url: req.tenant.public_token ? `${config.baseUrl}/p/${req.tenant.public_token}/coupon` : null,
      webhook_url: `${config.baseUrl}/webhook/${req.tenant.webhook_token}`,
      booking_hook_url: `${config.baseUrl}/hooks/${req.tenant.webhook_token}/booking`,
    }));
  });

  api.put('/settings', (req, res) => {
    tenantmod.updateTenantSettings(db, req.tenant.id, req.body || {});
    const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.tenant.id);
    res.json(Object.assign(tenantmod.publicSettings(t), {
      webhook_url: `${config.baseUrl}/webhook/${t.webhook_token}`,
      booking_hook_url: `${config.baseUrl}/hooks/${t.webhook_token}/booking`,
    }));
  });

  api.get('/links', (req, res) => {
    const rows = db.prepare(
      `SELECT l.*,
        (SELECT COUNT(*) FROM clicks c WHERE c.link_id = l.id AND keiro_human(c.ua, c.ip) = 1) AS clicks,
        (SELECT COUNT(*) FROM clicks c WHERE c.link_id = l.id) AS clicks_all,
        (SELECT COUNT(*) FROM follows f JOIN clicks c2 ON f.click_id = c2.id WHERE c2.link_id = l.id AND f.status='matched') AS follows
       FROM links l WHERE l.tenant_id = ? ORDER BY l.created_at DESC`
    ).all(req.tenant.id);
    res.json(rows.map((r) => ({ ...r, track_url: `${config.baseUrl}/c/${r.id}`, cvr: r.clicks ? r.follows / r.clicks : 0 })));
  });

  api.post('/links', (req, res) => {
    const b = req.body || {};
    if (!b.name || !b.oa_add_url) return res.status(400).json({ error: 'name と oa_add_url は必須です' });
    if (!/^(https?:\/\/|line:\/\/)/i.test(String(b.oa_add_url).trim())) return res.status(400).json({ error: '友だち追加URLは https:// で始まる形式で入力してください' });
    const limits = billing.planLimits(req.tenant);
    if (limits.maxLinks != null) {
      const n = db.prepare('SELECT COUNT(*) n FROM links WHERE tenant_id = ?').get(req.tenant.id).n;
      if (n >= limits.maxLinks) return res.status(403).json({ error: `ライトで作成できる計測リンクは${limits.maxLinks}本までです。月9,800円への変更をご検討ください。` });
    }
    const id = newId('lnk');
    db.prepare(
      `INSERT INTO links (id, tenant_id, name, oa_add_url, media, campaign, creative, add_tag, greeting_text, skip_question, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(id, req.tenant.id, String(b.name), String(b.oa_add_url),
      b.media ? String(b.media) : null, b.campaign ? String(b.campaign) : null, b.creative ? String(b.creative) : null, friends.cleanTag(b.add_tag), String(b.greeting_text || '').trim().slice(0, 2000) || null, b.skip_question ? 1 : 0, Date.now());
    res.status(201).json({ id, track_url: `${config.baseUrl}/c/${id}`, add_tag: friends.cleanTag(b.add_tag) });
  });

  // 計測リンクのQRコードPNG（チラシ・店頭POP用にその場で発行）
  api.get('/links/:id/qr.png', async (req, res) => {
    const link = db.prepare('SELECT id FROM links WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
    if (!link) return res.status(404).json({ error: 'not found' });
    const size = Math.min(2000, Math.max(128, parseInt(req.query.size, 10) || 600));
    try {
      const buf = await require('qrcode').toBuffer(`${config.baseUrl}/c/${link.id}`, { width: size, margin: 2 });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Content-Disposition', `inline; filename="keiro-qr-${link.id}.png"`);
      res.send(buf);
    } catch (e) {
      logger.error('qr generate error', { err: String((e && e.message) || e) });
      res.status(500).json({ error: 'QRコードの生成に失敗しました' });
    }
  });

  api.delete('/links/:id', (req, res) => {
    const link = db.prepare('SELECT * FROM links WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
    if (!link) return res.status(404).json({ error: 'not found' });
    try { res.json(deleteLinkCascade(db, req.params.id)); }
    catch (e) { logger.error('link delete failed', { err: String((e && e.message) || e) }); res.status(500).json({ error: '削除に失敗しました' }); }
  });

  api.get('/stats', (req, res) => {
    const tid = req.tenant.id;
    const one = (sql, ...a) => db.prepare(sql).get(tid, ...a).n;
    const clicks = one('SELECT COUNT(*) n FROM clicks WHERE tenant_id = ? AND keiro_human(ua, ip) = 1');
    const follows = one('SELECT COUNT(*) n FROM follows WHERE tenant_id = ?');
    const matched = one("SELECT COUNT(*) n FROM follows WHERE tenant_id = ? AND status='matched'");
    const pbOk = one('SELECT COUNT(*) n FROM postbacks WHERE tenant_id = ? AND ok = 1');
    const pbTotal = one('SELECT COUNT(*) n FROM postbacks WHERE tenant_id = ?');
    res.json({ clicks, follows, matched, match_rate: follows ? matched / follows : 0, postbacks_ok: pbOk, postbacks_total: pbTotal });
  });

  // LINE配信数の当月使用量と上限（無料プランは月200通）
  api.get('/line/quota', async (req, res) => {
    const settings = tenantmod.resolveSettings(req.tenant);
    const quota = await require('./line').getMessageQuota(settings.line.channelAccessToken);
    if (!quota) return res.json({ available: false });
    res.json({ available: true, used: quota.used, limit: quota.limit, remaining: quota.limit == null ? null : Math.max(0, quota.limit - quota.used) });
  });

  // LINE連携ウィザード用：接続状態（キー有効性＋Webhook受信）をまとめて返す
  api.get('/line/status', async (req, res) => {
    const settings = tenantmod.resolveSettings(req.tenant);
    const secretSet = !!settings.line.channelSecret;
    const tokenSet = !!settings.line.channelAccessToken;
    let tokenValid = false, botName = null, err = null;
    if (tokenSet) {
      const info = await getBotInfo(settings.line.channelAccessToken);
      tokenValid = !!info.ok;
      if (info.ok && info.info) botName = info.info.displayName || info.info.basicId || null;
      else err = (info.response && String(info.response).slice(0, 200)) || info.reason || `HTTP ${info.http_status}`;
    }
    const t = db.prepare('SELECT webhook_last_at FROM tenants WHERE id = ?').get(req.tenant.id);
    // つながったのが確かめられたら、毎朝の疎通チェックで付いた「失効」の印を外す（付けるのは毎朝のチェックだけ＝お知らせメールを止めない）
    if (tokenValid && req.tenant.line_token_error_at) db.prepare('UPDATE tenants SET line_token_error_at = NULL WHERE id = ?').run(req.tenant.id);
    let webhookEndpoint = null, webhookActive = null;
    if (tokenValid) {
      const w = await require('./line').getWebhookEndpoint(settings.line.channelAccessToken);
      if (w.ok) { webhookEndpoint = w.endpoint || ''; webhookActive = w.active; }
    }
    res.json({
      channel_id: req.tenant.line_channel_id || null,
      token_auto: !!req.tenant.line_token_auto,
      token_expires_at: req.tenant.line_token_expires_at || null,
      webhook_endpoint: webhookEndpoint,
      webhook_points_here: webhookEndpoint === null ? null : linetoken.isOwnWebhook(webhookEndpoint, req.tenant),
      webhook_active: webhookActive,
      secret_set: secretSet,
      token_set: tokenSet,
      token_valid: tokenValid,
      bot_name: botName,
      error: tokenValid ? null : err,
      webhook_received: !!(t && t.webhook_last_at),
      webhook_last_at: (t && t.webhook_last_at) || null,
      webhook_url: `${config.baseUrl}/webhook/${req.tenant.webhook_token}`,
    });
  });

  // Channel ID ＋ Channel secret だけで接続（トークンはKeiroが発行・自動更新）。長期トークンを持っている店は貼ってもよい
  api.post('/line/connect', async (req, res) => {
    const b = req.body || {};
    try {
      const r = await linetoken.connect(db, req.tenant, { channelId: b.channel_id, channelSecret: b.channel_secret, accessToken: b.channel_access_token, by: 'tenant' });
      if (!r.ok) return res.status(400).json(r);
      if (req.tenant.line_channel_access_token && config.operator.email) {
        mailer.sendMail({
          to: config.operator.email,
          subject: `[Keiro] LINE接続情報が再設定されました: ${req.tenant.name || req.tenant.email}`,
          text: `テナント: ${req.tenant.name || ''}（${req.tenant.email}）がLINEにつなぎ直しました（${r.mode === 'auto' ? 'Channel ID＋Channel secret・自動更新' : '長期トークン'}／${r.bot_name || ''} ${r.basic_id || ''}）。\nご本人による再接続であれば問題ありません。`,
        }).catch(() => {});
      }
      res.json(r);
    } catch (e) {
      logger.error('line connect error', { tenant_id: req.tenant.id, err: String((e && e.message) || e) });
      res.status(500).json({ ok: false, error: '接続できませんでした' });
    }
  });
  // Webhookの送り先をこの店のKeiroのURLに切り替える（前の値は保存して戻せるようにする）。画面で確認してから呼ぶ
  api.post('/line/webhook-switch', async (req, res) => {
    const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.tenant.id);
    const r = await linetoken.switchWebhook(db, fresh, `${config.baseUrl}/webhook/${fresh.webhook_token}`, { by: 'tenant' });
    res.status(r.ok ? 200 : 400).json(r);
  });

  api.get('/follows', (req, res) => {
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
    const rows = db.prepare(
      `SELECT f.id, f.line_user_id, f.status, f.match_method, f.created_at, f.matched_at, l.name AS link_name
       FROM follows f LEFT JOIN clicks c ON f.click_id = c.id LEFT JOIN links l ON c.link_id = l.id
       WHERE f.tenant_id = ? ORDER BY f.created_at DESC LIMIT ?`
    ).all(req.tenant.id, limit);
    res.json(rows.map((r) => ({ ...r, line_user_id_short: r.line_user_id ? r.line_user_id.slice(0, 8) + '…' : null, line_user_id: undefined })));
  });

  // ---- 課金（テナント） ----
  api.get('/billing/status', async (req, res) => {
    const st = billing.subscriptionState(db, req.tenant);
    const pi = billing.planInfo(req.tenant);
    // 決済リンクの選択:
    //  試用中（カード先行登録）→ 繰り延べリンク: ライト14日後 / プロ＋パスコード適用(LINE構築客)30日後 / プロ通常14日後
    //  期限切れ・未契約（今すぐ課金が正しい）→ 当日課金リンク: ライト当日 / プロ当日
    //  2026-12 からのお申し込み（course あり）→ 初めての支払いは種類ごとのリンク。30日無料は最初の1回だけなので、
    //  一度でも契約があれば（解約後の再開など）当日課金リンクにする
    let linkUrl;
    const course = terms.isCourse(req.tenant.course) ? req.tenant.course : null;
    const firstPayment = !billing.latestSubscription(db, req.tenant.id);
    if (course) {
      linkUrl = (course === 'build' && firstPayment) ? config.univapay.linkUrlBuild
        // 最初からKeiro・無料期間中・初めての支払い → 14日後に初回の請求（30日のパスコードつきは30日後）。
        // 無料期間が終わったあと・解約後の再開・店舗の追加は当日課金。リンク未設定なら当日課金のまま
        : (course === 'keiro' && firstPayment && st.inTrial && codes.keiroFreeDays(db, req.tenant) === 30 && config.univapay.linkUrlPro30) ? config.univapay.linkUrlPro30
        : (course === 'keiro' && firstPayment && st.inTrial && config.univapay.linkUrlPro) ? config.univapay.linkUrlPro
        : (course === 'light' && pi.key === 'light') ? config.univapay.linkUrlLightNow
        : config.univapay.linkUrlProNow;
    } else if (st.inTrial) {
      if (pi.key === 'light') linkUrl = config.univapay.linkUrlLight;
      else if (req.tenant.code_redeemed && config.univapay.linkUrlPro30) linkUrl = config.univapay.linkUrlPro30;
      else linkUrl = config.univapay.linkUrlPro;
    } else {
      linkUrl = pi.key === 'light'
        ? (config.univapay.linkUrlLightNow || config.univapay.linkUrlLight)
        : (config.univapay.linkUrlProNow || config.univapay.linkUrlPro);
    }
    // 永年無料（社内・特別付与）: 無料期間の残りが極端に長ければカード登録不要の永年扱い。
    // 閾値は約8年（3000日）。10年(3650日)コードの適用直後に境界割れで永年判定を外さないため。
    const permanent = st.inTrial && (st.trialEndsAt - Date.now()) > 3000 * 24 * 3600 * 1000;
    // 決済画面のメールアドレス欄に、登録メールアドレスを最初から入れたURLにする（Webhookはメールでお店を見分けるため）。
    // 調べられないときは、もとのリンクのまま返す（決済は止めない）。記録にメールとURLのパラメータは出さない
    let checkout = { url: linkUrl || null, emailPrefilled: false };
    if (linkUrl) {
      try {
        checkout = await require('./checkoutUrl').buildCheckoutUrl(linkUrl, req.tenant.email, { warn: (m, x) => logger.warn(m, x) });
      } catch (e) { logger.warn('checkout link: 事前入力のURLを作れませんでした', { err: String((e && e.name) || 'error') }); }
    }
    res.json({
      status: st.status, active: st.active, in_trial: st.inTrial, trial_ends_at: st.trialEndsAt,
      permanent, course, first_payment: firstPayment, cancel_remaining: cancel.remainingPayments(db, req.tenant),
      cancel_pending: !!req.tenant.cancel_pending_at, canceled: !!st.subscription && st.subscription.status === 'canceled', paid_until: req.tenant.paid_until || null,
      plan_key: pi.key,
      plan: { name: pi.name, amount: pi.amount, currency: config.univapay.currency, interval: 'month' },
      code_redeemed: !!req.tenant.code_redeemed,
      card_registered: !!billing.latestSubscription(db, req.tenant.id), // Webhook受信済み=カード登録済み
      univapay: { checkout_enabled: !!linkUrl, link_url: checkout.url || null, email_prefilled: checkout.emailPrefilled },
    });
  });

  // ログイン中ユーザー自身のパスワード変更（現在のパスワード必須）
  api.put('/me/password', (req, res) => {
    const { current_password, new_password } = req.body || {};
    if (!authmod.verifyPassword(current_password || '', req.tenant.password_hash)) {
      return res.status(400).json({ error: '現在のパスワードが違います' });
    }
    const r = pwreset.applyNewPassword(db, req.tenant.id, new_password);
    if (!r.ok) return res.status(400).json({ error: r.error });
    tenantmod.syncPasswordHashFrom(db, req.tenant.id); // マルチ店舗: 同一メールの全店舗に同期
    logger.info('password changed', { tenant_id: req.tenant.id });
    res.json({ ok: true });
  });

  // ---- マルチ店舗（同一オーナーの店舗一覧・切替・追加） ----
  // 認可は「メール＋パスワードハッシュの一致」。2店舗目以降はログイン画面からは作れず、
  // ここ（ログイン済みセッション内）からのみ追加できる。
  const MAX_STORES_PER_OWNER = 10;

  function myStores(t) {
    return db.prepare(
      "SELECT id, name, plan, status, created_at FROM tenants WHERE email = ? AND password_hash = ? AND role = 'tenant' ORDER BY created_at"
    ).all(t.email, t.password_hash);
  }

  api.get('/my-stores', (req, res) => {
    res.json(myStores(req.tenant).map((s) => ({ ...s, current: s.id === req.tenant.id })));
  });

  api.post('/switch-store', (req, res) => {
    const targetId = String((req.body || {}).tenant_id || '');
    const target = db.prepare('SELECT * FROM tenants WHERE id = ?').get(targetId);
    // 同一オーナー（メール＋ハッシュ一致）以外への切替は404扱いで存在も漏らさない
    if (!target || target.role !== 'tenant' || target.email !== req.tenant.email || target.password_hash !== req.tenant.password_hash) {
      return res.status(404).json({ error: '店舗が見つかりません' });
    }
    db.prepare('UPDATE tenants SET last_login_at = ? WHERE id = ?').run(Date.now(), target.id);
    authmod.setSessionCookie(res, authmod.signJwt({ sub: target.id, role: target.role }));
    logger.info('store switched', { from: req.tenant.id, to: target.id });
    res.json({ ok: true, id: target.id, name: target.name });
  });

  api.post('/stores', (req, res) => {
    if (req.tenant.role !== 'tenant') return res.status(403).json({ error: '店舗アカウントからのみ追加できます' });
    const name = String((req.body || {}).name || '').trim().slice(0, 100);
    if (!name) return res.status(400).json({ error: '店舗名を入力してください' });
    const count = myStores(req.tenant).length;
    if (count >= MAX_STORES_PER_OWNER) return res.status(400).json({ error: `店舗数の上限（${MAX_STORES_PER_OWNER}店舗）に達しています。運営までご相談ください。` });
    const t = tenantmod.createStore(db, req.tenant, name);
    terms.setCourse(db, t.id, 'keiro', Date.now(), { free: false }); // 店舗の追加は最初からKeiro。無料期間は付けない（規約 第4条：無料期間は最初の1回だけ）
    logger.info('store created', { owner: req.tenant.id, new_tenant: t.id, name });
    res.status(201).json({ ok: true, id: t.id, name: t.name });
  });

  // ---- 通知先LINE（自分）の設定: 友だち行のIDで指定（一覧APIはline_user_idを伏せているため） ----
  api.post('/settings/owner-line', (req, res) => {
    const fid = String((req.body || {}).friend_id || '');
    const f = db.prepare('SELECT line_user_id, display_name FROM friends WHERE id = ? AND tenant_id = ?').get(fid, req.tenant.id);
    if (!f || !f.line_user_id) return res.status(404).json({ error: '友だちが見つかりません' });
    tenantmod.updateTenantSettings(db, req.tenant.id, { owner_line_user_id: f.line_user_id });
    logger.info('owner line set', { tenant_id: req.tenant.id });
    res.json({ ok: true, display_name: f.display_name || null });
  });

  // ---- 一斉配信のテスト送信（自分のLINEにだけ送って見え方を確認） ----
  api.post('/broadcasts/test', async (req, res) => {
    const text = String((req.body || {}).text || '').trim();
    const imageUrl = String((req.body || {}).image_url || '').trim() || null;
    if (!text) return res.status(400).json({ error: '本文を入力してください' });
    const owner = req.tenant.owner_line_user_id;
    if (!owner) return res.status(400).json({ error: 'owner_not_set' }); // フロントで設定ピッカーを開く
    const settings = tenantmod.resolveSettings(req.tenant);
    if (!settings.line.channelAccessToken) return res.status(400).json({ error: 'LINEのアクセストークンが未設定です' });
    const fr = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(req.tenant.id, owner);
    const rendered = templating.renderMessage(text, { tenantId: req.tenant.id, lineUserId: owner, displayName: (fr && fr.display_name) || 'お客様', db });
    const msgs = buildTextImageMessages(rendered, imageUrl);
    msgs.push({ type: 'text', text: '↑ テスト送信です（お客さまには届いていません）🧪' });
    const r = await pushMessages(settings.line.channelAccessToken, owner, msgs);
    if (!r.ok) return res.status(400).json({ error: 'テスト送信に失敗しました（自分がこのLINEを友だち追加済みかご確認ください）', detail: r.response });
    logger.info('broadcast test sent', { tenant_id: req.tenant.id });
    res.json({ ok: true });
  });

  // ---- お客さま体験プレビュー（新規のお客さまにどう見えるかをアプリ内で疑似体験） ----
  api.get('/preview/experience', (req, res) => {
    res.json(preview.buildExperience(db, req.tenant));
  });

  // キーワードを送ったらどうなるか（実際の一致ロジックで判定・送信はしない）
  api.post('/preview/reply', (req, res) => {
    const text = String((req.body || {}).text || '').trim().slice(0, 300);
    if (!text) return res.status(400).json({ error: 'テキストを入力してください' });
    const vcard = stampcard.findVisitCard(db, req.tenant.id, text);
    if (vcard) {
      const sample = `ご来店ありがとうございます。来店ポイントを1つお付けしました。\n\n今のポイント：1 / ${vcard.required_stamps}\nあと${vcard.required_stamps - 1}回で${vcard.reward_text}\n\n▼ 来店カードを見る\n{card}`;
      return res.json({ type: 'visit', text: preview.renderPreviewText(req.tenant.id, sample, db) });
    }
    const kwFlow = identify.getKeywordFlow(db, req.tenant.id, text);
    if (kwFlow) {
      const choices = db.prepare('SELECT label, tag, reply_text FROM bot_choices WHERE flow_id = ? ORDER BY sort').all(kwFlow.id)
        .map((c) => ({ label: c.label, tag: c.tag || null, reply_text: c.reply_text ? preview.renderPreviewText(req.tenant.id, c.reply_text, db) : null }));
      return res.json({ type: 'bot', question: kwFlow.question_text, choices });
    }
    const reply = autoreply.findReply(db, req.tenant.id, text, 'Upreview-sample');
    if (reply) return res.json({ type: 'text', text: preview.renderPreviewText(req.tenant.id, reply, db) });
    res.json({ type: 'none', text: '（自動返信は設定されていません。この場合、お客さまへの返事は受信箱からの手動返信になります）' });
  });

  // ---- リッチメニュー: ボタン別タップ数（稼働中メニュー・直近30日） ----
  api.get('/richmenu/taps', (req, res) => {
    const since = Date.now() - 30 * 86400000;
    const menus = db.prepare("SELECT id, name, config_json FROM rich_menus WHERE tenant_id=? AND status='active' ORDER BY created_at DESC").all(req.tenant.id);
    res.json(menus.map((m) => {
      const cells = (JSON.parse(m.config_json || '{}').cells || []).filter((c) => c && (c.action_value || '').trim());
      return {
        id: m.id, name: m.name,
        cells: cells.map((c) => {
          let taps = 0;
          if (c.track_url_id) {
            taps = db.prepare('SELECT COUNT(*) n FROM url_clicks WHERE url_id=? AND created_at>=?').get(c.track_url_id, since).n;
          } else if (c.action_type === 'message') {
            taps = db.prepare('SELECT COUNT(*) n FROM richmenu_taps WHERE menu_id=? AND cell_label=? AND created_at>=?')
              .get(m.id, String(c.label || c.action_value).slice(0, 40), since).n;
          } else taps = null; // 計測対象外（tel:等）
          return { label: c.label || c.action_value, type: c.action_type === 'message' ? 'message' : 'uri', taps };
        }),
      };
    }));
  });

  // ---- 解約申請（アプリ内から）: サポートの対応キュー＋運営メールに乗せる ----
  api.post('/cancel-request', async (req, res) => {
    const reason = String((req.body || {}).reason || '').trim().slice(0, 1000);
    // 2026-12 からのお申し込みは、課金の停止まで自動（運営の作業なし）
    if (terms.isCourse(req.tenant.course)) {
      if (!cancel.liveSubs(db, req.tenant.id).length) return res.status(400).json({ error: '止めるお支払いはありません。このまま何もしなければ、料金はかかりません。' });
      const remaining = cancel.remainingPayments(db, req.tenant);
      const state = await cancel.request(db, req.tenant.id);
      const message = state === 'done' ? '解約の手続きが完了しました。今後、月額のお支払いはありません。'
        : remaining ? `解約を受け付けました。最低ご利用期間（6か月）があるため、あと${remaining}回のお支払いのあとに自動で終わります。それまでは、これまでどおりお使いいただけます。`
        : '解約を受け付けました。お支払いを止める手続きを進めています。完了したらメールでお知らせします。';
      support.saveMessage(db, { tenantId: req.tenant.id, sender: 'tenant', text: `【解約申請】${reason ? `理由: ${reason}` : '（理由の記載なし）'}` });
      support.saveMessage(db, { tenantId: req.tenant.id, sender: 'system', text: message });
      mailer.sendMail({
        to: config.operator.email,
        subject: `[Keiro] 解約申請（自動で処理します）: ${req.tenant.name || req.tenant.email}`,
        text: `${req.tenant.name || ''}（${req.tenant.email}）\n理由: ${reason || '（記載なし）'}\n\nお客様への案内: ${message}\n\n作業は要りません。止められなかったときだけ、別のメールでお知らせします。`,
      }).catch((e) => logger.error('cancel request mail error', { err: String((e && e.message) || e) }));
      return res.json({ ok: true, message });
    }
    db.prepare('UPDATE tenants SET cancel_requested_at = ? WHERE id = ?').run(Date.now(), req.tenant.id);
    support.saveMessage(db, {
      tenantId: req.tenant.id, sender: 'tenant', escalated: true,
      text: `【解約申請】${reason ? `理由: ${reason}` : '（理由の記載なし）'}`,
    });
    support.saveMessage(db, {
      tenantId: req.tenant.id, sender: 'system',
      text: '解約のお申し出を受け付けました。担当者から手続きのご案内をこの欄とメールにお送りします。無料期間中の解約なら、月額はかかりません。',
    });
    if (config.operator.email) {
      mailer.sendMail({
        to: config.operator.email,
        subject: `[Keiro] ⚠️ 解約申請: ${req.tenant.name || req.tenant.email}`,
        text: `院: ${req.tenant.name || ''}（${req.tenant.email}）\nプラン: ${req.tenant.plan === 'light' ? 'ライト（月4,980円）' : '月9,800円'}\n理由: ${reason || '（記載なし）'}\n\n運営管理画面のサポート欄から連絡してください: ${config.baseUrl}/operator`,
      }).catch((e) => logger.error('cancel request mail error', { err: String((e && e.message) || e) }));
    }
    logger.info('cancel requested', { tenant_id: req.tenant.id });
    res.json({ ok: true });
  });

  // 解約の予定を取り消す（課金を止める前だけ）
  api.post('/cancel-withdraw', (req, res) => {
    if (!cancel.withdraw(db, req.tenant.id)) return res.status(400).json({ error: '取り消せる解約の予定がありません' });
    support.saveMessage(db, { tenantId: req.tenant.id, sender: 'system', text: '解約の予定を取り消しました。これまでどおりご利用いただけます。' });
    res.json({ ok: true });
  });

  // ---- サポートチャット（AIが回答→解決しなければ運営へ） ----
  api.get('/support', (req, res) => {
    const messages = support.listForTenant(db, req.tenant.id);
    support.markReadByTenant(db, req.tenant.id);
    res.json({ messages, ai_enabled: aisetup.enabled() });
  });

  api.post('/support', async (req, res) => {
    const text = String((req.body || {}).text || '').trim().slice(0, 2000);
    if (!text) return res.status(400).json({ error: '質問を入力してください' });
    const q = support.saveMessage(db, { tenantId: req.tenant.id, sender: 'tenant', text });
    const out = [q];
    if (!aisetup.enabled()) {
      out.push(support.saveMessage(db, { tenantId: req.tenant.id, sender: 'system', text: 'ただいまAI回答は準備中です。「運営に問い合わせる」からご連絡いただければ、担当者がお答えします。' }));
      return res.json({ messages: out, confident: false });
    }
    if (!aiQuotaOk(req.tenant.id, 'support', 30)) {
      out.push(support.saveMessage(db, { tenantId: req.tenant.id, sender: 'system', text: '本日のAI回答の上限に達しました。お急ぎの場合は「運営に問い合わせる」からご連絡ください。' }));
      return res.json({ messages: out, confident: false });
    }
    const history = support.listForTenant(db, req.tenant.id, 10);
    const r = await aisetup.supportReply(db, req.tenant, history);
    if (r.error) {
      out.push(support.saveMessage(db, { tenantId: req.tenant.id, sender: 'system', text: r.error }));
      return res.json({ messages: out, confident: false });
    }
    out.push(support.saveMessage(db, { tenantId: req.tenant.id, sender: 'ai', text: r.answer }));
    logger.info('support ai replied', { tenant_id: req.tenant.id, confident: r.confident });
    res.json({ messages: out, confident: r.confident });
  });

  // 運営へエスカレーション（それまでの会話ごと運営の対応キューへ・メール通知）
  api.post('/support/escalate', (req, res) => {
    const text = String((req.body || {}).text || '').trim().slice(0, 2000);
    const out = [];
    out.push(support.saveMessage(db, {
      tenantId: req.tenant.id, sender: 'tenant', escalated: true,
      text: text || '（上記の内容について、運営の担当者に確認をお願いします）',
    }));
    out.push(support.saveMessage(db, {
      tenantId: req.tenant.id, sender: 'system',
      text: '✉️ 運営に送信しました。担当者の返信がこの欄に届きます（メールでもお知らせします）。',
    }));
    // 運営へメール通知（失敗しても本処理は成功扱い）
    const recent = support.listForTenant(db, req.tenant.id, 8)
      .map((m) => `${m.sender === 'tenant' ? '院' : m.sender === 'operator' ? '運営' : 'AI'}: ${m.text}`).join('\n');
    if (config.operator.email) {
      mailer.sendMail({
        to: config.operator.email,
        subject: `[Keiro] サポート問い合わせ: ${req.tenant.name || req.tenant.email}`,
        text: `院: ${req.tenant.name || ''}（${req.tenant.email}）\nプラン: ${req.tenant.plan === 'light' ? 'ライト（月4,980円）' : '月9,800円'}\n\n--- 直近の会話 ---\n${recent}\n\n返信は運営管理画面のサポート欄から: ${config.baseUrl}/operator`,
      }).catch((e) => logger.error('support escalate mail error', { err: String((e && e.message) || e) }));
    }
    logger.info('support escalated', { tenant_id: req.tenant.id });
    res.json({ messages: out });
  });

  // パスコード（アクセスコード）適用: 無料期間＋プランを付与
  api.post('/redeem-code', codeLimiter, (req, res) => {
    const r = codes.redeemCode(db, req.tenant, (req.body || {}).code);
    if (!r.ok) return res.status(400).json({ error: r.error });
    logger.info('access code redeemed', { tenant_id: req.tenant.id, plan: r.plan, trial_days: r.trialDays });
    const t = db.prepare('SELECT * FROM tenants WHERE id = ?').get(req.tenant.id);
    const st = billing.subscriptionState(db, t);
    const pi = billing.planInfo(t);
    res.json({ ok: true, plan_key: pi.key, plan_name: pi.name, trial_ends_at: st.trialEndsAt });
  });

  api.post('/billing/cancel', async (req, res) => {
    if (terms.isCourse(req.tenant.course)) return res.status(400).json({ error: '解約は、画面の「解約をご希望の方はこちら」からお申し込みください' });
    const sub = billing.latestSubscription(db, req.tenant.id);
    if (!sub || !sub.univapay_subscription_id) return res.status(404).json({ error: 'サブスクリプションがありません' });
    // UnivaPay側の解約が成功したことを確認してからDBを解約にする。
    // 失敗（認証切れ/通信断/404）で「解約済み」にすると、実際は課金が続く事故になるため。
    if (univapay.enabled()) {
      const r = await univapay.cancelSubscription(sub.univapay_subscription_id);
      // 既に解約済み(404)は成功扱い。それ以外の失敗はエラーを返し、DBは変更しない。
      if (!r.ok && r.status !== 404) {
        logger.error('billing cancel failed at univapay', { tenant_id: req.tenant.id, status: r.status });
        return res.status(502).json({ error: '解約処理に失敗しました。お手数ですが時間をおいて再度お試しいただくか、サポートへご連絡ください。' });
      }
    }
    billing.upsertSubscription(db, { tenantId: req.tenant.id, univapaySubId: sub.univapay_subscription_id, status: 'canceled' });
    billing.syncTenantStatus(db, req.tenant.id);
    res.json({ ok: true });
  });

  // ---- ステップ配信（テナント） ----
  api.get('/steps', (req, res) => res.json(steps.listCampaigns(db, req.tenant.id)));

  api.post('/steps', (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: 'シナリオ名は必須です' });
    const limits = billing.planLimits(req.tenant);
    if (limits.maxStepCampaigns != null) {
      const n = db.prepare('SELECT COUNT(*) n FROM step_campaigns WHERE tenant_id = ?').get(req.tenant.id).n;
      if (n >= limits.maxStepCampaigns) return res.status(403).json({ error: `ライトで作成できるステップ配信シナリオは${limits.maxStepCampaigns}件までです。月9,800円への変更をご検討ください。` });
    }
    res.status(201).json(steps.createCampaign(db, req.tenant.id, { name: b.name, media: b.media, audienceTag: b.audience_tag, active: b.active }));
  });

  api.get('/steps/:id', (req, res) => {
    const c = steps.getCampaign(db, req.tenant.id, req.params.id);
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });

  api.put('/steps/:id', (req, res) => {
    const c = steps.updateCampaign(db, req.tenant.id, req.params.id, req.body || {});
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });

  api.put('/steps/:id/messages', (req, res) => {
    const c = steps.setSteps(db, req.tenant.id, req.params.id, (req.body && req.body.steps) || []);
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });

  api.delete('/steps/:id', (req, res) => res.json(steps.deleteCampaign(db, req.tenant.id, req.params.id)));

  // ---- 会話ボット：自己申告フロー（新規/通院中の自動分岐） ----
  // プロプラン限定機能（契約書 別紙「プラン別 機能一覧」）
  const requirePro = (feature) => (req, res, next) => {
    const limits = billing.planLimits(req.tenant);
    if (!limits[feature]) return res.status(403).json({ error: 'この機能はライト（月4,980円）では使えません。変更は運営までご連絡ください。', pro_only: true });
    next();
  };

  // ---- 空き枠おしらせ配信（予約システムの空き枠フィード連動・プロ） ----
  api.get('/vacancy', requirePro('vacancy'), (req, res) => {
    const s = vacancy.getSettings(db, req.tenant.id);
    const recent = db.prepare('SELECT ok, detail, created_at FROM vacancy_sends WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 5').all(req.tenant.id);
    res.json({ settings: s, recent, default_template: vacancy.DEFAULT_TEMPLATE });
  });
  api.put('/vacancy', requirePro('vacancy'), (req, res) => {
    const r = vacancy.saveSettings(db, req.tenant.id, req.body || {});
    if (r.error) return res.status(400).json(r);
    logger.info('vacancy settings saved', { tenant_id: req.tenant.id, enabled: r.enabled });
    res.json(r);
  });
  // いま配信するとどう見えるか（送信はしない）
  api.get('/vacancy/preview', requirePro('vacancy'), async (req, res) => {
    const s = vacancy.getSettings(db, req.tenant.id);
    if (!s.feed_url) return res.status(400).json({ error: '先にフィードURLを設定してください' });
    try {
      const feed = await vacancy.fetchFeed(s.feed_url);
      const msg = vacancy.renderMessage(s, feed);
      res.json({ empty: msg.empty, text: msg.text, suppress_reason: vacancy.suppressReason(db, s, Date.now()) });
    } catch (e) {
      res.status(400).json({ error: String((e && e.message) || e) });
    }
  });
  // 自分のLINEに試し送り（お客さまには送らない）
  api.post('/vacancy/test', requirePro('vacancy'), async (req, res) => {
    const s = vacancy.getSettings(db, req.tenant.id);
    if (!s.feed_url) return res.status(400).json({ error: '先にフィードURLを設定してください' });
    const owner = req.tenant.owner_line_user_id;
    if (!owner) return res.status(400).json({ error: 'owner_not_set' });
    try {
      const feed = await vacancy.fetchFeed(s.feed_url);
      const msg = vacancy.renderMessage(s, feed);
      if (msg.empty) return res.status(400).json({ error: '今日も明日も空きが無いため、この時点では配信されません（試し送りも省略しました）' });
      const settings = tenantmod.resolveSettings(req.tenant);
      const fr = db.prepare('SELECT display_name FROM friends WHERE tenant_id=? AND line_user_id=?').get(req.tenant.id, owner);
      const rendered = templating.renderMessage(msg.text, { tenantId: req.tenant.id, lineUserId: owner, displayName: (fr && fr.display_name) || 'お客様', db });
      const r = await pushMessages(settings.line.channelAccessToken, owner, [
        { type: 'text', text: rendered },
        { type: 'text', text: '↑ 空き枠おしらせのテスト送信です（お客さまには届いていません）🧪' },
      ]);
      if (!r.ok) return res.status(400).json({ error: 'テスト送信に失敗しました', detail: r.response });
      res.json({ ok: true });
    } catch (e) {
      res.status(400).json({ error: String((e && e.message) || e) });
    }
  });


  api.get('/bot-flows', (req, res) => res.json(identify.listFlows(db, req.tenant.id)));

  api.post('/bot-flows', requirePro('bot'), (req, res) => {
    const b = req.body || {};
    res.status(201).json(identify.createFlow(db, req.tenant.id, {
      name: b.name, triggerType: b.trigger_type, triggerKeyword: b.trigger_keyword,
      questionText: b.question_text, active: b.active,
      messageType: b.message_type, altText: b.alt_text, imageUrl: b.image_url,
    }));
  });

  api.get('/bot-flows/:id', (req, res) => {
    const f = identify.getFlow(db, req.tenant.id, req.params.id);
    if (!f) return res.status(404).json({ error: 'not found' });
    res.json(f);
  });

  api.put('/bot-flows/:id', requirePro('bot'), (req, res) => {
    const b = req.body || {};
    const f = identify.updateFlow(db, req.tenant.id, req.params.id, {
      ...(b.name !== undefined ? { name: b.name } : {}),
      ...(b.question_text !== undefined ? { questionText: b.question_text } : {}),
      ...(b.trigger_type !== undefined ? { triggerType: b.trigger_type } : {}),
      ...(b.trigger_keyword !== undefined ? { triggerKeyword: b.trigger_keyword } : {}),
      ...(b.active !== undefined ? { active: b.active } : {}),
      ...(b.new_only !== undefined ? { newOnly: b.new_only } : {}),
      ...(b.message_type !== undefined ? { messageType: b.message_type } : {}),
      ...(b.alt_text !== undefined ? { altText: b.alt_text } : {}),
      ...(b.image_url !== undefined ? { imageUrl: b.image_url } : {}),
    });
    if (!f) return res.status(404).json({ error: 'not found' });
    res.json(f);
  });

  api.put('/bot-flows/:id/choices', requirePro('bot'), (req, res) => {
    const f = identify.setChoices(db, req.tenant.id, req.params.id, (req.body && req.body.choices) || []);
    if (!f) return res.status(404).json({ error: 'not found' });
    res.json(f);
  });

  // カルーセルのカラム設定（返り値: 一時ID→本ID のマップ。フロントは choices の column_id をこれで貼替）
  api.put('/bot-flows/:id/columns', requirePro('bot'), (req, res) => {
    const idMap = identify.setColumns(db, req.tenant.id, req.params.id, (req.body && req.body.columns) || []);
    if (idMap === null) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, id_map: idMap });
  });

  api.delete('/bot-flows/:id', (req, res) => res.json(identify.deleteFlow(db, req.tenant.id, req.params.id)));

  // 治療院向け「初めて/通院中」フローを一括生成（初期セット）
  api.post('/bot-flows/seed-seitai', requirePro('bot'), (req, res) => {
    res.status(201).json(identify.seedSeitaiIdentify(db, req.tenant.id, { force: !!(req.body && req.body.force) }));
  });

  // ---- 診断（体質チェックなど・プロ）：質問・選択肢・タイプ・結果の文をお店ごとに設定 ----
  // 消す操作は作らない（止めるだけ）。答えの記録は残す。
  const diagBody = (b) => ({
    ...(b.name !== undefined ? { name: b.name } : {}),
    ...(b.trigger_keyword !== undefined ? { triggerKeyword: b.trigger_keyword } : {}),
    ...(b.send_on_follow !== undefined ? { sendOnFollow: !!b.send_on_follow } : {}),
    ...(b.active !== undefined ? { active: !!b.active } : {}),
    ...(b.config !== undefined ? { config: b.config } : {}),
  });
  api.get('/diagnoses', (req, res) => res.json(diagnosis.listQuizzes(db, req.tenant.id)));
  api.get('/diagnoses/sample', (req, res) => res.json(diagnosis.sampleTaishitsuConfig()));
  api.post('/diagnoses', requirePro('bot'), (req, res) => {
    const b = req.body || {};
    const q = diagnosis.createQuiz(db, req.tenant.id, { ...diagBody(b), config: b.config || diagnosis.sampleTaishitsuConfig() });
    if (q && q.error) return res.status(400).json(q);
    res.status(201).json(q);
  });
  api.get('/diagnoses/:id', (req, res) => {
    const q = diagnosis.getQuiz(db, req.tenant.id, req.params.id);
    if (!q) return res.status(404).json({ error: 'not found' });
    res.json(q);
  });
  api.put('/diagnoses/:id', requirePro('bot'), (req, res) => {
    const q = diagnosis.updateQuiz(db, req.tenant.id, req.params.id, diagBody(req.body || {}));
    if (!q) return res.status(404).json({ error: 'not found' });
    if (q.error) return res.status(400).json(q);
    res.json(q);
  });

  // ---- 友だち管理（テナント） ----
  api.get('/friends', (req, res) => {
    res.json({
      counts: friends.counts(db, req.tenant.id),
      friends: friends.listFriends(db, req.tenant.id, { media: req.query.media, status: req.query.status, tag: req.query.tag, limit: req.query.limit }),
    });
  });
  api.put('/friends/:id/tags', (req, res) => {
    const n = friends.setTags(db, req.tenant.id, req.params.id, (req.body && req.body.tags) || '');
    if (!n) return res.status(404).json({ error: 'not found' });
    const f = db.prepare('SELECT line_user_id FROM friends WHERE id = ?').get(req.params.id);
    if (f) richmenu.applyMenuForUser(db, req.tenant, f.line_user_id).catch(() => {});
    res.json({ ok: true });
  });
  api.put('/friends/:id/birthday', (req, res) => {
    const r = birthday.setBirthday(db, req.tenant.id, req.params.id, (req.body && req.body.birthday) || null);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  api.put('/friends/:id/memo', (req, res) => {
    const n = friends.setMemo(db, req.tenant.id, req.params.id, (req.body || {}).memo);
    if (!n) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  });
  api.put('/friends/:id/fields', (req, res) => {
    const n = friends.setFields(db, req.tenant.id, req.params.id, (req.body || {}).fields);
    if (!n) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true });
  });
  api.get('/friends/export.csv', requirePro('csvExport'), (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="friends.csv"');
    res.send(friends.exportCsv(db, req.tenant.id));
  });
  api.post('/friends/:id/message', async (req, res) => {
    const text = (req.body && req.body.text || '').trim();
    if (!text) return res.status(400).json({ error: 'テキストは必須です' });
    if (text.length > 2000) return res.status(400).json({ error: 'メッセージは2000字以内にしてください' });
    const r = await friends.pushToFriend(db, req.tenant, req.params.id, text);
    if (r.error) return res.status(400).json(r);
    if (r.line_user_id) inbox.saveMessage(db, { tenantId: req.tenant.id, lineUserId: r.line_user_id, direction: 'out', text });
    res.json({ ok: true });
  });

  // ---- 一斉配信（テナント） ----
  api.get('/broadcasts', (req, res) => res.json(broadcast.listBroadcasts(db, req.tenant.id)));
  api.post('/broadcasts', (req, res) => {
    const b = req.body || {};
    if (!b.text || !b.text.trim()) return res.status(400).json({ error: '本文は必須です' });
    res.status(201).json(broadcast.createBroadcast(db, req.tenant.id, b));
  });
  api.delete('/broadcasts/:id', (req, res) => res.json(broadcast.deleteBroadcast(db, req.tenant.id, req.params.id)));
  api.post('/broadcasts/:id/send', async (req, res) => {
    const r = await broadcast.sendBroadcast(db, req.tenant.id, req.params.id);
    if (r.error) return res.status(400).json(r);
    // ライトプランは月4回目安（契約上ブロックはしない・超過時に警告のみ）
    const limits = billing.planLimits(req.tenant);
    if (limits.broadcastMonthly != null) {
      const monthStart = new Date(); monthStart.setDate(1); monthStart.setHours(0, 0, 0, 0);
      const n = db.prepare("SELECT COUNT(*) n FROM broadcasts WHERE tenant_id = ? AND status = 'sent' AND created_at >= ?")
        .get(req.tenant.id, monthStart.getTime()).n;
      if (n > limits.broadcastMonthly) r.warning = `今月の一斉配信は${n}回目です。ライトプランの目安（月${limits.broadcastMonthly}回）を超えています。`;
    }
    res.json(r);
  });
  // 配信対象の件数プレビュー
  api.get('/audience', (req, res) => {
    const ids = friends.getRecipients(db, req.tenant.id, req.query.type || 'all', req.query.value);
    res.json({ count: ids.length });
  });

  // ---- タグセグメント（タグのAND/OR組合せを保存→配信対象に使う） ----
  api.get('/segments', (req, res) => res.json(friends.listSegments(db, req.tenant.id)));
  api.post('/segments', (req, res) => {
    const b = req.body || {};
    const r = friends.createSegment(db, req.tenant.id, { name: b.name, mode: b.mode, tags: b.tags });
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.delete('/segments/:id', (req, res) => res.json(friends.deleteSegment(db, req.tenant.id, req.params.id)));

  // ---- AI下書き（一斉配信/ステップ/自動応答の文面生成。反映は人間の保存操作が必須） ----
  api.post('/ai/draft', async (req, res) => {
    if (!aisetup.enabled()) return res.status(503).json({ error: 'AI機能は現在準備中です（運営にお問い合わせください）' });
    if (!aiQuotaOk(req.tenant.id, 'draft', 30)) return res.status(429).json({ error: '本日のAI下書き回数の上限に達しました。' });
    const b = req.body || {};
    const r = await aisetup.draftContent(db, req.tenant, { kind: b.kind, brief: b.brief });
    if (r.error) return res.status(400).json(r);
    logger.info('ai draft', { tenant_id: req.tenant.id, kind: b.kind });
    res.json(r);
  });

  // ---- キーワード自動応答（テナント） ----
  api.get('/autoreplies', (req, res) => res.json(autoreply.listRules(db, req.tenant.id)));
  api.post('/autoreplies', (req, res) => {
    const b = req.body || {};
    if (!b.keyword || !b.reply_text) return res.status(400).json({ error: 'キーワードと返信文は必須です' });
    res.status(201).json(autoreply.createRule(db, req.tenant.id, b));
  });
  api.put('/autoreplies/:id', (req, res) => {
    const r = autoreply.updateRule(db, req.tenant.id, req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  });
  api.delete('/autoreplies/:id', (req, res) => res.json(autoreply.deleteRule(db, req.tenant.id, req.params.id)));

  // ---- リッチメニュー（テナント） ----
  api.get('/richmenu/templates', (req, res) => res.json(richmenu.templatesForClient()));
  api.get('/richmenus', (req, res) => res.json(richmenu.listMenus(db, req.tenant.id)));
  api.post('/richmenus', async (req, res) => {
    const b = req.body || {};
    const m = /^data:(image\/png|image\/jpeg);base64,(.+)$/.exec(b.image_base64 || '');
    if (!m) return res.status(400).json({ error: '画像が不正です' });
    const imageBuffer = Buffer.from(m[2], 'base64');
    if (imageBuffer.length > 10 * 1024 * 1024) return res.status(400).json({ error: '画像が大きすぎます（10MB以下にしてください）' });
    if (b.audience_tag && !billing.planLimits(req.tenant).richmenuByTag) {
      return res.status(403).json({ error: 'タグ別のリッチメニュー出し分けはライト（月4,980円）では使えません。', pro_only: true });
    }
    const r = await richmenu.createAndDeploy(db, req.tenant, {
      name: b.name, template: b.template, chatBarText: b.chat_bar_text, cells: b.cells,
      audienceTag: b.audience_tag,
      imageBuffer, contentType: m[1],
    });
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  // リッチメニューのAI壁打ち（構成の相談→提案JSONを返す）
  api.post('/richmenu/ai-chat', async (req, res) => {
    if (!aisetup.enabled()) return res.status(503).json({ error: 'AI機能は現在準備中です（運営にお問い合わせください）' });
    if (!aiQuotaOk(req.tenant.id, 'rmchat', 50)) return res.status(429).json({ error: '本日のAI利用回数の上限に達しました。' });
    const b = req.body || {};
    const r = await aisetup.richmenuChat(db, req.tenant, b.messages || [], b.current_menu || null);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  // リッチメニュー背景画像のAI生成（文字なし背景→フロントのCanvasが文言を重ねる）
  api.post('/richmenu/ai-image', async (req, res) => {
    if (!aisetup.enabled()) return res.status(503).json({ error: 'AI機能は現在準備中です（運営にお問い合わせください）' });
    if (!aiQuotaOk(req.tenant.id, 'rmimg', 15)) return res.status(429).json({ error: '本日の画像生成回数の上限に達しました。' });
    const b = req.body || {};
    const r = await aisetup.generateMenuBackground(b.prompt, b.template);
    if (r.error) return res.status(400).json(r);
    logger.info('rm image generated', { tenant_id: req.tenant.id });
    res.json({ image: `data:${r.mime};base64,${r.base64}` });
  });

  api.post('/richmenus/:id/activate', async (req, res) => {
    const r = await richmenu.activate(db, req.tenant, req.params.id);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  api.delete('/richmenus/:id', async (req, res) => res.json(await richmenu.remove(db, req.tenant, req.params.id)));

  // ---- 1:1チャット受信箱（プロ） ----
  api.get('/inbox/threads', requirePro('inbox'), (req, res) => res.json({
    threads: inbox.listThreads(db, req.tenant.id),
    unread: inbox.unreadCount(db, req.tenant.id),
  }));
  api.get('/inbox/:userId/messages', requirePro('inbox'), (req, res) => {
    inbox.markRead(db, req.tenant.id, req.params.userId);
    res.json(inbox.listMessages(db, req.tenant.id, req.params.userId));
  });
  api.post('/inbox/:userId/reply', requirePro('inbox'), async (req, res) => {
    const text = ((req.body || {}).text || '').trim();
    if (!text) return res.status(400).json({ error: 'テキストは必須です' });
    const r = await inbox.sendReply(db, req.tenant, tenantmod.resolveSettings(req.tenant), req.params.userId, text);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  // AI返信案: 会話履歴＋院の自動応答（正しい案内文）を基に返信案を3つ提案
  api.post('/inbox/:userId/suggest', requirePro('inbox'), async (req, res) => {
    if (!aisetup.enabled()) return res.status(503).json({ error: 'AI機能は現在準備中です（運営にお問い合わせください）' });
    if (!aiQuotaOk(req.tenant.id, 'reply', 100)) return res.status(429).json({ error: '本日のAI利用回数の上限に達しました。' });
    const r = await aisetup.suggestReplies(db, req.tenant, req.params.userId);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  // ---- リマインダ配信（プロ） ----
  api.get('/reminders', requirePro('reminders'), (req, res) => res.json(reminders.listCampaigns(db, req.tenant.id)));
  api.post('/reminders', requirePro('reminders'), (req, res) => {
    const b = req.body || {};
    if (!b.name) return res.status(400).json({ error: '名前は必須です' });
    res.status(201).json(reminders.createCampaign(db, req.tenant.id, b));
  });
  api.get('/reminders/:id', requirePro('reminders'), (req, res) => {
    const c = reminders.getCampaign(db, req.tenant.id, req.params.id);
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });
  api.put('/reminders/:id', requirePro('reminders'), (req, res) => {
    const c = reminders.updateCampaign(db, req.tenant.id, req.params.id, req.body || {});
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });
  api.put('/reminders/:id/steps', requirePro('reminders'), (req, res) => {
    const c = reminders.setSteps(db, req.tenant.id, req.params.id, (req.body || {}).steps || []);
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });
  api.delete('/reminders/:id', requirePro('reminders'), (req, res) => res.json(reminders.deleteCampaign(db, req.tenant.id, req.params.id)));
  api.get('/reminders/:id/enrollments', requirePro('reminders'), (req, res) => res.json(reminders.listEnrollments(db, req.tenant.id, req.params.id)));
  // 友だちをリマインダに登録（基準日=YYYY-MM-DD）。friendId経由でline_user_idを解決
  api.post('/reminders/:id/enroll', requirePro('reminders'), (req, res) => {
    const b = req.body || {};
    const friend = db.prepare('SELECT line_user_id FROM friends WHERE id = ? AND tenant_id = ?').get(b.friend_id || '', req.tenant.id);
    if (!friend) return res.status(404).json({ error: '友だちが見つかりません' });
    const r = reminders.enroll(db, req.tenant.id, req.params.id, friend.line_user_id, b.base_date, b.base_time);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  // かんたん予約リマインド: 日時を登録するだけで「前日18時」に自動でお知らせが届く
  // （既定キャンペーン「予約リマインド（自動）」を自動作成。文面はリマインダ配信画面で編集可能）
  api.post('/reminders/quick', requirePro('reminders'), (req, res) => {
    const b = req.body || {};
    const friend = db.prepare('SELECT line_user_id FROM friends WHERE id = ? AND tenant_id = ?').get(b.friend_id || '', req.tenant.id);
    if (!friend) return res.status(404).json({ error: '友だちが見つかりません' });
    const camp = reminders.ensureQuickCampaign(db, req.tenant.id);
    const r = reminders.enroll(db, req.tenant.id, camp.id, friend.line_user_id, b.base_date, b.base_time);
    if (r.error) return res.status(400).json(r);
    res.json({ ...r, campaign_id: camp.id, campaign_name: camp.name });
  });

  // ---- 回答フォーム（プロ） ----
  api.get('/forms', requirePro('forms'), (req, res) => res.json(forms.listForms(db, req.tenant.id)));
  api.post('/forms', requirePro('forms'), (req, res) => {
    const r = forms.createForm(db, req.tenant.id, req.body || {});
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.put('/forms/:id', requirePro('forms'), (req, res) => {
    const r = forms.updateForm(db, req.tenant.id, req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'not found' });
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  // 配信文面をお店へお送りし、「送信OK」のお返事をお待ちする状態にする。
  api.post('/broadcasts/:id/request-approval', async (req, res) => {
    const b = db.prepare('SELECT * FROM broadcasts WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
    if (!b) return res.status(404).json({ error: 'not found' });
    if (b.status === 'sent' || b.status === 'sending') return res.status(400).json({ error: 'すでに送信済み/送信中です' });
    const clientchat = require('./clientchat');
    const text = clientchat.buildApprovalRequest(req.tenant, b);
    const r = await require('./shopline').notifyShop(db, req.tenant, text, `approval:${b.id}`).catch((e) => ({ sent: false, reason: String((e && e.message) || e) }));
    if (!r || r.sent === false) return res.status(400).json({ error: (r && r.reason) || 'お店のLINEへ送れませんでした', linkUrl: (r && r.linkUrl) || null });
    clientchat.markApprovalSent(db, req.tenant.id, b.id, Date.now());
    res.json({ ok: true, approval_state: 'pending' });
  });

  // Keiro専用の公式LINEとつなぐ（合言葉入りのリンクとQR・いまつながっている人）。
  api.get('/shop-line', async (req, res) => {
    const shopline = require('./shopline');
    if (!shopline.configured() || !config.shopLine.basicId) return res.json({ configured: false });
    const code = shopline.ensureCode(db, req.tenant);
    const url = shopline.linkUrl(code);
    let qr = '';
    try { qr = 'data:image/png;base64,' + (await require('qrcode').toBuffer(url, { width: 480, margin: 2 })).toString('base64'); } catch { /* QRが作れなくてもリンクは返す */ }
    res.json({ configured: true, url, qr, linked: shopline.linkedUsers(db, req.tenant.id).map((u) => ({ name: u.display_name || '（お名前なし）', linked_at: u.linked_at })) });
  });

  // お店のLINEとつなぐための連携リンクを発行する（しっとる通知ハブ）。
  // これが済むと、修正依頼の受付と配信文面の承認がLINEでできるようになる。
  api.post('/notify-hub/link', async (req, res) => {
    const r = await require('./notifyhub').ensureRecipient(db, req.tenant)
      .catch((e) => ({ skipped: true, reason: String((e && e.message) || e) }));
    const fresh = db.prepare('SELECT notify_code, notify_link FROM tenants WHERE id = ?').get(req.tenant.id);
    if (!fresh || !fresh.notify_link) return res.status(400).json({ error: (r && r.reason) || '連携リンクを発行できませんでした' });
    res.json({ code: fresh.notify_code, link: fresh.notify_link });
  });

  // スタッフ用の予約一覧のURL（スマホでブックマークして使う）
  api.post('/forms/:id/staff-link', (req, res) => {
    const f = db.prepare('SELECT id FROM forms WHERE id = ? AND tenant_id = ?').get(req.params.id, req.tenant.id);
    if (!f) return res.status(404).json({ error: 'not found' });
    const tok = require('./reservations').ensureStaffToken(db, req.tenant.id);
    res.json({ url: `${config.baseUrl}/staff/${tok}/forms/${f.id}` });
  });

  // 通知先登録の合言葉を発行する（推測できない文字列・24時間有効・1回で消える）。
  // 登録済みの通知先を別のLINEへ変えたいときもこれを使う。
  api.post('/owner-claim-code', (req, res) => {
    const r = require('./ownerclaim').issueCode(db, req.tenant.id);
    res.json({ code: r.code, expires_at: r.expiresAt });
  });

  // 修正のご依頼の一覧（運営が今月の件数を見て、月1回まとめの判断に使う）
  api.get('/change-requests', (req, res) => {
    res.json(db.prepare('SELECT * FROM change_requests WHERE tenant_id = ? ORDER BY created_at DESC LIMIT 100').all(req.tenant.id));
  });

  api.delete('/forms/:id', requirePro('forms'), (req, res) => res.json(forms.deleteForm(db, req.tenant.id, req.params.id)));
  api.get('/forms/:id/answers', requirePro('forms'), (req, res) => res.json(forms.listAnswers(db, req.tenant.id, req.params.id)));

  // ---- 配信内リンクのタップ計測（プロ） ----
  api.get('/tracked-urls', requirePro('roiDashboard'), (req, res) => res.json(trackurl.listUrls(db, req.tenant.id)));
  // 短縮URL（差し込みリンク）のタップ集計（直近30日・友だち別ユニーク数つき）
  api.get('/short-urls', (req, res) => res.json(require('./shorturl').listStats(db, req.tenant.id, Date.now() - 30 * 86400000)));
  api.post('/tracked-urls', requirePro('roiDashboard'), (req, res) => {
    const b = req.body || {};
    const r = trackurl.createUrl(db, req.tenant.id, { name: b.name, destUrl: b.dest_url });
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.delete('/tracked-urls/:id', requirePro('roiDashboard'), (req, res) => res.json(trackurl.deleteUrl(db, req.tenant.id, req.params.id)));
  api.get('/tracked-urls/:id/clicks', requirePro('roiDashboard'), (req, res) => res.json(trackurl.listClicks(db, req.tenant.id, req.params.id)));

  // ---- メッセージテンプレート（定型文） ----
  api.get('/templates', (req, res) => res.json(
    db.prepare('SELECT * FROM message_templates WHERE tenant_id = ? ORDER BY created_at DESC').all(req.tenant.id)));
  api.post('/templates', (req, res) => {
    const b = req.body || {};
    if (!b.name || !b.text) return res.status(400).json({ error: '名前と本文は必須です' });
    const id = newId('tpl');
    db.prepare('INSERT INTO message_templates (id, tenant_id, name, text, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, req.tenant.id, String(b.name).slice(0, 100), String(b.text).slice(0, 5000), Date.now());
    res.status(201).json({ id });
  });
  api.delete('/templates/:id', (req, res) => {
    db.prepare('DELETE FROM message_templates WHERE id = ? AND tenant_id = ?').run(req.params.id, req.tenant.id);
    res.json({ ok: true });
  });

  // ---- お店のお休み（予約の受け取り日で選べない日）2026-10-31 ----
  api.get('/closed-dates', (req, res) => {
    const bd = require('./businessdays');
    const t = db.prepare('SELECT closed_dates FROM tenants WHERE id = ?').get(req.tenant.id);
    res.json({ dates: bd.parseList(t && t.closed_dates) });
  });
  api.put('/closed-dates', (req, res) => {
    const bd = require('./businessdays');
    const dates = bd.parseList((req.body || {}).dates);
    db.prepare('UPDATE tenants SET closed_dates = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(dates), Date.now(), req.tenant.id);
    res.json({ ok: true, dates });
  });

  // ---- 画像アップロード（配信・カルーセル用） ----
  api.post('/images', (req, res) => {
    const m = /^data:(image\/png|image\/jpeg);base64,(.+)$/.exec((req.body || {}).image_base64 || '');
    if (!m) return res.status(400).json({ error: '画像が不正です（PNG/JPEGのみ）' });
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 5 * 1024 * 1024) return res.status(400).json({ error: '画像が大きすぎます（5MB以下にしてください）' });
    const id = newId('img');
    db.prepare('INSERT INTO images (id, tenant_id, mime, data, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(id, req.tenant.id, m[1], buf, Date.now());
    res.status(201).json({ id, url: `${config.baseUrl}/img/${id}` });
  });

  // ---- 広告費の手入力（ROIダッシュボード: CPA算出用）（プロ） ----
  api.get('/ad-costs', requirePro('roiDashboard'), (req, res) => res.json(
    db.prepare('SELECT * FROM ad_costs WHERE tenant_id = ? ORDER BY month DESC, media').all(req.tenant.id)));
  api.put('/ad-costs', requirePro('roiDashboard'), (req, res) => {
    const b = req.body || {};
    if (!/^\d{4}-\d{2}$/.test(b.month || '')) return res.status(400).json({ error: '月は YYYY-MM 形式で指定してください' });
    const media = String(b.media || 'meta').trim().toLowerCase();
    const amount = parseInt(b.amount, 10);
    if (!Number.isFinite(amount) || amount < 0) return res.status(400).json({ error: '金額（円）を入力してください' });
    db.prepare(
      `INSERT INTO ad_costs (id, tenant_id, media, month, amount, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tenant_id, media, month) DO UPDATE SET amount = excluded.amount, updated_at = excluded.updated_at`
    ).run(newId('adc'), req.tenant.id, media, b.month, amount, Date.now(), Date.now());
    res.json({ ok: true });
  });
  api.delete('/ad-costs/:id', requirePro('roiDashboard'), (req, res) => {
    db.prepare('DELETE FROM ad_costs WHERE id = ? AND tenant_id = ?').run(req.params.id, req.tenant.id);
    res.json({ ok: true });
  });
  // ROI集計: 月×媒体の 広告費・獲得友だち数・CPA
  api.get('/analytics/roi', requirePro('roiDashboard'), (req, res) => {
    const costs = db.prepare('SELECT media, month, amount FROM ad_costs WHERE tenant_id = ?').all(req.tenant.id);
    const acq = db.prepare(
      `SELECT IFNULL(source_media,'') AS media, strftime('%Y-%m', datetime(created_at/1000, 'unixepoch', 'localtime')) AS month, COUNT(*) AS friends
       FROM friends WHERE tenant_id = ? AND source_media IS NOT NULL GROUP BY media, month`
    ).all(req.tenant.id);
    const map = new Map();
    for (const c of costs) map.set(`${c.media}|${c.month}`, { media: c.media, month: c.month, cost: c.amount, friends: 0 });
    for (const a of acq) {
      const k = `${a.media}|${a.month}`;
      if (map.has(k)) map.get(k).friends = a.friends;
      else map.set(k, { media: a.media, month: a.month, cost: null, friends: a.friends });
    }
    const rows = [...map.values()].sort((x, y) => (y.month + y.media).localeCompare(x.month + x.media))
      .map((r) => ({ ...r, cpa: r.cost != null && r.friends > 0 ? Math.round(r.cost / r.friends) : null }));
    res.json(rows);
  });

  // ---- 業種別プリセット（テナント） ----
  api.get('/presets', (req, res) => res.json(presets.listPresets()));
  /**
   * 一括投入（AI初期構築・テンプレ適用）は「追加」動作のため、既に構築済みの店舗が実行すると
   * 設定が二重になり、お客様へ同じ質問が2回届く等の事故になる。
   * 既存設定があれば confirm フラグ無しでは実行させない（納品済み店舗の誤操作を防ぐ）。
   */
  function existingSetupSummary(tenantId) {
    const n = (sql, ...a) => db.prepare(sql).get(tenantId, ...a).n;
    const counts = {
      steps: n("SELECT COUNT(*) n FROM step_campaigns WHERE tenant_id = ? AND active = 1"),
      autoreplies: n("SELECT COUNT(*) n FROM autoreplies WHERE tenant_id = ? AND active = 1"),
      bots: n("SELECT COUNT(*) n FROM bot_flows WHERE tenant_id = ? AND active = 1"),
      richmenus: n("SELECT COUNT(*) n FROM rich_menus WHERE tenant_id = ? AND status = 'active'"),
    };
    const total = counts.steps + counts.autoreplies + counts.bots + counts.richmenus;
    const parts = [];
    if (counts.steps) parts.push(`ステップ配信${counts.steps}本`);
    if (counts.autoreplies) parts.push(`自動応答${counts.autoreplies}件`);
    if (counts.bots) parts.push(`会話ボット${counts.bots}件`);
    if (counts.richmenus) parts.push(`リッチメニュー${counts.richmenus}件`);
    return { total, counts, text: parts.join('・') };
  }

  function blockIfConfigured(req, res) {
    if ((req.body || {}).confirm_overwrite) return false; // 利用者が了承済み
    const s = existingSetupSummary(req.tenant.id);
    if (s.total === 0) return false;
    res.status(409).json({
      error: 'already_configured',
      existing: s.counts,
      message: `すでに設定が入っています（${s.text}）。この操作は既存の設定を消さずに"追加"するため、実行すると設定が二重になり、お客様に同じメッセージが2回届くことがあります。`,
    });
    return true;
  }

  api.post('/presets/apply', (req, res) => {
    if (blockIfConfigured(req, res)) return;
    const b = req.body || {};
    const r = presets.applyPreset(db, req.tenant, b.industry, { applySteps: b.apply_steps !== false, applyAutoreplies: b.apply_autoreplies !== false });
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  // 集客スタート「はじめの3ステップ」の進捗（ホームのチェックリスト用）
  api.get('/launch-progress', (req, res) => res.json(launch.getProgress(db, req.tenant)));
  // ポスターを開いた＝印刷導線に進んだことを記録
  api.post('/launch/poster-printed', (req, res) => res.json(launch.markPosterPrinted(db, req.tenant.id)));

  // プロ機能一式（構築時に必ず入れる）。何度呼んでも増えない。プランの上限は通さない（構築はプロの無料期間中）。
  api.get('/setup/pro-kit', (req, res) => res.json(prokit.status(db, req.tenant)));
  api.post('/setup/pro-kit', (req, res) => {
    const b = req.body || {};
    try {
      const r = prokit.ensure(db, req.tenant, { bookingUrl: b.booking_url || null, websiteUrl: b.website_url || null });
      logger.info('pro-kit ensured', { tenant_id: req.tenant.id, created: r.created.length });
      res.json(r);
    } catch (e) {
      logger.error('pro-kit failed', { tenant_id: req.tenant.id, err: String(e && e.message || e) });
      res.status(500).json({ error: '機能の一括作成に失敗しました' });
    }
  });

  // 構築状況（フロントの警告表示・ツアーの「設定済み」判定に使う）
  api.get('/setup-status', (req, res) => {
    const s = existingSetupSummary(req.tenant.id);
    const t = req.tenant;
    res.json({
      configured: s.total > 0,
      counts: s.counts,
      text: s.text,
      // 2026-10-25：トークンが保存されているだけでは「つながっている」としない（失効の印・Channel secret も見る）
      line_connected: linetoken.health(t).connected,
      line_working: linetoken.health(t).working,
    });
  });

  // ---- AI初期構築: ホームページ/LPのURLから、その店に合わせた設定を自動生成 ----
  const aiUsage = new Map(); // `${tenantId}:${kind}` -> {day, count}（APIコスト保護）
  function aiQuotaOk(tenantId, kind, limit) {
    const key = `${tenantId}:${kind}`;
    const day = new Date().toISOString().slice(0, 10);
    const u = aiUsage.get(key);
    if (!u || u.day !== day) { aiUsage.set(key, { day, count: 1 }); return true; }
    if (u.count >= limit) return false;
    u.count++;
    return true;
  }

  api.get('/ai-setup/status', (req, res) => res.json({ enabled: aisetup.enabled() }));

  // ---- 初心者の道案内（2026-10-25）：全部の点検・ボタン1つの直し・やりたいことの検索 ----
  const coach = require('./coach');
  api.get('/coach', async (req, res) => {
    try { res.json(await coach.diagnose(db, req.tenant)); }
    catch (e) { logger.error('coach diagnose error', { tenant_id: req.tenant.id, err: String((e && e.message) || e) }); res.status(500).json({ error: '点検できませんでした' }); }
  });
  api.post('/coach/fix', async (req, res) => {
    const action = String((req.body || {}).action || '');
    if (!['reissue_token', 'webhook_test'].includes(action)) return res.status(400).json({ ok: false, error: '不明な操作です' });
    if (!aiQuotaOk(req.tenant.id, 'coach-fix', 20)) return res.status(429).json({ ok: false, error: '今日はこれ以上試せません。明日もう一度お試しください。' });
    try {
      const r = await coach.fix(db, req.tenant, action);
      logger.info('coach fix', { tenant_id: req.tenant.id, action, ok: r.ok });
      res.status(r.ok ? 200 : 400).json(r);
    } catch (e) { res.status(500).json({ ok: false, error: '直せませんでした' }); }
  });
  api.get('/coach/ask', async (req, res) => {
    const q = String(req.query.q || '').slice(0, 200).trim();
    if (!q) return res.json({ results: [] });
    let results = coach.findIntents(q);
    let by = 'dict';
    if (!results.length && aisetup.enabled() && aiQuotaOk(req.tenant.id, 'coach-ask', 30)) {
      const keys = await aisetup.pickIntents(q, coach.INTENTS);
      results = keys.map((k) => coach.INTENTS.find((i) => i.key === k)).filter(Boolean)
        .map((it) => ({ key: it.key, title: it.title, nav: it.nav, target: it.target, steps: it.steps }));
      by = 'ai';
    }
    res.json({ results, by });
  });

  api.post('/ai-setup/analyze', async (req, res) => {
    if (!aisetup.enabled()) return res.status(503).json({ error: 'AI自動構築は現在準備中です（運営にお問い合わせください）' });
    const url = ((req.body || {}).url || '').trim();
    const rawText = String((req.body || {}).text || '').trim();
    if (!url && rawText.length < 30) return res.status(400).json({ error: 'ホームページのURLを入力するか、お店の紹介文（30文字以上）を貼り付けてください' });
    if (!aiQuotaOk(req.tenant.id, 'setup', 10)) return res.status(429).json({ error: '本日の解析回数の上限に達しました。明日また試すか、運営にご相談ください。' });
    const r = await aisetup.analyze(url || null, url ? {} : { rawText });
    if (r.error) return res.status(400).json(r);
    logger.info('ai-setup analyzed', { tenant_id: req.tenant.id, url, shop: r.plan.shop_name });
    res.json(r);
  });

  api.post('/ai-setup/apply', (req, res) => {
    if (blockIfConfigured(req, res)) return;
    const plan = (req.body || {}).plan;
    if (!plan) return res.status(400).json({ error: '先にURLの解析を行ってください' });
    try {
      const r = aisetup.applyPlan(db, req.tenant, plan);
      // 構築の最後にプロ機能一式をそろえる（AIが作らなかった分だけ足す）
      try { r.pro_kit = prokit.ensure(db, req.tenant, { websiteUrl: (req.body || {}).url || null }); } catch (e) { logger.error('pro-kit after ai-setup failed', { err: String(e && e.message || e) }); }
      logger.info('ai-setup applied', { tenant_id: req.tenant.id, created: r.created });
      res.json(r);
    } catch (e) {
      res.status(400).json({ error: String((e && e.message) || '反映に失敗しました') });
    }
  });

  // ---- KPI分析（テナント） ----
  api.get('/analytics/summary', requirePro('roiDashboard'), (req, res) => {
    res.json(analytics.getSummary(db, req.tenant.id));
  });
  api.get('/analytics/trend', requirePro('roiDashboard'), (req, res) => {
    const days = Math.min(parseInt(req.query.days, 10) || 30, 397);
    res.json(analytics.getFriendsTrend(db, req.tenant.id, days));
  });
  api.get('/analytics/funnel', (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 365);
    res.json(analytics.getFunnel(db, req.tenant.id, days));
  });
  api.get('/analytics/sources', (req, res) => {
    res.json(analytics.getSourceBreakdown(db, req.tenant.id));
  });
  api.get('/analytics/broadcasts', (req, res) => {
    res.json(analytics.getBroadcastStats(db, req.tenant.id));
  });
  // 週ごとのレポート（全プラン）。院は必ずログイン中の院（req.tenant）だけ。
  // 院の番号をURLやクエリで受け取らない＝他院の番号に差し替えても他院の数字は出ない。
  api.get('/reports/weekly', (req, res) => {
    const r = clientreports.buildWeeklyReport(db, req.tenant, req.query.week ? String(req.query.week).slice(0, 10) : null);
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    res.set('Cache-Control', 'no-store');
    res.json(r);
  });
  api.get('/analytics/kpi-targets', (req, res) => {
    res.json(analytics.getKpiTargets(db, req.tenant.id));
  });
  api.put('/analytics/kpi-targets', (req, res) => {
    analytics.setKpiTargets(db, req.tenant.id, req.body || {});
    res.json({ ok: true });
  });

  // ---- クーポン（テナント） ----
  api.get('/coupons', (req, res) => res.json(coupons.listCoupons(db, req.tenant.id)));
  api.post('/coupons', (req, res) => {
    const b = req.body || {};
    if (!b.title || !String(b.title).trim()) return res.status(400).json({ error: 'クーポン名は必須です' });
    res.status(201).json(coupons.createCoupon(db, req.tenant.id, b));
  });
  api.put('/coupons/:id', (req, res) => {
    const c = coupons.updateCoupon(db, req.tenant.id, req.params.id, req.body || {});
    if (!c) return res.status(404).json({ error: 'not found' });
    res.json(c);
  });
  api.delete('/coupons/:id', (req, res) => res.json(coupons.deleteCoupon(db, req.tenant.id, req.params.id)));
  api.post('/coupons/:id/send', async (req, res) => {
    const r = await coupons.sendCoupon(db, req.tenant.id, req.params.id);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  api.get('/coupons/:id/uses', (req, res) => res.json(coupons.listUses(db, req.tenant.id, req.params.id)));
  api.post('/coupons/:id/mark-used', (req, res) => {
    const b = req.body || {};
    if (!b.friend_id && !b.use_id) return res.status(400).json({ error: '対象が指定されていません' });
    res.json(coupons.markUsed(db, req.tenant.id, req.params.id, { friendId: b.friend_id, useId: b.use_id }));
  });

  // ---- 誕生日配信（テナント） ----
  api.get('/birthday-campaigns', (req, res) => res.json(birthday.listCampaigns(db, req.tenant.id)));
  api.post('/birthday-campaigns', (req, res) => {
    const r = birthday.createCampaign(db, req.tenant.id, req.body || {});
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.put('/birthday-campaigns/:id', (req, res) => {
    const r = birthday.updateCampaign(db, req.tenant.id, req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  });
  api.delete('/birthday-campaigns/:id', (req, res) => res.json(birthday.deleteCampaign(db, req.tenant.id, req.params.id)));

  // ---- スタンプカード（テナント） ----
  api.get('/stamp-cards', (req, res) => res.json(stampcard.listCards(db, req.tenant.id)));
  api.post('/stamp-cards', (req, res) => {
    const r = stampcard.createCard(db, req.tenant.id, req.body || {});
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.put('/stamp-cards/:id', (req, res) => {
    const r = stampcard.updateCard(db, req.tenant.id, req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'not found' });
    res.json(r);
  });
  api.delete('/stamp-cards/:id', (req, res) => res.json(stampcard.deleteCard(db, req.tenant.id, req.params.id)));
  api.get('/stamp-cards/:id/records', (req, res) => res.json(stampcard.listRecords(db, req.tenant.id, req.params.id)));
  api.post('/stamp-cards/:id/stamp/:friendId', async (req, res) => {
    const r = await stampcard.addStamp(db, req.tenant, { cardId: req.params.id, friendId: req.params.friendId });
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  // ---- 回数券・コース（テナント）2026-12-12 ----
  api.get('/ticket-plans', (req, res) => res.json(tickets.listPlans(db, req.tenant.id)));
  api.post('/ticket-plans', (req, res) => {
    const r = tickets.createPlan(db, req.tenant.id, req.body || {});
    if (r.error) return res.status(400).json(r);
    res.status(201).json(r);
  });
  api.put('/ticket-plans/:id', (req, res) => {
    const r = tickets.updatePlan(db, req.tenant.id, req.params.id, req.body || {});
    if (!r) return res.status(404).json({ error: 'not found' });
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });
  api.delete('/ticket-plans/:id', (req, res) => res.json(tickets.deletePlan(db, req.tenant.id, req.params.id)));
  api.get('/ticket-holdings', (req, res) => res.json(tickets.listHoldings(db, req.tenant.id, { planId: req.query.plan_id ? String(req.query.plan_id) : null })));
  api.get('/ticket-uses', (req, res) => res.json(tickets.listUses(db, req.tenant.id)));
  api.get('/friends/:id/tickets', (req, res) => res.json(tickets.friendHoldings(db, req.tenant.id, req.params.id, Date.now(), { includeCanceled: false })));
  // 発行（お店がレジで代金を受け取ったあと）。send=false ならLINEで知らせない
  api.post('/ticket-plans/:id/issue/:friendId', async (req, res) => {
    const r = tickets.issue(db, req.tenant.id, { planId: req.params.id, friendId: req.params.friendId, note: req.body && req.body.note });
    if (r.error) return res.status(400).json(r);
    logger.info('ticket issued', { tenant_id: req.tenant.id, plan_id: req.params.id, friend_id: req.params.friendId });
    let sent = false; let sendError = null;
    if (!(req.body && req.body.send === false)) {
      const token = tenantmod.resolveSettings(req.tenant).line.channelAccessToken;
      if (!token) sendError = 'LINEのアクセストークンが未設定のため、お知らせは送っていません';
      else {
        const text = templating.renderMessage(tickets.issuedText(r.plan, r.holding), { tenantId: req.tenant.id, lineUserId: r.friend.line_user_id, displayName: r.friend.display_name, db });
        const pr = await require('./line').pushMessage(token, r.friend.line_user_id, text);
        sent = !!(pr && pr.ok); if (!sent) sendError = (pr && (pr.reason || pr.error)) || 'LINEへの送信に失敗しました';
      }
    }
    res.status(201).json({ ok: true, holding: tickets.holdingState(db, r.holding), sent, send_error: sendError });
  });
  // 代理消化（お客様がスマホを持っていないときなど）・取り消し・発行の取り消し
  api.post('/ticket-holdings/:id/use', (req, res) => {
    const r = tickets.useOnce(db, req.tenant.id, req.params.id, { by: 'dashboard' });
    if (r.error) return res.status(400).json(r);
    const f = db.prepare('SELECT id, line_user_id, display_name FROM friends WHERE id=?').get(r.holding.friend_id);
    if (f) notifyTicketUse(req.tenant.id, f, req.params.id, r.state);
    res.json(r.state);
  });
  api.post('/ticket-holdings/:id/undo', (req, res) => {
    const r = tickets.undoLast(db, req.tenant.id, req.params.id, { anyTime: true });
    if (r.error) return res.status(400).json(r);
    res.json(r.state);
  });
  api.post('/ticket-holdings/:id/cancel', (req, res) => {
    const r = tickets.cancelHolding(db, req.tenant.id, req.params.id);
    if (r.error) return res.status(400).json(r);
    res.json(r);
  });

  app.use('/api', api);

  // =====================================================================
  // 運営API（operatorロール必須）
  // =====================================================================
  const admin = express.Router();
  admin.use(express.json());
  admin.use(requireOperator);

  // Keiro専用の公式LINE：お店ごとのつながり具合と数字、運営からのお知らせ
  admin.get('/shop-line', (req, res) => res.json(require('./shopline').overview(db, Date.now())));
  // 公式LINE「Keiro（ケイロ）」をつなぐ（Channel ID と Channel secret を運営が入れる。値は暗号化して保存し、返さない）
  admin.post('/shop-line/connect', async (req, res) => {
    const b = req.body || {};
    const r = await require('./shopline').connect(db, { channelId: b.channel_id, channelSecret: b.channel_secret })
      .catch((e) => ({ ok: false, error: String((e && e.message) || e).slice(0, 200) }));
    if (!r.ok) return res.status(400).json({ error: r.error || 'つなげませんでした' });
    res.json(r);
  });
  admin.post('/shop-line/announce', async (req, res) => {
    const b = req.body || {};
    const text = String(b.text || '').trim();
    if (!text) return res.status(400).json({ error: '本文を入れてください' });
    if (text.length > 2000) return res.status(400).json({ error: '本文は2000文字までです' });
    const ids = Array.isArray(b.tenant_ids) ? b.tenant_ids.map(String).slice(0, 500) : [];
    const r = await require('./shopline').announce(db, ids, text, { dryRun: b.confirm !== true });
    if (!r.dry_run) logger.info('shop line announce by operator', { shops: r.shops.length, sent: r.sent });
    res.json(r);
  });

  admin.get('/tenants', (req, res) => {
    const rows = db.prepare(
      `SELECT id, email, name, role, status, created_at, pw_set_at, last_login_at FROM tenants WHERE role = 'tenant' ORDER BY created_at DESC`
    ).all();
    res.json(rows.map((t) => {
      const st = billing.subscriptionState(db, t);
      const clicks = db.prepare('SELECT COUNT(*) n FROM clicks WHERE tenant_id = ? AND keiro_human(ua, ip) = 1').get(t.id).n;
      const follows = db.prepare("SELECT COUNT(*) n FROM follows WHERE tenant_id = ? AND status='matched'").get(t.id).n;
      const ta = terms.latest(db, t.id);
      return { ...t, billing_status: st.status, billing_active: st.active, clicks, follows, terms_accepted_at: ta ? ta.accepted_at : null, terms_version: ta ? ta.version : null };
    }));
  });

  // ---- 利用状況の見える化 ----
  admin.get('/usage', (req, res) => {
    const rows = db.prepare("SELECT * FROM tenants WHERE role = 'tenant' ORDER BY created_at DESC").all();
    res.json(rows.map((t) => {
      const st = billing.subscriptionState(db, t);
      return {
        id: t.id, email: t.email, name: t.name, status: t.status, plan: t.plan === 'light' ? 'light' : 'pro',
        created_at: t.created_at,
        billing_status: st.status, billing_active: st.active,
        usage: usage.tenantUsage(db, t),
      };
    }));
  });
  admin.get('/usage/trend', (req, res) => res.json(usage.overviewTrend(db, 30)));
  admin.get('/usage/:id/trend', (req, res) => res.json(usage.tenantTrend(db, req.params.id, 30)));

  // ---- サポート対応（院からの問い合わせ） ----
  admin.get('/support', (req, res) => res.json(support.listThreads(db)));
  admin.get('/support/pending-count', (req, res) => res.json({ pending: support.pendingCount(db) }));
  admin.get('/support/:tenantId', (req, res) => {
    const msgs = support.listForTenant(db, req.params.tenantId, 200);
    support.markReadByOperator(db, req.params.tenantId);
    res.json({ messages: msgs });
  });
  admin.post('/support/:tenantId', (req, res) => {
    const text = String((req.body || {}).text || '').trim().slice(0, 4000);
    if (!text) return res.status(400).json({ error: '返信を入力してください' });
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.tenantId);
    if (!t) return res.status(404).json({ error: 'not found' });
    const m = support.saveMessage(db, { tenantId: t.id, sender: 'operator', text });
    // 院へメール通知（アプリを開いてもらう導線）
    mailer.sendMail({
      to: t.email,
      subject: '[Keiro] サポートからの返信が届いています',
      text: `${t.name || ''} 様\n\nお問い合わせいただいた件について、サポートから返信があります。\nKeiroにログインし、「質問・サポート」欄をご確認ください。\n${config.baseUrl}/app\n\n--- 返信内容 ---\n${text}`,
    }).catch((e) => logger.error('support reply mail error', { err: String((e && e.message) || e) }));
    logger.info('support operator replied', { tenant_id: t.id });
    res.json({ ok: true, message: m });
  });

  // パスワード設定リンクの再発行（招待済み/忘れた場合の手渡し用）※ 汎用 :action より先に定義
  admin.post('/tenants/:id/reset-link', (req, res) => {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    res.json({ reset_url: pwreset.makeResetUrl(t) });
  });

  // 運営がテナントへパスコードを直接適用（本人の入力なしで無料期間＋プランを付与）
  // ※ 汎用 :action ルートより先に定義すること
  admin.post('/tenants/:id/apply-code', (req, res) => {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    const r = codes.redeemCode(db, t, (req.body || {}).code);
    if (!r.ok) return res.status(400).json({ error: r.error });
    logger.info('access code applied by operator', { tenant_id: t.id, plan: r.plan, trial_days: r.trialDays });
    const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.id);
    const st = billing.subscriptionState(db, fresh);
    res.json({ ok: true, plan_name: billing.planInfo(fresh).name, trial_ends_at: st.trialEndsAt });
  });

  // 店舗のLINE連携（運営が代わりに設定する）※ 汎用 :action より先に定義
  // 2026-10-25 Auto Shop ZERO 様：店主が自分で設定できないため、運営画面から Channel ID ＋ Channel secret でつなぐ
  admin.get('/tenants/:id/line', async (req, res) => {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    const h = linetoken.health(t);
    const token = tenantmod.resolveSettings(t).line.channelAccessToken;
    let bot = null, tokenValid = null, webhook = null;
    if (token) {
      const info = await getBotInfo(token);
      tokenValid = !!info.ok;
      if (info.ok && info.info) bot = { name: info.info.displayName || null, basic_id: info.info.basicId || null };
      if (info.ok) { const w = await require('./line').getWebhookEndpoint(token); if (w.ok) webhook = { endpoint: w.endpoint || '', active: w.active }; }
    }
    const myWebhook = `${config.baseUrl}/webhook/${t.webhook_token}`;
    res.json(Object.assign({}, h, {
      name: t.name, token_valid: tokenValid, bot, webhook, my_webhook: myWebhook,
      webhook_points_here: webhook ? linetoken.isOwnWebhook(webhook.endpoint, t) : null,
      webhook_prev_url: t.line_webhook_prev_url != null ? t.line_webhook_prev_url : null, webhook_last_at: t.webhook_last_at || null,
    }));
  });
  admin.post('/tenants/:id/line-connect', async (req, res) => {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    const b = req.body || {};
    const r = await linetoken.connect(db, t, { channelId: b.channel_id, channelSecret: b.channel_secret, accessToken: b.channel_access_token, by: 'operator' });
    res.status(r.ok ? 200 : 400).json(r);
  });
  admin.post('/tenants/:id/line-webhook', async (req, res) => {
    const t = db.prepare("SELECT * FROM tenants WHERE id = ? AND role = 'tenant'").get(req.params.id);
    if (!t) return res.status(404).json({ error: 'not found' });
    const r = await linetoken.switchWebhook(db, t, `${config.baseUrl}/webhook/${t.webhook_token}`, { by: 'operator' });
    res.status(r.ok ? 200 : 400).json(r);
  });

  // 解約申請を対応済みにする（バッジを消す）※ 汎用 :action より先に定義
  admin.post('/tenants/:id/clear-cancel', (req, res) => {
    const info = db.prepare("UPDATE tenants SET cancel_requested_at = NULL WHERE id = ? AND role='tenant'").run(req.params.id);
    res.json({ ok: true, updated: info.changes });
  });

  admin.post('/tenants/:id/:action', (req, res) => {
    const { id, action } = req.params;
    if (!['suspend', 'activate'].includes(action)) return res.status(400).json({ error: 'invalid action' });
    const status = action === 'suspend' ? 'suspended' : 'active';
    // manual_hold: 手動停止は1（決済イベントで解除されない）、手動再開は0（以後は課金状態に追従）
    const manualHold = action === 'suspend' ? 1 : 0;
    const info = db.prepare("UPDATE tenants SET status = ?, manual_hold = ?, updated_at = ? WHERE id = ? AND role='tenant'").run(status, manualHold, Date.now(), id);
    res.json({ updated: info.changes, status });
  });

  // テナント招待: 初期パスワード無しで作成し、本人が設定リンクからパスワードを決める
  admin.post('/tenants/invite', (req, res) => {
    const b = req.body || {};
    const email = String(b.email || '').toLowerCase().trim();
    if (!email || !/@/.test(email)) return res.status(400).json({ error: 'メールアドレスが必要です' });
    const t = tenantmod.createTenant(db, { email, password: null, name: b.name || null });
    if (!t) return res.status(409).json({ error: 'このメールアドレスは既に登録されています' });
    // ログイン不能なランダムハッシュへ差し替え（平文はどこにも存在しない）
    db.prepare('UPDATE tenants SET password_hash = ?, updated_at = ? WHERE id = ?').run(pwreset.unusablePasswordHash(), Date.now(), t.id);
    const fresh = db.prepare('SELECT * FROM tenants WHERE id = ?').get(t.id);
    const reset_url = pwreset.makeResetUrl(fresh);
    logger.info('tenant invited', { tenant_id: t.id });
    res.status(201).json({ id: t.id, email: fresh.email, name: fresh.name, reset_url });
  });

  // 決済設定（UnivaPay）: 運営画面から貼り付け→暗号化保存→即時反映。値は返さない
  admin.get('/billing-settings', (req, res) => {
    res.json(appsettings.status(db));
  });
  admin.post('/billing-settings', (req, res) => {
    const b = req.body || {};
    // 全角文字の混入はHTTPヘッダーに載らず照合も送信も失敗する（実際にIMEの「ｰ」混入で障害発生）
    const FIELD_NAMES = { jwt: 'App Token（JWT）', app_secret: 'アプリトークンのシークレット', store_id: 'ストアID', webhook_secret: 'Webhook認証値' };
    for (const k of Object.keys(FIELD_NAMES)) {
      const v = String(b[k] || '').trim();
      if (v && !/^[\x21-\x7e]+$/.test(v)) {
        return res.status(400).json({ error: `${FIELD_NAMES[k]}に全角文字（かな・全角記号など）が含まれています。IMEを半角英数モードにして入力し直してください。` });
      }
    }
    const st = appsettings.saveUnivapay(db, { jwt: b.jwt, app_secret: b.app_secret, store_id: b.store_id, webhook_secret: b.webhook_secret });
    logger.info('billing settings updated by operator', st);
    res.json(st);
  });

  // アクセスコード（パスコード）の発行・一覧・有効切替
  admin.get('/codes', (req, res) => {
    res.json(codes.listCodes(db));
  });
  admin.post('/codes', (req, res) => {
    const b = req.body || {};
    const c = codes.createCode(db, {
      code: b.code, trialDays: Number(b.trial_days), plan: b.plan,
      maxUses: Number(b.max_uses), note: b.note,
    });
    res.status(201).json(c);
  });
  admin.post('/codes/:id/:action', (req, res) => {
    const { id, action } = req.params;
    if (!['activate', 'deactivate'].includes(action)) return res.status(400).json({ error: 'invalid action' });
    res.json(codes.setActive(db, id, action === 'activate'));
  });

  admin.get('/stats', (req, res) => {
    res.json({
      tenants: db.prepare("SELECT COUNT(*) n FROM tenants WHERE role='tenant'").get().n,
      active: db.prepare("SELECT COUNT(*) n FROM tenants WHERE role='tenant' AND status='active'").get().n,
      subscriptions_active: db.prepare("SELECT COUNT(*) n FROM subscriptions WHERE status='active'").get().n,
      clicks: db.prepare('SELECT COUNT(*) n FROM clicks').get().n,
      follows_matched: db.prepare("SELECT COUNT(*) n FROM follows WHERE status='matched'").get().n,
    });
  });

  app.use('/api/admin', admin);

  // =====================================================================
  // 画面（静的）
  // =====================================================================
  app.use('/assets', express.static(path.join(PUB, 'assets')));
  app.get('/', (req, res) => sendPage(res, 'index.html'));
  app.get('/login', (req, res) => sendPage(res, 'login.html'));
  app.get('/signup', (req, res) => sendPage(res, 'signup.html'));
  app.get('/forgot', (req, res) => sendPage(res, 'forgot.html'));
  app.get('/reset', (req, res) => sendPage(res, 'reset.html'));
  app.get('/connect', (req, res) => sendPage(res, 'connect.html'));
  app.get('/guide', (req, res) => sendPage(res, 'guide.html'));
  // LINE公式アカウントをライトプランへ変える手順（無料通数が残りわずかのお知らせから案内する）
  app.get('/line-plan', (req, res) => sendPage(res, 'line-plan.html'));
  // クライアント配布用の統合ガイド（スライド形式・スクショ入り）
  app.get('/manual', (req, res) => sendPage(res, 'manual.html'));
  // お店がLINEで送った写真（新作など）。推測できないファイル名だけを返す
  app.get('/media/:file', (req, res) => {
    const products = require('./products');
    const f = String(req.params.file || '');
    if (!products.MEDIA_RE.test(f)) return res.status(404).end();
    const p = path.join(products.mediaDir(), f);
    if (!fs.existsSync(p)) return res.status(404).end();
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.sendFile(p);
  });
  app.use('/manual-assets', express.static(path.join(PUB, 'manual-assets'), { maxAge: '7d' }));
  // 配布用ドキュメント（推測不能なファイル名のPDF等）。ディレクトリ一覧は無効（express.static既定）。
  app.use('/docs', express.static(path.join(PUB, 'docs'), { maxAge: '1d' }));
  app.get('/terms', (req, res) => sendPage(res, 'legal/terms.html'));
  app.get('/terms/light', (req, res) => sendPage(res, 'legal/terms-light.html'));
  app.get('/privacy', (req, res) => sendPage(res, 'legal/privacy.html'));
  app.get('/tokushoho', (req, res) => sendPage(res, 'legal/tokushoho.html'));
  app.get(['/app', '/app/*'], (req, res) => sendPage(res, 'app.html'));
  app.get(['/operator', '/operator/*'], (req, res) => sendPage(res, 'operator.html'));
  app.get('/poster', (req, res) => sendPage(res, 'poster.html'));
  app.get('/admin', (req, res) => res.redirect('/app'));

  return app;
}

function renderClaimPage({ ok, message }) {
  const color = ok ? '#06c755' : '#9aa0a6';
  return `<!doctype html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>登録完了</title>
<style>
  :root { color-scheme: light; }
  body { margin:0; font-family: -apple-system, "Hiragino Kaku Gothic ProN", "Noto Sans JP", sans-serif;
    background:#f5f6f7; color:#1f2328; display:flex; min-height:100vh; align-items:center; justify-content:center; }
  .card { background:#fff; border:1px solid #e6e8eb; border-radius:14px; padding:40px 28px; max-width:360px;
    text-align:center; box-shadow:0 1px 2px rgba(0,0,0,.04); }
  .dot { width:56px; height:56px; border-radius:50%; background:${color}; margin:0 auto 20px;
    display:flex; align-items:center; justify-content:center; color:#fff; font-size:28px; }
  p { font-size:15px; line-height:1.7; margin:0; }
</style></head><body>
  <div class="card"><div class="dot">${ok ? '✓' : '!'}</div><p>${escapeHtml(message)}</p></div>
</body></html>`;
}

module.exports = { createApp };
