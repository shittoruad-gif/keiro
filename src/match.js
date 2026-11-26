'use strict';

const { isBotUa, isMetaIp } = require('./botua');

/**
 * 紐づけ（attribution）ロジック。
 *
 * スマホでは「広告クリック時のブラウザ」と「友だち追加後にclaimを開くLINEアプリ内ブラウザ」が
 * 別物で、Cookie も UserAgent も引き継がれない。概ね一致するのは IP アドレスのみ。
 * したがって精度を最優先に、次の優先順位で1件のクリックを選ぶ:
 *
 *   優先1 (claim): claimのCookieにクリックIDがあり、そのクリックが未紐づけならそれを使う。
 *                  同一ブラウザ（主にPC）のとき有効。最も確実。
 *   優先2 (ip)   : 同一IP かつ 未紐づけ かつ 直近 windowSec 秒以内 の最新クリック。スマホの主力経路。
 *   最終手段 (time): IPも取れない場合のみ、未紐づけ かつ 時間窓以内 の最新クリック（botのクリックは除外）。
 *
 * 重要な方針:
 *   - 通常は follow イベント時点で推定紐づけをしない（誤紐づけ防止）。本関数は claim 到達時に呼ぶ。
 *   - 例外は silent_mode のテナント（他ツールが応答している公式LINE＝claimあいさつを出せない）。
 *     この場合だけ follow 時点で time 突合を行う。窓は config.followMatchWindowSec で別に持ち、
 *     claim 経路の窓より短くする（誤紐づけを避けるため）。
 *     根拠: 2026-09-03の実測で、Moveactの友だち追加4件は4件とも
 *     計測リンクの人によるクリックと同じ分に発生していた。
 *   - UserAgent を含むデバイス指紋でのフォールバックは行わない（UAが変わって破綻するため）。
 *   - 候補が無ければ null（=未紐づけのまま放置）。再現率より精度を優先。
 *
 * @param {import('better-sqlite3').Database} db
 * @param {object} ctx
 * @param {string}      ctx.tenantId       テナントID（必須。突合は必ず同一テナント内）
 * @param {string|null} ctx.cookieClickId  claimリクエストのCookie keiro_cid
 * @param {string|null} ctx.ip             claimリクエストのIP
 * @param {number}      ctx.nowMs          現在時刻(ms)
 * @param {number}      ctx.windowSec      MATCH_WINDOW_SEC
 * @returns {{clickId: string, method: 'claim'|'ip'|'time'}|null}
 */
function findMatch(db, ctx) {
  const { tenantId, cookieClickId, ip, nowMs, windowSec } = ctx;
  const sinceMs = nowMs - windowSec * 1000;

  // 優先1: Cookieのクリックが存在し未紐づけなら採用（同一テナント内・時間窓非依存＝確実な同一ブラウザ）
  if (cookieClickId) {
    const click = db.prepare(
      'SELECT id FROM clicks WHERE id = ? AND tenant_id = ? AND matched = 0'
    ).get(cookieClickId, tenantId);
    if (click) return { clickId: click.id, method: 'claim' };
  }

  // 優先2: 同一テナント・同一IP・未紐づけ・時間窓以内の最新クリック
  if (ip) {
    const click = db.prepare(
      `SELECT id FROM clicks
       WHERE tenant_id = ? AND ip = ? AND matched = 0 AND created_at >= ?
       ORDER BY created_at DESC LIMIT 1`
    ).get(tenantId, ip, sinceMs);
    if (click) return { clickId: click.id, method: 'ip' };
  }

  // 最終手段: IPが取れない場合のみ、同一テナント内の時間窓だけで最新クリックに紐づけ。
  //
  // ここは claim を通れないケース（他ツールが応答している公式LINE＝silent_mode）でも使う。
  // その場合クリックの大半はSNSのプレビュー取得（bot）なので、**botのクリックは候補から外す**。
  // 外さないと、人が押したクリックではなく直前のプレビュー取得に紐づく。
  if (!ip) {
    const cands = db.prepare(
      `SELECT id, ua FROM clicks
       WHERE tenant_id = ? AND matched = 0 AND created_at >= ?
       ORDER BY created_at DESC LIMIT 50`
    ).all(tenantId, sinceMs);
    const click = cands.find((c) => !isBotUa(c.ua));
    if (click) return { clickId: click.id, method: 'time' };
  }

  return null;
}

/**
 * follow に対して紐づけを実行し、結果をDBに反映する（トランザクション）。
 * 紐づいたクリックは matched=1 にして二重紐づけを防ぐ。
 * @returns {{matched: boolean, clickId?: string, method?: string}}
 */
function applyMatch(db, follow, ctx) {
  const tx = db.transaction(() => {
    const m = findMatch(db, ctx);
    if (!m) {
      db.prepare(
        "UPDATE follows SET status = 'unmatched' WHERE id = ?"
      ).run(follow.id);
      return { matched: false };
    }
    // 二重紐づけ防止: 該当クリックを未紐づけのまま掴めた場合のみ確定
    const upd = db.prepare(
      'UPDATE clicks SET matched = 1 WHERE id = ? AND matched = 0'
    ).run(m.clickId);
    if (upd.changes !== 1) {
      // 競合で他のfollowに取られた → 未紐づけ扱い
      db.prepare(
        "UPDATE follows SET status = 'unmatched' WHERE id = ?"
      ).run(follow.id);
      return { matched: false };
    }
    db.prepare(
      `UPDATE follows
       SET click_id = ?, match_method = ?, status = 'matched', matched_at = ?
       WHERE id = ?`
    ).run(m.clickId, m.method, ctx.nowMs, follow.id);
    return { matched: true, clickId: m.clickId, method: m.method };
  });
  return tx();
}

/**
 * 友だち追加の時点での推定（あいさつの登録リンクが押されない人向け）。
 *
 * 2026-11-26 BORDERの実測: 14日の友だち追加29件のうち claim で紐づいたのは1件。
 * 登録リンクは追加の1〜5秒後に LINE のプレビュー取得で開かれるだけで、人が押すのは
 * 数時間〜数日後（30分の窓の外）か、押されない。一方、追加の直前3分に人のクリックが
 * あったのは16件で、うち14件はリンクが1種類だけだった。
 *
 * そこで follow 時に、直前 windowSec 秒の「人のクリック」（bot UA・MetaのIPを除く、未紐づけ）を見て、
 * **候補のリンクが1種類だけのときに限り** 最新のクリックへ紐づける（method='follow'）。
 * 複数のリンクが混ざるときは決めない（pending のまま＝後で claim が押されれば従来どおり紐づく）。
 * @returns {{matched: boolean, clickId?: string, method?: string, reason?: string}}
 */
function applyFollowHint(db, follow, ctx) {
  const { tenantId, nowMs, windowSec } = ctx;
  const tx = db.transaction(() => {
    const cands = db.prepare(
      `SELECT id, link_id, ip, ua FROM clicks
       WHERE tenant_id = ? AND matched = 0 AND created_at >= ? AND created_at <= ?
       ORDER BY created_at DESC LIMIT 100`
    ).all(tenantId, nowMs - windowSec * 1000, nowMs).filter((c) => !isBotUa(c.ua) && !isMetaIp(c.ip));
    if (!cands.length) return { matched: false, reason: 'no_click' };
    if (new Set(cands.map((c) => c.link_id)).size > 1) return { matched: false, reason: 'mixed_links' };
    const pick = cands[0];
    const upd = db.prepare('UPDATE clicks SET matched = 1 WHERE id = ? AND matched = 0').run(pick.id);
    if (upd.changes !== 1) return { matched: false, reason: 'race' };
    const f = db.prepare(
      `UPDATE follows SET click_id = ?, match_method = 'follow', status = 'matched', matched_at = ?
       WHERE id = ? AND status = 'pending'`
    ).run(pick.id, nowMs, follow.id);
    if (f.changes !== 1) { db.prepare('UPDATE clicks SET matched = 0 WHERE id = ?').run(pick.id); return { matched: false, reason: 'not_pending' }; }
    return { matched: true, clickId: pick.id, method: 'follow' };
  });
  return tx();
}

module.exports = { findMatch, applyMatch, applyFollowHint };
