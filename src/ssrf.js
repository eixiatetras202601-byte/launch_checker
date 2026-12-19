/*
 * ssrf.js — チェック対象 URL の検証と、安全な fetch（SSRF 対策）
 *
 *   - https のみ・ポートは 443 のみ・URL 内の認証情報は拒否
 *   - localhost / *.local / *.internal / メタデータ用ホスト名を拒否
 *   - ホスト名は DNS over HTTPS で A / AAAA を引き、プライベート・ループバック・
 *     リンクローカル・メタデータ（169.254.169.254 等）・予約済みのアドレスが1つでもあれば拒否
 *   - リダイレクトは手動で追い、1ホップごとに上の検証をやり直す（上限あり）
 *   - 1リクエストごとのタイムアウトと、読み込むレスポンスサイズの上限
 */

export const LIMITS = {
  maxRedirects: 5,
  timeoutMs: 8000,
  maxSubrequests: 40,
  maxHtmlBytes: 2 * 1024 * 1024,
  maxTextBytes: 512 * 1024,
  maxProbeBytes: 64 * 1024
};

const USER_AGENT = 'LaunchChecker/0.1 (+https://github.com/eixiatetras202601-byte/launch_checker)';
const DOH_ENDPOINT = 'https://cloudflare-dns.com/dns-query';

export class CheckError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code || 'invalid';
  }
}

const BLOCKED_HOSTNAMES = new Set([
  'localhost', 'metadata', 'metadata.google.internal', 'metadata.goog',
  'instance-data', 'instance-data.ec2.internal'
]);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.localdomain', '.home.arpa', '.lan', '.intranet', '.corp'];

// [先頭アドレス, プレフィックス長]
const BLOCKED_V4 = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]
];

function v4ToInt(ip) {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^\d{1,3}$/.test(s)) return null;
    const v = Number(s);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

export function isIPv4(s) {
  return v4ToInt(s) !== null;
}

export function isBlockedIPv4(ip) {
  const n = v4ToInt(ip);
  if (n === null) return true;
  return BLOCKED_V4.some(([base, bits]) => {
    const size = 2 ** (32 - bits);
    const start = v4ToInt(base);
    return n >= start && n < start + size;
  });
}

// IPv6 を 8 個の 16bit 値に展開（失敗したら null）
function expandV6(ip) {
  let s = ip.toLowerCase().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(':');
  const maybeV4 = s.slice(lastColon + 1);
  if (maybeV4.includes('.')) {
    const n = v4ToInt(maybeV4);
    if (n === null) return null;
    s = s.slice(0, lastColon + 1) + Math.floor(n / 65536).toString(16) + ':' + (n % 65536).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part) => (part ? part.split(':').filter((x) => x !== '') : []);
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const total = head.length + rest.length;
  let groups;
  if (halves.length === 2) {
    if (total > 8) return null;
    groups = [...head, ...Array(8 - total).fill('0'), ...rest];
  } else {
    groups = head;
  }
  const nums = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  const all = nums;
  if (all.length !== 8 || all.some((x) => Number.isNaN(x))) return null;
  return all;
}

export function isIPv6(s) {
  return s.includes(':') && expandV6(s) !== null;
}

function embeddedV4(g) {
  return `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
}

export function isBlockedIPv6(ip) {
  const g = expandV6(ip);
  if (!g) return true;
  const allZeroUntil = (n) => g.slice(0, n).every((x) => x === 0);
  if (g.every((x) => x === 0)) return true;                              // ::
  if (allZeroUntil(7) && g[7] === 1) return true;                         // ::1
  if (allZeroUntil(5) && g[5] === 0xffff) return isBlockedIPv4(embeddedV4(g)); // ::ffff:a.b.c.d
  if (allZeroUntil(6)) return true;                                       // ::a.b.c.d（非推奨）
  if (g[0] === 0x64 && g[1] === 0xff9b) return isBlockedIPv4(embeddedV4(g)); // NAT64
  if (g[0] === 0x2002) {                                                  // 6to4
    const v4 = `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`;
    return isBlockedIPv4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true;                            // fc00::/7 ユニークローカル（fd00:ec2::254 等）
  if ((g[0] & 0xffc0) === 0xfe80) return true;                            // fe80::/10 リンクローカル
  if ((g[0] & 0xffc0) === 0xfec0) return true;                            // fec0::/10 サイトローカル（廃止）
  if ((g[0] & 0xff00) === 0xff00) return true;                            // ff00::/8 マルチキャスト
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;                    // ドキュメント用
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true; // 100::/64 破棄用
  if (g[0] === 0x2001 && g[1] < 0x0200) return true;                      // 2001::/23 IETF 予約（Teredo 等）
  return false;
}

export function isBlockedIP(ip) {
  if (isIPv4(ip)) return isBlockedIPv4(ip);
  return isBlockedIPv6(ip);
}

/*
 * 入力された文字列を検証して URL オブジェクトを返す（DNS は引かない）。
 * スキームがなければ https:// を補う。http:// などは拒否。
 */
export function parseTargetUrl(input) {
  if (typeof input !== 'string' || !input.trim()) throw new CheckError('URLを入力してください。');
  let s = input.trim();
  if (s.length > 2048) throw new CheckError('URLが長すぎます（2048文字まで）。');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  let url;
  try {
    url = new URL(s);
  } catch {
    throw new CheckError('URLの形式が正しくありません。');
  }
  assertSafeUrl(url);
  url.hash = '';
  return url;
}

// URL の形だけで判定できる検証（スキーム・ポート・認証情報・ホスト名・IPリテラル）
export function assertSafeUrl(url) {
  if (url.protocol !== 'https:') throw new CheckError('https:// で始まるURLのみチェックできます。', 'not_https');
  if (url.username || url.password) throw new CheckError('ユーザー名やパスワードを含むURLはチェックできません。');
  if (url.port && url.port !== '443') throw new CheckError('443番以外のポートを指定したURLはチェックできません。');
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host) throw new CheckError('ホスト名がありません。');
  if (host.startsWith('[')) {
    if (isBlockedIPv6(host)) throw new CheckError('プライベート・予約済みのIPアドレスにはアクセスできません。', 'blocked');
    return;
  }
  if (isIPv4(host)) {
    if (isBlockedIPv4(host)) throw new CheckError('プライベート・予約済みのIPアドレスにはアクセスできません。', 'blocked');
    return;
  }
  if (BLOCKED_HOSTNAMES.has(host) || BLOCKED_SUFFIXES.some((suf) => host.endsWith(suf))) {
    throw new CheckError('ローカル・内部向けのホスト名にはアクセスできません。', 'blocked');
  }
  if (!host.includes('.')) throw new CheckError('ドメイン名の形式が正しくありません。');
}

/*
 * 1 回のチェック内で使う fetch。サブリクエスト数・DNS の結果を共有する。
 */
export class SafeFetcher {
  constructor(options = {}) {
    this.fetchImpl = options.fetch || ((...a) => fetch(...a));
    this.resolve = options.resolve || ((host) => this.resolveDoh(host));
    this.limits = { ...LIMITS, ...(options.limits || {}) };
    this.subrequests = 0;
    this.dnsCache = new Map();
  }

  async rawFetch(url, init = {}) {
    if (++this.subrequests > this.limits.maxSubrequests) {
      throw new CheckError('外部へのリクエスト数が上限に達しました。', 'limit');
    }
    const signal = AbortSignal.timeout(this.limits.timeoutMs);
    try {
      return await this.fetchImpl(url, { ...init, signal });
    } catch (e) {
      if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
        throw new CheckError(`応答がありませんでした（${this.limits.timeoutMs / 1000}秒でタイムアウト）。`, 'timeout');
      }
      throw new CheckError('接続できませんでした（DNS・TLS証明書・サーバーの状態を確認してください）。', 'network');
    }
  }

  async resolveDoh(host) {
    const ask = async (type) => {
      const res = await this.rawFetch(`${DOH_ENDPOINT}?name=${encodeURIComponent(host)}&type=${type}`, {
        headers: { accept: 'application/dns-json' }
      });
      if (!res.ok) throw new CheckError('DNSの確認に失敗しました。', 'dns');
      const data = await res.json();
      const want = type === 'A' ? 1 : 28;
      return (data.Answer || []).filter((a) => a.type === want).map((a) => a.data);
    };
    const [a, aaaa] = await Promise.all([ask('A'), ask('AAAA')]);
    return [...a, ...aaaa];
  }

  // ホスト名を解決し、すべてのアドレスが公開アドレスであることを確かめる
  async assertPublicHost(url) {
    assertSafeUrl(url);
    const host = url.hostname.toLowerCase().replace(/\.$/, '');
    if (host.startsWith('[') || isIPv4(host)) return;
    if (!this.dnsCache.has(host)) {
      this.dnsCache.set(host, (async () => {
        const addrs = await this.resolve(host);
        if (!addrs.length) throw new CheckError(`${host} のDNSレコード（A / AAAA）が見つかりません。`, 'dns');
        if (addrs.some(isBlockedIP)) {
          throw new CheckError(`${host} はプライベート・予約済みのIPアドレスを指しているためアクセスできません。`, 'blocked');
        }
      })());
    }
    await this.dnsCache.get(host);
  }

  /*
   * 検証つき GET。リダイレクトは手動で追う。
   * 戻り値: { ok, status, url, redirects: [{url,status}], headers, body, truncated, contentType }
   */
  async get(input, { maxBytes = this.limits.maxTextBytes, accept = '*/*' } = {}) {
    let url = typeof input === 'string' ? new URL(input) : new URL(input.href);
    const redirects = [];
    for (let hop = 0; ; hop++) {
      await this.assertPublicHost(url);
      const res = await this.rawFetch(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT, accept, 'accept-language': 'ja,en;q=0.8' }
      });
      if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
        if (res.body) res.body.cancel().catch(() => {});
        if (hop >= this.limits.maxRedirects) {
          throw new CheckError(`リダイレクトが多すぎます（${this.limits.maxRedirects}回まで）。`, 'redirect');
        }
        let next;
        try {
          next = new URL(res.headers.get('location'), url);
        } catch {
          throw new CheckError('リダイレクト先のURLが正しくありません。', 'redirect');
        }
        redirects.push({ url: url.href, status: res.status });
        if (next.protocol !== 'https:') {
          throw new CheckError(`https以外のURL（${next.protocol}//${next.host}）へリダイレクトされました。`, 'not_https');
        }
        next.hash = '';
        url = next;
        continue;
      }
      let body;
      try {
        body = await readLimited(res, maxBytes);
      } catch (e) {
        if (e && (e.name === 'TimeoutError' || e.name === 'AbortError')) {
          throw new CheckError(`応答の受信が終わりませんでした（${this.limits.timeoutMs / 1000}秒でタイムアウト）。`, 'timeout');
        }
        throw new CheckError('応答の受信中に接続が切れました。', 'network');
      }
      const { text, truncated } = body;
      return {
        ok: res.ok,
        status: res.status,
        url: url.href,
        redirects,
        headers: res.headers,
        contentType: (res.headers.get('content-type') || '').toLowerCase(),
        body: text,
        truncated
      };
    }
  }
}

// 上限バイト数まで読み、超えたら打ち切る
export async function readLimited(res, maxBytes) {
  if (!res.body) return { text: '', truncated: false };
  const reader = res.body.getReader();
  const chunks = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > maxBytes) {
      chunks.push(value.subarray(0, maxBytes - size));
      size = maxBytes;
      truncated = true;
      reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  return { text: decode(buf, res.headers.get('content-type') || ''), truncated };
}

function decode(buf, contentType) {
  let label = (/charset=["']?([\w-]+)/i.exec(contentType) || [])[1];
  if (!label) {
    const head = new TextDecoder('utf-8').decode(buf.subarray(0, 2048));
    label = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(head) || [])[1];
  }
  try {
    return new TextDecoder(label || 'utf-8').decode(buf);
  } catch {
    return new TextDecoder('utf-8').decode(buf);
  }
}
