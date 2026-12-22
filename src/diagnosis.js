'use strict';

// 診断（体質チェックなど）：ボタンで答える質問を順に出し、答えを数えてタイプを決め、
// タイプ別の結果を送り、そのタイプのタグを友だちに付ける（ステップ配信のタイプ別の出し分けに使う）。
// 2026-12-22 つぐみ漢方堂の「体質チェック（5問）」のために作成。中身はお店ごとに管理画面で設定する。
//
// 個人情報の扱い：保存するのは答えの記号（A/B/C…）と結果のタイプだけ。選択肢の文は残さない。
// 権限：すべての読み書きは tenant_id で絞る。postback の会話IDも、その店・その友だちの物しか受け付けない。
const { newId } = require('./sign');
const logger = require('./logger');
const friends = require('./friends');
const steps = require('./steps');

// ---- 上限（設定の大きさ・LINEの決まり） ----
const LIMITS = {
  types: [2, 5],          // タイプの数
  questions: [1, 10],     // 質問の数
  choices: [2, 5],        // 1問の選択肢の数
  buttons: 2,             // 結果に付けるボタン（もう一度、を除く）
};
const KEYS = ['A', 'B', 'C', 'D', 'E'];

const str = (v, max) => String(v == null ? '' : v).replace(/\r\n/g, '\n').trim().slice(0, max);

/**
 * 設定を検査して整える。問題があれば { error } を返す。
 * 入ってきた文はデータとして扱い、長さ・形・参照先（タイプの記号）を確かめる。
 */
function normalizeConfig(input) {
  const c = input && typeof input === 'object' ? input : {};
  const types = Array.isArray(c.types) ? c.types : [];
  if (types.length < LIMITS.types[0] || types.length > LIMITS.types[1]) return { error: `タイプは${LIMITS.types[0]}〜${LIMITS.types[1]}つにしてください` };
  const outTypes = [];
  const tagSeen = new Set();
  for (let i = 0; i < types.length; i++) {
    const t = types[i] || {};
    const name = str(t.name, 30);
    if (!name) return { error: `タイプ${i + 1}の名前を入れてください` };
    const tag = str(t.tag, 60) || `診断:${name}`;
    if (/,/.test(tag)) return { error: 'タグに「,」は使えません' };
    if (tagSeen.has(tag)) return { error: `タグ「${tag}」が重なっています` };
    tagSeen.add(tag);
    const resultText = str(t.result_text, 2000);
    if (!resultText) return { error: `「${name}」の結果の文を入れてください` };
    outTypes.push({ key: KEYS[i], name, short: str(t.short, 12) || name, tag, result_text: resultText });
  }
  const keys = outTypes.map((t) => t.key);

  const qs = Array.isArray(c.questions) ? c.questions : [];
  if (qs.length < LIMITS.questions[0] || qs.length > LIMITS.questions[1]) return { error: `質問は${LIMITS.questions[0]}〜${LIMITS.questions[1]}問にしてください` };
  const outQs = [];
  for (let i = 0; i < qs.length; i++) {
    const q = qs[i] || {};
    const text = str(q.text, 200);
    if (!text) return { error: `質問${i + 1}の文を入れてください` };
    const chs = Array.isArray(q.choices) ? q.choices : [];
    if (chs.length < LIMITS.choices[0] || chs.length > LIMITS.choices[1]) return { error: `質問${i + 1}の選択肢は${LIMITS.choices[0]}〜${LIMITS.choices[1]}つにしてください` };
    const outCh = [];
    for (let j = 0; j < chs.length; j++) {
      const ch = chs[j] || {};
      const label = str(ch.label, 40);
      if (!label) return { error: `質問${i + 1}の選択肢${j + 1}の文を入れてください` };
      const type = str(ch.type, 1).toUpperCase();
      if (!keys.includes(type)) return { error: `質問${i + 1}の選択肢${j + 1}の点が入るタイプを選んでください` };
      outCh.push({ label, type });
    }
    outQs.push({ text, choices: outCh });
  }

  const btns = Array.isArray(c.buttons) ? c.buttons.slice(0, LIMITS.buttons) : [];
  const outBtns = [];
  for (const b of btns) {
    const label = str(b && b.label, 20);
    if (!label) continue;
    if (b.uri) {
      const uri = str(b.uri, 1000);
      if (!/^https:\/\/[^\s]+$/.test(uri)) return { error: `ボタン「${label}」のリンクは https:// で始めてください` };
      outBtns.push({ label, uri });
    } else {
      outBtns.push({ label, text: str(b.text, 300) || label });
    }
  }

  return {
    config: {
      intro_text: str(c.intro_text, 500) || 'かんたんな質問に答えると、あなたのタイプが分かります。',
      start_label: str(c.start_label, 20) || 'チェックをはじめる',
      result_header: str(c.result_header, 200) || 'チェック、おつかれさまでした！',
      retry_label: str(c.retry_label, 20) || 'もう一度チェックする',
      types: outTypes,
      questions: outQs,
      buttons: outBtns,
    },
  };
}

function parseQuiz(row) {
  if (!row) return null;
  let config = null;
  try { config = JSON.parse(row.config_json); } catch { config = null; }
  return { ...row, config };
}

// ---- 診断 CRUD ----

function listQuizzes(db, tenantId) {
  return db.prepare('SELECT * FROM diag_quizzes WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId).map((q) => {
    const p = parseQuiz(q);
    p.stats = db.prepare(
      "SELECT COUNT(*) AS done, COUNT(DISTINCT line_user_id) AS people FROM diag_sessions WHERE tenant_id = ? AND quiz_id = ? AND status = 'done'"
    ).get(tenantId, q.id);
    return p;
  });
}

function getQuiz(db, tenantId, id) {
  return parseQuiz(db.prepare('SELECT * FROM diag_quizzes WHERE id = ? AND tenant_id = ?').get(id, tenantId));
}

function createQuiz(db, tenantId, { name, triggerKeyword, sendOnFollow, active, config }) {
  const n = normalizeConfig(config);
  if (n.error) return n;
  const id = newId('dq');
  const now = Date.now();
  db.prepare(
    `INSERT INTO diag_quizzes (id, tenant_id, name, trigger_keyword, send_on_follow, active, config_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, tenantId, str(name, 60) || '診断', str(triggerKeyword, 40) || null, sendOnFollow ? 1 : 0, active ? 1 : 0,
    JSON.stringify(n.config), now, now);
  return getQuiz(db, tenantId, id);
}

function updateQuiz(db, tenantId, id, fields) {
  const q = db.prepare('SELECT id FROM diag_quizzes WHERE id = ? AND tenant_id = ?').get(id, tenantId);
  if (!q) return null;
  const sets = [], vals = [];
  if (fields.name !== undefined) { sets.push('name = ?'); vals.push(str(fields.name, 60) || '診断'); }
  if (fields.triggerKeyword !== undefined) { sets.push('trigger_keyword = ?'); vals.push(str(fields.triggerKeyword, 40) || null); }
  if (fields.sendOnFollow !== undefined) { sets.push('send_on_follow = ?'); vals.push(fields.sendOnFollow ? 1 : 0); }
  if (fields.active !== undefined) { sets.push('active = ?'); vals.push(fields.active ? 1 : 0); }
  if (fields.config !== undefined) {
    const n = normalizeConfig(fields.config);
    if (n.error) return n;
    sets.push('config_json = ?'); vals.push(JSON.stringify(n.config));
  }
  if (sets.length) {
    sets.push('updated_at = ?'); vals.push(Date.now(), id, tenantId);
    db.prepare(`UPDATE diag_quizzes SET ${sets.join(', ')} WHERE id = ? AND tenant_id = ?`).run(...vals);
  }
  return getQuiz(db, tenantId, id);
}

/** 止める（消さない）。答えの記録は残す。 */
function deactivateQuiz(db, tenantId, id) {
  const info = db.prepare('UPDATE diag_quizzes SET active = 0, updated_at = ? WHERE id = ? AND tenant_id = ?').run(Date.now(), id, tenantId);
  return { stopped: info.changes };
}

// ---- 起動の探し方（webhookから） ----

function getKeywordQuiz(db, tenantId, text) {
  if (!text) return null;
  return parseQuiz(db.prepare(
    "SELECT * FROM diag_quizzes WHERE tenant_id = ? AND active = 1 AND trigger_keyword = ? ORDER BY created_at DESC LIMIT 1"
  ).get(tenantId, String(text).trim()));
}

function getFollowQuiz(db, tenantId) {
  return parseQuiz(db.prepare(
    'SELECT * FROM diag_quizzes WHERE tenant_id = ? AND active = 1 AND send_on_follow = 1 ORDER BY created_at DESC LIMIT 1'
  ).get(tenantId));
}

// ---- メッセージ組み立て ----

const COLOR = { main: '#B08554', sub: '#F3EDE4', text: '#6C6056', faint: '#968A7E', line: '#E8DED2' };

function bubble(bodyContents, footerContents) {
  const b = { type: 'bubble', size: 'kilo', body: { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '16px', contents: bodyContents } };
  if (footerContents && footerContents.length) b.footer = { type: 'box', layout: 'vertical', spacing: 'sm', paddingAll: '12px', contents: footerContents };
  return b;
}
const btn = (action, primary) => ({ type: 'button', style: primary ? 'primary' : 'secondary', height: 'sm', color: primary ? COLOR.main : COLOR.sub, action });

/** 案内（はじめるボタン付き）。 */
function buildIntroMessages(quiz) {
  const c = quiz.config;
  return [{
    type: 'flex', altText: c.intro_text.slice(0, 400),
    contents: bubble(
      [{ type: 'text', text: c.intro_text, wrap: true, size: 'md', color: COLOR.text }],
      [btn({ type: 'postback', label: c.start_label, data: `dg:s:${quiz.id}`, displayText: c.start_label }, true)]
    ),
  }];
}

/** 質問 i（0始まり）。選択肢は文が長くても折り返すよう、押せる枠（box）で作る。 */
function buildQuestionMessages(quiz, sessionId, i) {
  const c = quiz.config;
  const q = c.questions[i];
  const choices = q.choices.map((ch, j) => ({
    type: 'box', layout: 'vertical', paddingAll: '10px', cornerRadius: '6px', backgroundColor: COLOR.sub,
    action: { type: 'postback', label: ch.label.slice(0, 20), data: `dg:a:${sessionId}:${i}:${j}`, displayText: ch.label },
    contents: [{ type: 'text', text: ch.label, wrap: true, size: 'sm', color: COLOR.text }],
  }));
  const head = `質問 ${i + 1}／${c.questions.length}`;
  return [{
    type: 'flex', altText: `${head} ${q.text}`.slice(0, 400),
    contents: bubble([
      { type: 'text', text: head, size: 'xs', color: COLOR.faint },
      { type: 'text', text: q.text, wrap: true, weight: 'bold', size: 'md', color: COLOR.text },
      { type: 'separator', margin: 'md', color: COLOR.line },
      { type: 'box', layout: 'vertical', spacing: 'sm', margin: 'md', contents: choices },
    ]),
  }];
}

/**
 * 点を数えてタイプを決める。
 * 同点のときは、1問目で選んだタイプが同点の中にあればそれを優先し、なければ設定の順で先のもの。
 * @returns {{ counts: Object<string,number>, main: string, also: string[] }}
 */
function score(types, answers) {
  const counts = {};
  for (const t of types) counts[t.key] = 0;
  for (const a of answers) if (a in counts) counts[a]++;
  const top = Math.max(...Object.values(counts));
  const winners = types.map((t) => t.key).filter((k) => counts[k] === top);
  const main = winners.includes(answers[0]) ? answers[0] : winners[0];
  return { counts, main, also: winners.filter((k) => k !== main) };
}

function buildResultMessages(quiz, result) {
  const c = quiz.config;
  const total = c.questions.length;
  const byKey = Object.fromEntries(c.types.map((t) => [t.key, t]));
  const lines = c.types.map((t) => `${t.short} ${'●'.repeat(result.counts[t.key])}${'○'.repeat(Math.max(0, total - result.counts[t.key]))}`);
  let text = `${c.result_header}\n\n■ あなたの結果\n${lines.join('\n')}\n\nいちばん多かったのは「${byKey[result.main].name}」でした。`;
  if (result.also.length) text += `\n「${result.also.map((k) => byKey[k].name).join('」「')}」の傾向も、同じくらいありますね。`;

  const t = byKey[result.main];
  const footer = c.buttons.map((b, i) => btn(b.uri ? { type: 'uri', label: b.label, uri: b.uri } : { type: 'message', label: b.label, text: b.text }, i === 0));
  footer.push(btn({ type: 'postback', label: c.retry_label, data: `dg:s:${quiz.id}`, displayText: c.retry_label }, false));
  return [
    { type: 'text', text: text.slice(0, 5000) },
    {
      type: 'flex', altText: `${t.name}の結果`.slice(0, 400),
      contents: bubble([{ type: 'text', text: t.result_text, wrap: true, size: 'sm', color: COLOR.text }], footer),
    },
  ];
}

// ---- 実行 ----

/** 診断を始める：進行中の物は「やめた」にして、新しい会話を作り、1問目を返す。 */
function start(db, tenantId, lineUserId, quiz) {
  const now = Date.now();
  db.prepare(
    "UPDATE diag_sessions SET status = 'abandoned', updated_at = ? WHERE tenant_id = ? AND quiz_id = ? AND line_user_id = ? AND status = 'active'"
  ).run(now, tenantId, quiz.id, lineUserId);
  const id = newId('ds');
  db.prepare(
    `INSERT INTO diag_sessions (id, tenant_id, quiz_id, line_user_id, answers, status, started_at, updated_at)
     VALUES (?, ?, ?, ?, '', 'active', ?, ?)`
  ).run(id, tenantId, quiz.id, lineUserId, now, now);
  return buildQuestionMessages(quiz, id, 0);
}

/** 結果のタイプのタグを付ける。同じ診断の他タイプのタグは外す（受け直しで2タイプ分の配信が届かないように。2026-12-22 三上様の決定）。
 *  それ以外のタグには触らない。 */
function applyTypeTag(db, tenantId, lineUserId, quiz, typeKey) {
  const fr = db.prepare('SELECT id, tags FROM friends WHERE tenant_id = ? AND line_user_id = ?').get(tenantId, lineUserId);
  if (!fr) return null;
  const mine = new Set(quiz.config.types.map((t) => t.tag));
  const tag = quiz.config.types.find((t) => t.key === typeKey).tag;
  const list = String(fr.tags || '').split(',').map((s) => s.trim()).filter((s) => s && !mine.has(s));
  list.push(tag);
  friends.setTags(db, tenantId, fr.id, list);
  return tag;
}

/**
 * postback を処理する。data 形式:
 *   dg:s:<quizId>                       … はじめる／もう一度
 *   dg:a:<sessionId>:<質問番号>:<選択肢番号> … 答え
 * @returns {{ messages: object[], tag?: string, result?: object } | null}  null は「診断のpostbackではない」
 */
function handlePostback(db, tenant, lineUserId, data) {
  if (!data || typeof data !== 'string' || !data.startsWith('dg:')) return null;
  const parts = data.split(':');
  if (parts[1] === 's' && parts.length === 3) {
    const quiz = parseQuiz(db.prepare('SELECT * FROM diag_quizzes WHERE id = ? AND tenant_id = ? AND active = 1').get(parts[2], tenant.id));
    if (!quiz || !quiz.config) return { messages: [] };
    return { messages: start(db, tenant.id, lineUserId, quiz) };
  }
  if (parts[1] !== 'a' || parts.length !== 5) return { messages: [] };
  const [, , sessionId, qs, cs] = parts;
  const qi = Number(qs), ci = Number(cs);
  if (!Number.isInteger(qi) || !Number.isInteger(ci) || qi < 0 || ci < 0) return { messages: [] };

  // その店・その友だちの会話だけ受け付ける
  const s = db.prepare('SELECT * FROM diag_sessions WHERE id = ? AND tenant_id = ? AND line_user_id = ?').get(sessionId, tenant.id, lineUserId);
  if (!s) return { messages: [] };
  const quiz = parseQuiz(db.prepare('SELECT * FROM diag_quizzes WHERE id = ? AND tenant_id = ?').get(s.quiz_id, tenant.id));
  if (!quiz || !quiz.config || !quiz.active) return { messages: [] };
  if (s.status !== 'active') {
    // 終わった（または やり直した）チェックの古いボタン → 数えずに、もう一度の案内だけ返す
    return { messages: [{ type: 'text', text: 'このチェックは終わっています。もう一度するときは、下のボタンからどうぞ。',
      quickReply: { items: [{ type: 'action', action: { type: 'postback', label: quiz.config.retry_label, data: `dg:s:${quiz.id}`, displayText: quiz.config.retry_label } }] } }] };
  }
  const answers = s.answers ? s.answers.split('') : [];
  if (qi !== answers.length) return { messages: [] }; // 前の質問のボタン・二度押し → 数えない
  const q = quiz.config.questions[qi];
  const ch = q && q.choices[ci];
  if (!ch) return { messages: [] };
  answers.push(ch.type);
  const now = Date.now();

  if (answers.length < quiz.config.questions.length) {
    db.prepare('UPDATE diag_sessions SET answers = ?, updated_at = ? WHERE id = ?').run(answers.join(''), now, s.id);
    return { messages: buildQuestionMessages(quiz, s.id, answers.length) };
  }

  const result = score(quiz.config.types, answers);
  db.prepare("UPDATE diag_sessions SET answers = ?, status = 'done', result_key = ?, updated_at = ?, finished_at = ? WHERE id = ?")
    .run(answers.join(''), result.main, now, now, s.id);
  const tag = applyTypeTag(db, tenant.id, lineUserId, quiz, result.main);
  if (tag) {
    try { steps.enrollByTag(db, { tenantId: tenant.id, lineUserId, tag }); }
    catch (e) { logger.error('diag enroll error', { err: String((e && e.message) || e) }); }
  }
  logger.info('diag done', { tenant_id: tenant.id, quiz_id: quiz.id, result: result.main });
  return { messages: buildResultMessages(quiz, result), tag, result };
}

// ---- 見本（つぐみ漢方堂の体質チェック・2026-12-21 文章案。中身は藤原様の確認待ち） ----

function sampleTaishitsuConfig() {
  const note = '\n\n※体質の見立ては目安です。くわしくは、オンライン相談でお話をうかがいながら一緒に見ていきますね。';
  return {
    intro_text: 'かんたんな質問に5つ答えると、あなたの体質のタイプが分かります。1分ほどで終わりますよ。',
    start_label: '体質チェックをはじめる',
    result_header: 'チェック、おつかれさまでした！',
    retry_label: 'もう一度チェックする',
    types: [
      { name: 'ため込みタイプ', short: 'ため込み', tag: '体質:ため込み',
        result_text: '■ ため込みタイプ\n漢方でいう「水（すい）」のめぐりが、とどこおりがちなタイプです。\n夕方に足がむくむ、雨の日に体が重い、という方に多いタイプです。\n\n■ 食べ方のヒント\n・冷たい飲み物は、常温か温かいものに\n・汁物は、具だくさんにして温かく\n・味の濃いもの、甘いものは少しひかえめに\n\nできそうなものを、ひとつだけ試してみてくださいね。' + note },
      { name: 'ストレス食べタイプ', short: 'ストレス食べ', tag: '体質:ストレス食べ',
        result_text: '■ ストレス食べタイプ\n漢方でいう「気（き）」のめぐりが、とどこおりがちなタイプです。\nイライラすると甘いものに手がのびる、お腹が張りやすい、という方に多いタイプです。\n\n■ 食べ方のヒント\n・しそ、みつば、かんきつ類など、香りのよい食材をとり入れる\n・食べる時間を、だいたい決めておく\n・ひと口ごとに、ゆっくりかむ\n\nできそうなものを、ひとつだけ試してみてくださいね。' + note },
      { name: 'エネルギー不足タイプ', short: 'エネルギー不足', tag: '体質:エネルギー不足',
        result_text: '■ エネルギー不足タイプ\n漢方でいう「気（き）」が、足りなくなりがちなタイプです。\n疲れやすい、朝は食欲がない、少し食べただけでも太りやすい、という方に多いタイプです。\n\n■ 食べ方のヒント\n・朝ごはんは抜かずに、温かいものを少しでも\n・ごはんを減らしすぎない\n・冷たい生野菜ばかりにしない\n\nできそうなものを、ひとつだけ試してみてくださいね。' + note },
    ],
    questions: [
      ['体のことで、いちばん気になるのは？', ['むくみ・体の重だるさ', 'お腹の張り・ガスがたまる感じ', '疲れやすさ・やる気が出ない']],
      ['つい食べすぎてしまうのは、どんなとき？', ['甘いものや味の濃いものが、やめられない', 'イライラしたり、気持ちが落ち着かないとき', '疲れて、何か口に入れたくなるとき']],
      ['天気や季節で、体調が変わるのは？', ['雨の日や湿気の多い日に、体が重い', '気分の波で、体調も変わりやすい', '季節の変わり目に、どっと疲れが出る']],
      ['朝の様子に近いのは？', ['顔や手がむくんでいる', 'なんとなく気分がすっきりしない', '起きるのがつらく、食欲がない']],
      ['汗やお通じで、近いのは？', ['汗をかきにくい', '便秘と、ゆるいお通じをくり返しがち', '少し動いただけで、汗をかきやすい']],
    ].map(([text, labels]) => ({ text, choices: labels.map((label, j) => ({ label, type: KEYS[j] })) })),
    buttons: [{ label: 'オンライン相談について', text: 'オンライン相談' }],
  };
}

module.exports = {
  LIMITS, normalizeConfig, score,
  listQuizzes, getQuiz, createQuiz, updateQuiz, deactivateQuiz,
  getKeywordQuiz, getFollowQuiz,
  buildIntroMessages, buildQuestionMessages, buildResultMessages,
  start, handlePostback, applyTypeTag, sampleTaishitsuConfig,
};
