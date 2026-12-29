'use strict';
// 決済画面（UnivaPay のリンク決済）に、Keiro の登録メールアドレスを最初から入れるための部品。
//
// なぜ要るか：決済の知らせ（Webhook）は「メールアドレス」でお店を見分けている。
//   決済画面で登録と違うメールアドレスを入れられると、お支払い済みなのに反映されない。
//   注意書きは読み飛ばされるので、入力そのものを無くす。
// UnivaPay の仕様（公式「リンクフォーム – パラメータ(基本動作)」）：
//   emailAddress を付けて開くと、メールアドレス欄が入力済みで表示される。
//   https://docs.univapay.com/docs/guide/implement/link/param-basic/
// 決まり：
//   ・メールアドレスを足してよい先は UnivaPay の決済画面（https・決められたホスト）だけ。
//   ・短いリンク（univa.cc）はパラメータが転送で消えるので、転送先を調べてから足す。
//   ・調べられないときは、もとのリンクをそのまま返す（決済は止めない）。
//   ・記録（ログ）にメールアドレスとURLのパラメータを出さない。

const CHECKOUT_HOSTS = ['checkout.gopay.jp', 'checkout.univapay.com'];
const RESOLVE_TIMEOUT_MS = 3000;
const CACHE_TTL_MS = 6 * 60 * 60 * 1000;     // 転送先を覚えておく時間
const FAILURE_BACKOFF_MS = 5 * 60 * 1000;    // 調べられなかったとき、次に調べ直すまで
const CACHE_MAX = 50;

const cache = new Map(); // linkUrl -> { resolved: string|null, at: number }
function _clearCache() { cache.clear(); }

function isUnivapayCheckoutUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && CHECKOUT_HOSTS.includes(u.hostname)
      && u.username === '' && u.password === '' && (u.port === '' || u.port === '443');
  } catch (e) { return false; }
}

// 決済画面に渡してよい形のメールアドレスか。変わった形のものは渡さず、ご本人に入力していただく
function isPrefillableEmail(email) {
  if (!email || typeof email !== 'string' || email.length > 254) return false;
  return /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(email);
}

// 足せないときは null。もとのパラメータは変えない
function withPrefilledEmail(checkoutUrl, email) {
  if (!isUnivapayCheckoutUrl(checkoutUrl) || !isPrefillableEmail(email)) return null;
  const u = new URL(checkoutUrl);
  u.searchParams.set('emailAddress', email);
  return u.toString();
}

// 記録に出してよい形（パラメータなし・IDは伏せる）
function urlForLog(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.hostname}${u.pathname.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/gi, '<id>')}`;
  } catch (e) { return '<不正なURL>'; }
}

// 短い決済リンクの転送先（決済画面のURL）を調べる。調べられなければ null
async function resolveLink(linkUrl, opts) {
  const o = opts || {};
  const now = o.now != null ? o.now : Date.now();
  const doFetch = o.fetch || fetch;
  const warn = o.warn || (() => {});
  if (isUnivapayCheckoutUrl(linkUrl)) return linkUrl;
  let isHttps = false;
  try { isHttps = new URL(linkUrl).protocol === 'https:'; } catch (e) { /* 下で null */ }
  if (!isHttps) return null;

  const hit = cache.get(linkUrl);
  if (hit && now - hit.at < (hit.resolved ? CACHE_TTL_MS : FAILURE_BACKOFF_MS)) return hit.resolved;

  let resolved = null;
  try {
    const res = await doFetch(linkUrl, {
      method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(RESOLVE_TIMEOUT_MS),
      headers: { 'User-Agent': 'Keiro/1.0 (checkout link resolver)' },
    });
    const location = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && location) {
      const abs = new URL(location, linkUrl).toString();
      if (isUnivapayCheckoutUrl(abs)) resolved = abs;
      else warn('checkout link: 転送先が UnivaPay の決済画面ではないため使いません', { to: urlForLog(abs) });
    } else {
      warn('checkout link: 転送先を調べられませんでした', { http_status: res.status });
    }
  } catch (e) {
    warn('checkout link: 転送先を調べられませんでした', { err: String((e && e.name) || 'error') });
  }
  if (cache.size >= CACHE_MAX && !cache.has(linkUrl)) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(linkUrl, { resolved, at: now });
  return resolved;
}

// 申し込みで開くURLを作る。emailPrefilled=false のときは、もとのリンクのまま（ご本人が入力する）
async function buildCheckoutUrl(linkUrl, email, opts) {
  if (!linkUrl) return { url: linkUrl || null, emailPrefilled: false };
  if (!isPrefillableEmail(email)) return { url: linkUrl, emailPrefilled: false };
  let resolved = null;
  try { resolved = await resolveLink(linkUrl, opts); } catch (e) { resolved = null; }
  const prefilled = resolved ? withPrefilledEmail(resolved, email) : null;
  if (!prefilled) return { url: linkUrl, emailPrefilled: false };
  return { url: prefilled, emailPrefilled: true };
}

module.exports = { CHECKOUT_HOSTS, isUnivapayCheckoutUrl, isPrefillableEmail, withPrefilledEmail, urlForLog, resolveLink, buildCheckoutUrl, _clearCache };
