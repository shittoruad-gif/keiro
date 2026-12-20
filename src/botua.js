'use strict';

/**
 * クローラー（bot）判定。
 *
 * 計測リンクをSNSに貼ると、人が押す前にプラットフォーム側のプレビュー取得が走る。
 * 2026-09-03の実測では、Moveactの計測リンク2,582クリックのうち **98.7%（2,548件）が
 * facebookexternalhit 等のbot** だった。これを人のクリックと混ぜると、
 * 「2,582クリックで登録2件」のような実態とかけ離れた数字になる。
 *
 * いまはこの判定を「友だち追加とクリックの突合」でのみ使う。
 * bot のクリックを突合候補に入れると、人が押したクリックではなく
 * 直前のプレビュー取得に紐づいてしまうため。
 * （ダッシュボードのクリック数表示は現状のまま。表示の扱いは別途判断する）
 */
const BOT_UA_RE =
  /facebookexternalhit|meta-externalagent|curl|wget|bot\b|crawler|spider|preview|python-requests|okhttp|Go-http|node-fetch|axios|HeadlessChrome|Slackbot|Twitterbot|LinkedInBot|Discordbot|WhatsApp|TelegramBot|Applebot|bingbot|Googlebot|WordPress\/|Chrome-Lighthouse|PageSpeed/i;

/** UA文字列が bot と判定できるか（UAが無い場合も bot 扱い＝人のタップとは見なさない） */
function isBotUa(ua) {
  const s = String(ua || '');
  if (!s.trim()) return true;
  // 2026-12-21：中身が「Mozilla/5.0」だけのUAは、ブラウザではなく自動の取得（Moveactの記録で約120件）。
  if (s.trim() === 'Mozilla/5.0') return true;
  return BOT_UA_RE.test(s);
}

/**
 * Meta（Facebook/Instagram）のサーバーのIPか。
 * 2026-11-26 BORDERの実測で、UAは人のスマホに見えるのにIPがMetaのデータセンター
 * （173.252/31.13/69.63/57.141/157.240 など）のクリックが混ざっていた＝広告の事前読み込み。
 * 人のタップとは見なさない。
 */
const META_IP_RE = /^(173\.252|31\.13|69\.63|69\.171|66\.220|57\.141|157\.240|129\.134|179\.60|185\.60|204\.15|102\.132|163\.70|147\.75|185\.89)\./;
function isMetaIp(ip) { return META_IP_RE.test(String(ip || '')); }

/**
 * 画面・レポートに出す「人のクリック」か（2026-12-21）。
 * Moveactの記録では、ブログのリンクのクリック15,499件のうち約15,300件が
 * ホームページ（WordPress）自身の巡回、Threadsのリンク約2万件のほとんどがプレビューの取得だった。
 * 記録そのものは消さず、数えるときにだけ外す（SQLでは keiro_human(ua, ip) として使う。db.js で登録）。
 */
function isHumanClick(ua, ip) { return !isBotUa(ua) && !isMetaIp(ip); }

module.exports = { isBotUa, BOT_UA_RE, isMetaIp, isHumanClick };
