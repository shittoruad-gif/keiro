'use strict';

/**
 * 利用規約への同意（契約書の代わり・2026-12-23 三上様）。
 * 「いつ・だれが・どの版に」同意したかを残す。IPアドレスや端末情報は残さない。
 * 規約の文面を変えたら TERMS_VERSION も必ず変える（文面のハッシュも一緒に残る）。
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const config = require('./config');

const TERMS_VERSION = '2026-12-28';
const LEGAL = path.join(__dirname, '..', 'public', 'legal');
const TERMS_FILE = path.join(LEGAL, 'terms.html');

// 申し込みの種類（2026-12-23 三上様）。
//   keiro … 最初からKeiro。申し込んだ日から14日間無料（2026-12-28 三上様「全員14日間無料に戻して」）。そのあと月額9,800円。構築代は無料
//   light … ライト。専用URL（/signup?course=light）でご案内した方だけ。当日から月額4,980円・最低6か月。条件は利用規約＋特約（terms-light.html）
//   build … LINE構築。申込時に16,500円。Keiroが30日間無料で付き、31日目から月額9,800円（解約の連絡がなければ）
const COURSES = {
  keiro: {
    name: 'Keiroではじめる',
    price: '月額9,800円（税込）・最初の14日間は無料・構築代は無料・最低6か月',
    summary: [
      'お申し込みの日から14日間は無料で使えます（最初のお申し込みの1回だけ）。',
      '無料の間にクレジットカードを登録すると、登録の日の14日後に最初の月額9,800円（税込・1店舗あたり）のお支払いがあり、以後、毎月自動でお支払いが続きます。それまでに解約すれば、料金はかかりません。',
      '公式LINEの構築代は無料です（1店舗につき1回）。',
      '最低ご利用期間は6か月（月額のお支払い6回）です。途中で解約を申し込まれた場合は、6回目のお支払いのあとに自動で終わります。違約金はありません。',
      '納品後の修正は、1店舗につき月3回まで無料です。4回目からは有料で、先に見積りをお出しします。',
    ],
  },
  build: {
    name: 'LINE構築を頼む',
    price: '初回16,500円（税込）・Keiroが30日間無料',
    summary: [
      'お申し込みの日に、公式LINEの構築代16,500円（税込）をお支払いいただきます。',
      'お支払いの日を1日目として30日間、Keiroを無料で使えます（最初の構築のときの1回だけ）。',
      '30日目までに解約のご連絡がなければ、31日目に、登録したカードで月額9,800円（税込・1店舗あたり）のお支払いが自動で始まり、以後毎月続きます。',
      '30日目までに解約すれば、月額はかかりません。構築した公式LINEはそのまま使えます。',
      '納品後の修正は有料です（30日間の無料期間中も同じ）。1回のご依頼につき3,300円（税込）からで、先に見積りをお出しします。月額9,800円のお支払いが始まったあとは、月3回まで無料です。',
    ],
  },
  light: {
    hidden: true, // 一般の登録画面には出さない
    doc: { file: 'terms-light.html', path: '/terms/light', name: 'ライト特約' },
    name: 'ライト',
    price: '月額4,980円（税込）・無料期間なし・最低6か月',
    summary: [
      'お申し込みの日に最初の月額4,980円（税込・1店舗あたり）をお支払いいただき、以後、毎月自動でお支払いが続きます。無料期間はありません。',
      '最低ご利用期間は6か月（月額のお支払い6回）です。途中で解約を申し込まれた場合は、6回目のお支払いのあとに自動で終わります。違約金はありません。',
      '使える機能に制限があります。計測リンクは3本まで、ステップ配信は2件まで、一斉配信は月4回が目安です。受信箱・リマインダ・フォーム・会話ボット・広告への成果連携・詳しい分析・CSV出力などは使えません。',
      '公式LINEの構築代と、設定後の修正の費用は、月額に含まれません。ご希望のときは、先に見積りをお出しします。',
    ],
  },
};
// ライトの新しい受付は 2026-12-27 で終了。すでにライトの店舗の契約・画面・支払いは変えない。
// 開け直すときだけ、環境変数 LIGHT_SIGNUP_OPEN=true を入れる
const isClosed = (c) => c === 'light' && process.env.LIGHT_SIGNUP_OPEN !== 'true';
// どの申し込みにも共通
const COMMON = [
  '解約は、管理画面からいつでもお申し込みいただけます。お支払い済みの料金の返金や日割りはありません。',
];
const isCourse = (c) => Object.prototype.hasOwnProperty.call(COURSES, String(c));
const summaryFor = (course) => [...(isCourse(course) ? COURSES[course].summary : []), ...COMMON];
/** 画面に渡す形。専用URLの種類（hidden）は、それを名指しで開いたときだけ、それだけを返す */
const publicInfo = (wanted) => ({
  version: TERMS_VERSION,
  courses: Object.keys(COURSES)
    .filter((key) => (isCourse(wanted) && COURSES[wanted].hidden && !isClosed(wanted) ? key === wanted : !COURSES[key].hidden))
    .map((key) => ({ key, name: COURSES[key].name, price: COURSES[key].price, summary: summaryFor(key), doc: COURSES[key].doc ? { path: COURSES[key].doc.path, name: COURSES[key].doc.name } : null })),
});

/** 同意した文面のハッシュ。特約がある種類は、利用規約と特約を続けたもの */
function termsHash(course) {
  const h = crypto.createHash('sha256').update(fs.readFileSync(TERMS_FILE));
  if (isCourse(course) && COURSES[course].doc) h.update(fs.readFileSync(path.join(LEGAL, COURSES[course].doc.file)));
  return h.digest('hex');
}

function latest(db, tenantId) {
  return db.prepare('SELECT * FROM terms_acceptances WHERE tenant_id = ? ORDER BY accepted_at DESC, id DESC LIMIT 1').get(tenantId) || null;
}

function record(db, tenant, source, course, now = Date.now()) {
  db.prepare(
    'INSERT INTO terms_acceptances (tenant_id, email, version, doc_sha256, source, course, accepted_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(tenant.id, tenant.email, TERMS_VERSION, termsHash(course), source, course, now);
  return latest(db, tenant.id);
}

/**
 * ログイン後に同意画面を出すか。招待や店舗追加で作られ、まだ同意がない店舗だけ。
 * TERMS_REQUIRED_FROM（例 2027-01-10）より前からのお客様には出さない。未設定なら誰にも出さない。
 */
function needsAcceptance(db, tenant) {
  if (!tenant || tenant.role !== 'tenant') return false;
  const from = config.termsRequiredFrom;
  if (!from || tenant.created_at < from) return false;
  return !latest(db, tenant.id);
}

function receiptText(tenant, row) {
  const when = new Date(row.accepted_at).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' });
  return (
    `${tenant.name || 'ご担当者'} 様\n\n` +
    `Keiroの利用規約に同意いただきました。このメールは控えとして保管してください。\n\n` +
    `同意した日時：${when}\n規約の版：${row.version}\nメールアドレス：${tenant.email}\nお申し込み：${COURSES[row.course].name}（${COURSES[row.course].price}）\n\n` +
    `【主な内容】\n${summaryFor(row.course).map((s) => `・${s}`).join('\n')}\n\n` +
    `利用規約：${config.baseUrl}/terms\n${COURSES[row.course].doc ? `${COURSES[row.course].doc.name}：${config.baseUrl}${COURSES[row.course].doc.path}\n` : ''}\n──────────\n株式会社しっとる（Keiro）`
  );
}

/** 「Keiroではじめる」の無料期間（日）。カード登録のリンク（UNIVAPAY_LINK_URL_PRO＝14日後に初回の請求）と同じ日数にしておく */
const KEIRO_FREE_DAYS = 14;

/**
 * 申し込みの種類を店舗に付ける。
 * 「Keiroではじめる」は、この時点から14日間の無料期間を付ける（free:false＝店舗の追加などでは付けない）。
 * 「LINE構築」の30日は支払いを受けたときに付けるので、ここでは付けない。
 * パスコードなどで既に無料期間がある店舗の期間は縮めない。
 */
function setCourse(db, tenantId, course, now = Date.now(), { free = true } = {}) {
  const end = (course === 'keiro' && free) ? now + KEIRO_FREE_DAYS * 86400000 : now;
  db.prepare('UPDATE tenants SET course = ?, trial_ends_at = COALESCE(trial_ends_at, ?), updated_at = ? WHERE id = ?').run(course, end, now, tenantId);
  if (course === 'light') db.prepare("UPDATE tenants SET plan = 'light' WHERE id = ?").run(tenantId);
}

module.exports = { TERMS_VERSION, KEIRO_FREE_DAYS, COURSES, isCourse, isClosed, summaryFor, publicInfo, setCourse, termsHash, latest, record, needsAcceptance, receiptText };
