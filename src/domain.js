/*
 * domain.js — ads.txt を置くべき「ルートドメイン」の推定
 *   Public Suffix List 全体は持たず、よく使われる2階層の公開サフィックスと、
 *   個人開発でよく使うホスティング（サブドメインがそのまま自分のサイトになるもの）だけを扱います。
 */

const MULTI_LEVEL_SUFFIXES = new Set([
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'ad.jp', 'ed.jp', 'go.jp', 'gr.jp', 'lg.jp',
  'co.uk', 'org.uk', 'me.uk', 'ac.uk', 'gov.uk', 'ltd.uk', 'plc.uk',
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au',
  'co.kr', 'or.kr', 'ne.kr', 'com.tw', 'org.tw', 'net.tw', 'com.cn', 'net.cn', 'org.cn',
  'com.hk', 'com.sg', 'com.br', 'com.mx', 'co.nz', 'org.nz', 'co.in', 'co.id', 'co.th', 'co.za'
]);

// サブドメイン単位で所有者が分かれるホスティング（PSL の private セクションの一部）
export const HOSTED_SUFFIXES = [
  'github.io', 'gitlab.io', 'pages.dev', 'workers.dev', 'netlify.app', 'vercel.app', 'web.app',
  'firebaseapp.com', 'glitch.me', 'onrender.com', 'fly.dev', 'herokuapp.com', 'surge.sh',
  'deno.dev', 'repl.co', 'replit.app', 'blogspot.com', 'hatenablog.com', 'hatenablog.jp',
  'hateblo.jp', 'fc2.com', 'jimdofree.com', 'wixsite.com', 'studio.site', 'webflow.io', 'azurewebsites.net',
  'cloudfront.net', 'amplifyapp.com', 'up.railway.app', 'stackblitz.io'
];

export function registrableDomain(hostname) {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (/^[\d.]+$/.test(host) || host.includes(':')) return host;
  for (const suf of HOSTED_SUFFIXES) {
    if (host.endsWith('.' + suf)) {
      const rest = host.slice(0, -(suf.length + 1)).split('.');
      return rest[rest.length - 1] + '.' + suf;
    }
  }
  const labels = host.split('.');
  if (labels.length <= 2) return host;
  const last2 = labels.slice(-2).join('.');
  const take = MULTI_LEVEL_SUFFIXES.has(last2) ? 3 : 2;
  return labels.slice(-take).join('.');
}

export function isHostedSubdomain(hostname) {
  const host = hostname.toLowerCase();
  return HOSTED_SUFFIXES.some((suf) => host.endsWith('.' + suf));
}
