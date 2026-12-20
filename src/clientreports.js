'use strict';

/**
 * お客様レポート（週ごと・毎月25日）。共通仕様: CODE/お客様レポート_仕様.md（2026-12-03）
 *
 *   ① 週ごとのレポート … 院の管理画面で、週（月〜日・日本時間）を選んで数字を見る。
 *   ② 月曜9:00          … 契約中の院へ、通知ハブ /notify で「今週のレポートができました」＋画面のURLだけ送る。
 *   ③ 25日7:00          … 契約中の院ごとに、期間の数字と「改善の種」を通知ハブ POST /drafts に登録する。
 *                          お客様へ送るのは通知ハブ側で三上様がOKを押してから（ここでは送らない）。
 *
 * 守ること:
 *   ・数字はすべて tenant_id で絞る（他院の数字を混ぜない）。
 *   ・通知ハブへ渡すのは数字と店舗単位の事実だけ。友だちの名前・LINEのID・本文などは渡さない。
 *   ・KEIRO_REPORTS_PAUSED=1（または REPORTS_PAUSED=1）で②③を止める。①の画面は止めない。
 *   ・既存の月次レポート（毎月1日・src/report.js）とは別物。あちらは変えない。
 *   ・clicks / follows は保存期間（RETENTION_DAYS）を過ぎると消えるので、長い期間の数字は friends から数える。
 */
const config = require('./config');
const logger = require('./logger');
const billing = require('./billing');
const notifyhub = require('./notifyhub');
const { newId } = require('./sign');

const DAY = 24 * 3600 * 1000;
const WEEK = 7 * DAY;
// 日本は夏時間が無いので、サーバーのTZ設定に頼らず +9時間で固定して計算する
const JST_OFFSET = 9 * 3600 * 1000;

// ---- 設定（ここ1か所で変える） ----------------------------------------------
const SETTINGS = {
  weeklyNoticeDow: 1,        // 月曜
  weeklyNoticeHour: 9,       // 9:00（日本時間）
  monthlyDraftDay: 25,       // 25日
  monthlyDraftHour: 7,       // 7:00（日本時間）
  monthlyDraftLastDay: 27,   // サーバーが止まっていた場合の取りこぼしは27日まで拾う
  // 25日の報告の期間。'prev25'＝前月25日〜当月24日（既定）／'month1'＝当月1日〜24日（三上様に確認待ち）
  // 環境変数 KEIRO_REPORT25_PERIOD で上書きできる。
  monthlyPeriodMode: process.env.KEIRO_REPORT25_PERIOD || 'prev25',
  // 失敗・未連携のときの再試行の間隔と上限（同じ週・同じ期間の中だけ）
  retryIntervalMs: 6 * 3600 * 1000,
  maxAttempts: 8,
  // 画面で遡れる最大の週数（約2年）
  maxWeeksBack: 104,
};

// ---- 改善の種の判定の基準値（ここにまとめる） ------------------------------------
const FINDING_RULES = {
  // 広告との結び付き率が低い: 計測リンクのクリックがあり、友だちも増えているのに、経路が分かった割合が低い
  lowMatchRate: { minClicks: 20, minFriends: 5, maxRate: 0.5 },
  // 友だち追加が前の期間より大きく減った
  friendsDrop: { minPrev: 10, maxRatio: 0.7 },
  // 配信していない（友だちがある程度いるのに、一斉配信もステップ配信も0通）
  noDelivery: { minFriendsTotal: 20 },
  // フォームを用意しているのに回答が0件
  noFormAnswers: { minActiveForms: 1 },
  maxFindings: 3,
};

function paused() {
  return process.env.KEIRO_REPORTS_PAUSED === '1' || process.env.REPORTS_PAUSED === '1';
}

// ---- 日付（日本時間） -------------------------------------------------------
/** epoch ms → 日本時間の {y, m(1-12), d, dow(0=日), h} */
function jstParts(ms) {
  const x = new Date(ms + JST_OFFSET);
  return { y: x.getUTCFullYear(), m: x.getUTCMonth() + 1, d: x.getUTCDate(), dow: x.getUTCDay(), h: x.getUTCHours() };
}
/** 日本時間のその日0:00 の epoch ms */
function jstMidnight(y, m, d) {
  return Date.UTC(y, m - 1, d) - JST_OFFSET;
}
const pad2 = (n) => String(n).padStart(2, '0');
function ymdOf(ms) {
  const p = jstParts(ms);
  return `${p.y}-${pad2(p.m)}-${pad2(p.d)}`;
}
/** 'YYYY-MM-DD' を厳しく読む。違えば null */
function parseYmd(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const ms = jstMidnight(y, mo, d);
  if (ymdOf(ms) !== s) return null; // 2026-02-31 などを弾く
  return ms;
}
/** その時刻を含む週の月曜0:00（日本時間）の epoch ms */
function weekStart(ms) {
  const p = jstParts(ms);
  const back = (p.dow + 6) % 7; // 月曜=0
  return jstMidnight(p.y, p.m, p.d) - back * DAY;
}
const mdLabel = (ms) => { const p = jstParts(ms); return `${p.m}/${p.d}`; };

// ---- 契約中の判定（既存の月次レポートと同じ＋課金の状態） ----------------------
function contractedTenants(db) {
  const rows = db.prepare("SELECT * FROM tenants WHERE role='tenant' AND status='active'").all();
  return rows.filter((t) => {
    try {
      const st = billing.subscriptionState(db, t);
      return st.status === 'active' || st.status === 'trialing';
    } catch { return false; }
  });
}

// ---- 集計（tenant_id で必ず絞る） ---------------------------------------------
/**
 * [start, end) の数字。個人を特定できる項目は返さない（件数だけ）。
 * clicks は保存期間を過ぎると消えるため、その期間に掛かるときは null を返す（0と区別する）。
 */
function periodStats(db, tenantId, start, end, now) {
  const one = (sql, ...a) => db.prepare(sql).get(tenantId, ...a).n;
  const friendsAdded = one('SELECT COUNT(*) n FROM friends WHERE tenant_id=? AND created_at>=? AND created_at<?', start, end);
  const attributed = one(
    "SELECT COUNT(*) n FROM friends WHERE tenant_id=? AND created_at>=? AND created_at<? AND source_media IS NOT NULL AND source_media<>''",
    start, end
  );
  const retentionCut = config.retentionDays > 0 ? (now || Date.now()) - config.retentionDays * DAY : -Infinity;
  const clicksKnown = start >= retentionCut;
  const clicks = clicksKnown
    ? one('SELECT COUNT(*) n FROM clicks WHERE tenant_id=? AND created_at>=? AND created_at<? AND keiro_human(ua, ip) = 1', start, end)
    : null;
  const broadcastMsgs = db.prepare(
    "SELECT COALESCE(SUM(sent_count),0) n FROM broadcasts WHERE tenant_id=? AND status='sent' AND COALESCE(updated_at,created_at)>=? AND COALESCE(updated_at,created_at)<?"
  ).get(tenantId, start, end).n;
  const broadcasts = one(
    "SELECT COUNT(*) n FROM broadcasts WHERE tenant_id=? AND status='sent' AND COALESCE(updated_at,created_at)>=? AND COALESCE(updated_at,created_at)<?",
    start, end
  );
  const stepSends = one('SELECT COUNT(*) n FROM step_sends WHERE tenant_id=? AND ok=1 AND created_at>=? AND created_at<?', start, end);
  return {
    friends_added: friendsAdded,
    attributed,
    match_rate: friendsAdded > 0 ? attributed / friendsAdded : null,
    clicks,
    broadcasts,
    broadcast_msgs: broadcastMsgs,
    step_sends: stepSends,
    delivered: broadcastMsgs + stepSends,
    form_answers: one('SELECT COUNT(*) n FROM form_answers WHERE tenant_id=? AND created_at>=? AND created_at<?', start, end),
    url_clicks: one('SELECT COUNT(*) n FROM url_clicks WHERE tenant_id=? AND created_at>=? AND created_at<?', start, end),
    inbox_in: one("SELECT COUNT(*) n FROM inbox_messages WHERE tenant_id=? AND direction='in' AND created_at>=? AND created_at<?", start, end),
  };
}

function mediaBreakdown(db, tenantId, start, end) {
  return db.prepare(
    `SELECT COALESCE(NULLIF(source_media, ''), '不明') AS media, COUNT(*) AS n
       FROM friends WHERE tenant_id = ? AND created_at >= ? AND created_at < ?
      GROUP BY media ORDER BY n DESC`
  ).all(tenantId, start, end);
}

const MEDIA_LABELS = {
  meta: 'Meta広告（Instagram・Facebook）', tiktok: 'TikTok広告', google: 'Google広告',
  yahoo: 'Yahoo!広告', line: 'LINE広告', other: 'その他', '不明': '経路が分からない',
};
const mediaLabel = (m) => MEDIA_LABELS[String(m).toLowerCase()] || MEDIA_LABELS[m] || String(m);

/**
 * 週ごとのレポート（画面用）。weekYmd は週の中のどの日でもよく、月曜にそろえる。
 * 未来の週・登録より前の週は遡れる範囲の外として error を返す。
 */
function buildWeeklyReport(db, tenant, weekYmd, now) {
  now = now || Date.now();
  const thisWeek = weekStart(now);
  const lastWeek = thisWeek - WEEK;
  let start = lastWeek; // 既定は「先週」（月曜の朝に確定した週）
  if (weekYmd) {
    const ms = parseYmd(weekYmd);
    if (ms == null) return { error: '週の指定が正しくありません', status: 400 };
    start = weekStart(ms);
  }
  const earliest = Math.max(weekStart(tenant.created_at || now), thisWeek - SETTINGS.maxWeeksBack * WEEK);
  if (start > thisWeek) return { error: 'まだ来ていない週です', status: 400 };
  if (start < earliest) start = earliest;
  const end = start + WEEK;
  const cur = periodStats(db, tenant.id, start, end, now);
  const prev = start - WEEK >= weekStart(tenant.created_at || now) ? periodStats(db, tenant.id, start - WEEK, start, now) : null;
  const media = mediaBreakdown(db, tenant.id, start, end);
  const prevMedia = prev ? mediaBreakdown(db, tenant.id, start - WEEK, start) : [];
  const prevMap = new Map(prevMedia.map((r) => [r.media, r.n]));
  return {
    week: { from: ymdOf(start), to: ymdOf(end - DAY), label: `${mdLabel(start)}〜${mdLabel(end - DAY)}` },
    in_progress: start === thisWeek, // 今週は集計中
    prev_week: start - WEEK >= earliest ? ymdOf(start - WEEK) : null,
    next_week: start + WEEK <= thisWeek ? ymdOf(start + WEEK) : null,
    latest_week: ymdOf(lastWeek >= earliest ? lastWeek : thisWeek),
    earliest_week: ymdOf(earliest),
    stats: cur,
    prev: prev,
    friends_diff: prev ? cur.friends_added - prev.friends_added : null,
    friends_ratio: prev && prev.friends_added > 0 ? cur.friends_added / prev.friends_added : null,
    media: media.map((r) => ({ media: r.media, label: mediaLabel(r.media), n: r.n, prev: prevMap.has(r.media) ? prevMap.get(r.media) : 0 })),
    clicks_note: cur.clicks == null ? `クリック数は保存期間（${config.retentionDays}日）を過ぎたため表示していません` : null,
  };
}

// ---- ② 月曜9:00 のお知らせ ----------------------------------------------------
function weeklyNoticeText(weekStartMs) {
  const label = `${mdLabel(weekStartMs)}〜${mdLabel(weekStartMs + WEEK - DAY)}`;
  return [
    'お世話になっております。',
    `今週のレポートができました（${label}の週のKeiroの数字です）。`,
    '下のページからご覧いただけます。',
    weeklyReportUrl(ymdOf(weekStartMs)),
    'よろしくお願いいたします。',
  ].join('\n');
}
function weeklyReportUrl(weekYmd) {
  return `${config.baseUrl}/app?week=${encodeURIComponent(weekYmd)}#home`;
}

function shouldRetry(row, now) {
  if (!row) return true;
  if (row.status === 'sent' || row.status === 'already') return false;
  if (row.attempts >= SETTINGS.maxAttempts) return false;
  return now - (row.last_attempt_at || 0) >= SETTINGS.retryIntervalMs;
}

function upsertAttempt(db, table, keyCol, tenantId, key, status, detail, now) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE tenant_id=? AND ${keyCol}=?`).get(tenantId, key);
  if (row) {
    db.prepare(`UPDATE ${table} SET status=?, detail=?, attempts=attempts+1, last_attempt_at=?, sent_at=COALESCE(sent_at, ?) WHERE id=?`)
      .run(status, detail || null, now, status === 'sent' ? now : null, row.id);
  } else {
    db.prepare(`INSERT INTO ${table} (id, tenant_id, ${keyCol}, status, detail, attempts, last_attempt_at, sent_at, created_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)`)
      .run(newId('crp'), tenantId, key, status, detail || null, now, status === 'sent' ? now : null, now);
  }
}

let lastPausedLog = '';
function logPausedOnce(kind, key) {
  const k = kind + ':' + key;
  if (lastPausedLog === k) return;
  lastPausedLog = k;
  logger.info('お客様レポートは止めています（KEIRO_REPORTS_PAUSED / REPORTS_PAUSED）', { kind, key });
}

/** 宛先コードが無ければ作る（空の欄を埋めるだけ。入っている院はそのまま） */
async function ensureCode(db, hub, t) {
  if (t.notify_code) return t;
  try { await hub.ensureRecipient(db, t); } catch (e) { logger.warn('通知ハブの宛先作成に失敗', { tenant_id: t.id, err: String((e && e.message) || e) }); }
  return db.prepare('SELECT * FROM tenants WHERE id=?').get(t.id);
}

/**
 * 定期で呼ばれる（10分ごと）。月曜9:00以降〜その週の日曜まで、先週分のお知らせを未送信の院へ送る。
 * 週が変わったら、送れなかった前の週の分は送らない（古いお知らせを後から届けない）。
 */
async function processWeeklyNotices(db, opts = {}) {
  const now = opts.now || Date.now();
  const hub = opts.hub || notifyhub;
  const thisWeek = weekStart(now);
  const due = now >= thisWeek + (SETTINGS.weeklyNoticeHour * 3600 * 1000); // 月曜9:00以降
  if (!due) return { sent: 0, reason: 'not_due' };
  const target = thisWeek - WEEK;
  const key = ymdOf(target);
  if (paused()) { logPausedOnce('weekly', key); return { sent: 0, paused: true }; }
  if (!hub.enabled()) return { sent: 0, reason: 'hub_disabled' };

  let sent = 0;
  const results = [];
  for (const t0 of contractedTenants(db)) {
    if ((t0.created_at || 0) >= target + WEEK) continue; // その週の時点で未登録
    const row = db.prepare('SELECT * FROM weekly_report_notices WHERE tenant_id=? AND week=?').get(t0.id, key);
    if (!shouldRetry(row, now)) continue;
    let status = 'error', detail = null;
    try {
      const t = await ensureCode(db, hub, t0);
      const r = await hub.notify(t, weeklyNoticeText(target), `keiro:weekly:${key}`);
      if (r.sent) status = 'sent';
      else if (r.reason === '送信済み') status = 'already';
      else if (r.reason === '未連携' || r.reason === '宛先コード未発行') status = 'no_recipient';
      detail = r.reason || null;
    } catch (e) {
      detail = String((e && e.message) || e).slice(0, 200);
    }
    upsertAttempt(db, 'weekly_report_notices', 'week', t0.id, key, status, detail, now);
    if (status === 'sent') sent++;
    results.push({ tenant_id: t0.id, status });
    logger.info('週のレポートのお知らせ', { tenant_id: t0.id, week: key, status });
  }
  return { sent, week: key, results };
}

// ---- ③ 25日7:00 の下書き登録 ---------------------------------------------------
/** その月の25日の報告の期間。from/to は日本時間の日付（to を含む） */
function monthlyPeriod(now, mode) {
  mode = mode || SETTINGS.monthlyPeriodMode;
  const p = jstParts(now);
  let start;
  if (mode === 'month1') start = jstMidnight(p.y, p.m, 1);
  else start = jstMidnight(p.m === 1 ? p.y - 1 : p.y, p.m === 1 ? 12 : p.m - 1, 25);
  const end = jstMidnight(p.y, p.m, 25); // 24日24:00
  const len = end - start;
  return { start, end, prevStart: start - len, prevEnd: start, from: ymdOf(start), to: ymdOf(end - DAY) };
}

function pctText(x) { return x == null ? '-' : `${Math.round(x * 100)}%`; }

/** 決まった判定で改善の種を選ぶ（最大3つ・この順で優先）。数字と店舗単位の事実だけ。 */
function selectFindings(cur, prev, ctx) {
  const R = FINDING_RULES;
  const out = [];
  if (cur.clicks != null && cur.clicks >= R.lowMatchRate.minClicks && cur.friends_added >= R.lowMatchRate.minFriends
      && cur.match_rate != null && cur.match_rate < R.lowMatchRate.maxRate) {
    out.push({
      id: 'keiro.low_match_rate',
      fact: `計測リンクが${cur.clicks}回押された期間に増えた友だち${cur.friends_added}人のうち、どの広告・リンクから来たか分かったのは${pctText(cur.match_rate)}でした`,
      suggestion: '友だち追加のあとに届く最初のあいさつに、登録リンクを押していただく一言を入れる',
    });
  }
  if (prev && prev.friends_added >= R.friendsDrop.minPrev && cur.friends_added < prev.friends_added * R.friendsDrop.maxRatio) {
    out.push({
      id: 'keiro.friends_drop',
      fact: `友だち追加が前の期間の${prev.friends_added}人から${cur.friends_added}人に減りました`,
      suggestion: '店頭のQRコードの掲示と、広告・投稿のリンク先がLINEの登録になっているかを見直す',
    });
  }
  if (ctx.friendsTotal >= R.noDelivery.minFriendsTotal && cur.delivered === 0) {
    out.push({
      id: 'keiro.no_delivery',
      fact: `友だちが${ctx.friendsTotal}人いますが、この期間は一斉配信もステップ配信も送っていませんでした`,
      suggestion: '月に1回、空き状況やお知らせを一斉配信で送る',
    });
  }
  if (ctx.activeForms >= R.noFormAnswers.minActiveForms && cur.form_answers === 0) {
    out.push({
      id: 'keiro.no_form_answers',
      fact: `フォームを${ctx.activeForms}件用意していますが、この期間の回答は0件でした`,
      suggestion: 'フォームのリンクを友だち追加のあいさつやリッチメニューに入れる',
    });
  }
  return out.slice(0, R.maxFindings);
}

function buildDraftBody(db, tenant, now) {
  const per = monthlyPeriod(now);
  const cur = periodStats(db, tenant.id, per.start, per.end, now);
  const prev = periodStats(db, tenant.id, per.prevStart, per.prevEnd, now);
  const friendsTotal = db.prepare('SELECT COUNT(*) n FROM friends WHERE tenant_id=?').get(tenant.id).n;
  const activeForms = db.prepare('SELECT COUNT(*) n FROM forms WHERE tenant_id=? AND active=1').get(tenant.id).n;
  const metrics = [
    { label: '友だち追加', value: cur.friends_added, prev: prev.friends_added, unit: '人' },
    { label: 'どこから来たか分かった友だち', value: cur.attributed, prev: prev.attributed, unit: '人' },
    { label: '広告・リンクとの結び付き率', value: cur.match_rate == null ? null : Math.round(cur.match_rate * 100), prev: prev.match_rate == null ? null : Math.round(prev.match_rate * 100), unit: '%' },
    { label: '自動でお送りしたメッセージ', value: cur.delivered, prev: prev.delivered, unit: '通' },
    { label: 'フォーム回答', value: cur.form_answers, prev: prev.form_answers, unit: '件' },
    { label: 'メッセージ内リンクのタップ', value: cur.url_clicks, prev: prev.url_clicks, unit: '回' },
    { label: 'お客さまからのメッセージ', value: cur.inbox_in, prev: prev.inbox_in, unit: '件' },
  ];
  if (cur.clicks != null) metrics.splice(1, 0, { label: '計測リンクのクリック', value: cur.clicks, prev: prev.clicks, unit: '回' });
  return {
    code: tenant.notify_code,
    service: 'keiro',
    period: { from: per.from, to: per.to },
    title: `Keiro 1か月のレポート（${mdLabel(per.start)}〜${mdLabel(per.end - DAY)}）`,
    metrics,
    findings: selectFindings(cur, prev, { friendsTotal, activeForms }),
    reportUrl: `${config.baseUrl}/app?week=${ymdOf(weekStart(per.end - DAY))}#home`,
  };
}

/** 定期で呼ばれる（10分ごと）。25日7:00〜27日の間に、未登録の院の下書きを通知ハブへ登録する。 */
async function processMonthlyDrafts(db, opts = {}) {
  const now = opts.now || Date.now();
  const hub = opts.hub || notifyhub;
  const p = jstParts(now);
  const due = (p.d === SETTINGS.monthlyDraftDay && p.h >= SETTINGS.monthlyDraftHour)
    || (p.d > SETTINGS.monthlyDraftDay && p.d <= SETTINGS.monthlyDraftLastDay);
  if (!due) return { registered: 0, reason: 'not_due' };
  const per = monthlyPeriod(now);
  if (paused()) { logPausedOnce('monthly', per.from); return { registered: 0, paused: true }; }
  if (!hub.enabled()) return { registered: 0, reason: 'hub_disabled' };

  let registered = 0;
  const results = [];
  for (const t0 of contractedTenants(db)) {
    if ((t0.created_at || 0) >= per.end) continue;
    const row = db.prepare('SELECT * FROM monthly_report_drafts WHERE tenant_id=? AND period_from=?').get(t0.id, per.from);
    if (!shouldRetry(row, now)) continue;
    let status = 'error', detail = null;
    try {
      const t = await ensureCode(db, hub, t0);
      if (!t.notify_code) { status = 'no_recipient'; detail = '宛先コード未発行'; }
      else {
        const r = await hub.submitDraft(buildDraftBody(db, t, now));
        if (r.ok) status = 'sent';
        else if (r.status === 409) status = 'already';
        detail = r.ok ? null : `HTTP ${r.status}`;
      }
    } catch (e) {
      detail = String((e && e.message) || e).slice(0, 200);
    }
    upsertAttempt(db, 'monthly_report_drafts', 'period_from', t0.id, per.from, status, detail, now);
    if (status === 'sent') registered++;
    results.push({ tenant_id: t0.id, status });
    logger.info('25日の報告の下書きを登録', { tenant_id: t0.id, period: per.from, status });
  }
  return { registered, period: { from: per.from, to: per.to }, results };
}

module.exports = {
  SETTINGS, FINDING_RULES, paused,
  jstParts, ymdOf, parseYmd, weekStart, monthlyPeriod,
  periodStats, buildWeeklyReport, weeklyNoticeText, weeklyReportUrl,
  selectFindings, buildDraftBody,
  processWeeklyNotices, processMonthlyDrafts, contractedTenants,
};
