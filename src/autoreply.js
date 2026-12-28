'use strict';

// キーワード自動応答。友だちからのテキストにキーワードが含まれれば自動返信。
const { newId } = require('./sign');

function listRules(db, tenantId) {
  return db.prepare('SELECT * FROM autoreplies WHERE tenant_id = ? ORDER BY created_at DESC').all(tenantId);
}

/** 付ける目印の形をそろえる（40文字まで・カンマは区切りに使うので外す）。空なら null */
const cleanTag = (t) => String(t || '').replace(/[,\n\r]/g, '').trim().slice(0, 40) || null;

function createRule(db, tenantId, { keyword, match_type, reply_text, active, audience_tag, add_tag }) {
  const id = newId('arp');
  db.prepare(
    `INSERT INTO autoreplies (id, tenant_id, keyword, match_type, reply_text, audience_tag, add_tag, active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(id, tenantId, String(keyword || '').trim(), match_type === 'exact' ? 'exact' : 'contains',
    String(reply_text || ''), audience_tag ? String(audience_tag).trim() : null, cleanTag(add_tag),
    active === false ? 0 : 1, Date.now());
  return db.prepare('SELECT * FROM autoreplies WHERE id = ?').get(id);
}

function updateRule(db, tenantId, id, fields) {
  const r = db.prepare('SELECT id FROM autoreplies WHERE id=? AND tenant_id=?').get(id, tenantId);
  if (!r) return null;
  const sets = [], vals = [];
  if (fields.keyword !== undefined) { sets.push('keyword=?'); vals.push(String(fields.keyword).trim()); }
  if (fields.match_type !== undefined) { sets.push('match_type=?'); vals.push(fields.match_type === 'exact' ? 'exact' : 'contains'); }
  if (fields.reply_text !== undefined) { sets.push('reply_text=?'); vals.push(String(fields.reply_text)); }
  if (fields.audience_tag !== undefined) { sets.push('audience_tag=?'); vals.push(fields.audience_tag ? String(fields.audience_tag).trim() : null); }
  if (fields.add_tag !== undefined) { sets.push('add_tag=?'); vals.push(cleanTag(fields.add_tag)); }
  if (fields.active !== undefined) { sets.push('active=?'); vals.push(fields.active ? 1 : 0); }
  // 返事に付ける写真（料金表など）。https のURLだけ受け付け、空なら外す（2026-10-14 BORDER様の料金表）
  if (fields.image_url !== undefined) { const u = String(fields.image_url || '').trim(); sets.push('image_url=?'); vals.push(/^https:\/\//.test(u) ? u : null); }
  if (sets.length) { vals.push(id); db.prepare(`UPDATE autoreplies SET ${sets.join(', ')} WHERE id=?`).run(...vals); }
  return db.prepare('SELECT * FROM autoreplies WHERE id = ?').get(id);
}

function deleteRule(db, tenantId, id) {
  const info = db.prepare('DELETE FROM autoreplies WHERE id=? AND tenant_id=?').run(id, tenantId);
  return { deleted: info.changes };
}

/**
 * 受信テキストに一致する有効ルールの返信文を返す（なければnull）。
 * タグ別出し分け: lineUserId を渡すと、友だちのタグに合う「対象タグ」付きルールを優先。
 * 対象タグ付きルールは、そのタグを持たない友だちには発火しない（タグ無しルールがフォールバック）。
 */
/** findRule の文面だけ版（従来の呼び出し元用）。 */
function findReply(db, tenantId, text, lineUserId) {
  const r = findRule(db, tenantId, text, lineUserId);
  return r ? r.reply_text : null;
}

/** 当たったルール（行ごと）。写真つきの返事（image_url）に使う。 */
function findRule(db, tenantId, text, lineUserId) {
  if (!text) return null;
  let friendTags = [];
  if (lineUserId) {
    const fr = db.prepare('SELECT tags FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenantId, lineUserId);
    friendTags = String((fr && fr.tags) || '').split(',').map((s) => s.trim()).filter(Boolean);
  }
  const rules = db.prepare("SELECT * FROM autoreplies WHERE tenant_id=? AND active=1 ORDER BY created_at").all(tenantId);
  // 優先順: タグ一致 ＞ 完全一致 ＞ 部分一致（同順位は先に作ったルール）。
  // リッチメニューのボタン文言（完全一致）が、汎用キーワード（部分一致）に負けないようにする。
  let exactHit = null;
  let fallback = null;
  for (const r of rules) {
    const kw = (r.keyword || '').trim();
    if (!kw) continue;
    const isExact = r.match_type === 'exact';
    const hit = isExact ? text.trim() === kw : text.includes(kw);
    if (!hit) continue;
    if (r.audience_tag) {
      if (friendTags.includes(r.audience_tag)) return r; // タグ一致＝最優先
      continue; // タグ不一致＝このルールは対象外
    }
    if (isExact && exactHit === null) exactHit = r;
    if (fallback === null) fallback = r;
  }
  return exactHit !== null ? exactHit : fallback;
}

/**
 * 当たったルールに「付ける目印」があれば、送ってきた友だちに付け、その目印向けのステップ配信へ登録する。
 * 店頭のQR・NFCタグの言葉（例「来店しました」）で「来店済み」を付けるためのもの（2026-12-28）。
 * 思わぬ会話で目印が付かないよう、完全一致のルールのときだけ働く。友だちの記録が無ければ何もしない。
 * @returns {boolean} 新しく付けたら true（すでに持っていれば false）
 */
function applyTag(db, tenantId, lineUserId, rule) {
  if (!rule || !rule.add_tag || rule.match_type !== 'exact' || !lineUserId) return false;
  const fr = db.prepare('SELECT id, tags FROM friends WHERE tenant_id=? AND line_user_id=?').get(tenantId, lineUserId);
  if (!fr) return false;
  const set = new Set(String(fr.tags || '').split(',').map((s) => s.trim()).filter(Boolean));
  if (set.has(rule.add_tag)) return false;
  set.add(rule.add_tag);
  require('./friends').setTags(db, tenantId, fr.id, Array.from(set));
  require('./steps').enrollByTag(db, { tenantId, lineUserId, tag: rule.add_tag });
  return true;
}

module.exports = { listRules, createRule, updateRule, deleteRule, findReply, findRule, applyTag };
