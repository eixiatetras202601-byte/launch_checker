import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SafeFetcher } from '../src/ssrf.js';
import { runChecks, parseRobots, parseAdsTxt, detectAdsense } from '../src/checks.js';
import { registrableDomain } from '../src/domain.js';
import { parseHtml, metaContent } from '../src/html.js';
import { handleCheck, isRateLimited } from '../src/worker.js';

const GOOD_HTML = `<!doctype html><html lang="ja"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>サンプルアプリ｜ブラウザで使える便利ツール</title>
<meta name="description" content="サンプルアプリは、ブラウザを開くだけで使える無料の便利ツールです。会員登録は不要で、スマートフォンでもすぐに使えます。">
<meta property="og:title" content="サンプルアプリ"><meta property="og:description" content="説明">
<meta property="og:image" content="https://www.example.com/ogp.png">
<link rel="icon" href="/favicon.svg">
<script async src="https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=ca-pub-1234567890123456" crossorigin="anonymous"></script>
<script async src="https://www.googletagmanager.com/gtag/js?id=G-ABCDEF1234"></script>
</head><body><!-- <a href="/contact">コメント内は無視</a> -->
<footer><a href="/privacy.html">プライバシーポリシー</a><a href="/terms.html">利用規約</a><a href="mailto:me@example.com">お問い合わせ</a></footer>
</body></html>`;

function site(routes) {
  return new SafeFetcher({
    resolve: async () => ['93.184.216.34'],
    fetch: async (url) => {
      const r = routes[url];
      if (!r) return new Response('<!doctype html><title>404</title>', { status: 404, headers: { 'content-type': 'text/html' } });
      return new Response(r.body, { status: r.status ?? 200, headers: { 'content-type': r.type ?? 'text/plain' } });
    }
  });
}

const statusOf = (report) => Object.fromEntries(report.items.map((i) => [i.id, i.status]));

test('揃っているサイトはすべて OK（サブドメインはルートの ads.txt を確認）', async () => {
  const f = site({
    'https://www.example.com/': { body: GOOD_HTML, type: 'text/html; charset=utf-8' },
    'https://www.example.com/favicon.svg': { body: '<svg/>', type: 'image/svg+xml' },
    'https://www.example.com/robots.txt': { body: 'User-agent: *\nAllow: /\nSitemap: https://www.example.com/sitemap.xml' },
    'https://www.example.com/sitemap.xml': { body: '<?xml version="1.0"?><urlset><url><loc>https://www.example.com/</loc></url></urlset>', type: 'application/xml' },
    'https://example.com/ads.txt': { body: 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0\n' }
  });
  const r = await runChecks(new URL('https://www.example.com/'), f);
  const s = statusOf(r);
  assert.deepEqual(Object.values(s).filter((v) => v !== 'ok'), [], JSON.stringify(s));
  assert.equal(r.score, 100);
  assert.equal(r.items.length, 16);
});

test('何もないサイトは不足・要確認になる', async () => {
  const f = site({ 'https://bare.example.com/': { body: '<html><body>hello</body></html>', type: 'text/html' } });
  const r = await runChecks(new URL('https://bare.example.com/'), f);
  const s = statusOf(r);
  assert.equal(s.https, 'ok');
  for (const id of ['title', 'description', 'ogp', 'favicon', 'viewport', 'lang', 'privacy', 'contact']) assert.equal(s[id], 'ng', id);
  for (const id of ['terms', 'robots', 'sitemap', 'adsense', 'adstxt', 'analytics']) assert.equal(s[id], 'warn', id);
  assert.ok(r.score < 40, String(r.score));
});

test('SPA のフォールバック HTML は robots.txt / ads.txt とみなさない', async () => {
  const html = { body: '<!doctype html><html><head></head></html>', type: 'text/html' };
  const f = site({ 'https://spa.pages.dev/': html, 'https://spa.pages.dev/robots.txt': html, 'https://spa.pages.dev/ads.txt': html });
  const s = statusOf(await runChecks(new URL('https://spa.pages.dev/'), f));
  assert.equal(s.robots, 'warn');
  assert.equal(s.adstxt, 'warn');
});

test('AdSense があるのに ads.txt がサブドメインにしかない場合は不足', async () => {
  const f = site({
    'https://blog.example.co.jp/': { body: GOOD_HTML, type: 'text/html' },
    'https://blog.example.co.jp/ads.txt': { body: 'google.com, pub-1234567890123456, DIRECT, f08c47fec0942fa0' }
  });
  const r = await runChecks(new URL('https://blog.example.co.jp/'), f);
  const ads = r.items.find((i) => i.id === 'adstxt');
  assert.equal(ads.status, 'ng');
  assert.match(ads.summary, /example\.co\.jp/);
});

test('noindex と Disallow: / を検出する', async () => {
  const f = site({
    'https://dev.example.com/': { body: '<html lang="ja"><meta name="robots" content="noindex, nofollow"></html>', type: 'text/html' },
    'https://dev.example.com/robots.txt': { body: 'User-agent: *\nDisallow: /\n' }
  });
  const s = statusOf(await runChecks(new URL('https://dev.example.com/'), f));
  assert.equal(s.noindex, 'ng');
  assert.equal(s.robots, 'ng');
});

test('ルートドメインの推定', () => {
  assert.equal(registrableDomain('www.example.com'), 'example.com');
  assert.equal(registrableDomain('a.b.example.co.jp'), 'example.co.jp');
  assert.equal(registrableDomain('example.com'), 'example.com');
  assert.equal(registrableDomain('user.github.io'), 'user.github.io');
  assert.equal(registrableDomain('preview.myapp.pages.dev'), 'myapp.pages.dev');
});

test('robots.txt / ads.txt / HTML のパース', () => {
  assert.equal(parseRobots('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nAllow: /').blocksAll, false);
  assert.equal(parseRobots('User-agent: bot\nUser-agent: *\nDisallow: /').blocksAll, true);
  assert.deepEqual(parseAdsTxt('# c\ngoogle.com, pub-1, DIRECT\nexample.net, 2, RESELLER').pubs, ['pub-1']);
  const doc = parseHtml(`<HTML LANG='en'><META NAME="Description" CONTENT="a &amp; b"><title>A &lt; B</title>`);
  assert.equal(doc.lang, 'en');
  assert.equal(doc.title, 'A < B');
  assert.equal(metaContent(doc, 'description'), 'a & b');
});

test('API: SSRF 対象と http は 400 を返す', async () => {
  for (const u of ['http://example.com', 'https://127.0.0.1', 'https://169.254.169.254/', 'https://localhost:8787/']) {
    const res = await handleCheck(new Request('https://lc.test/api/check?url=' + encodeURIComponent(u)));
    assert.equal(res.status, 400, u);
    assert.ok((await res.json()).error);
  }
  const res = await handleCheck(new Request('https://lc.test/api/check?url=https%3A%2F%2Frebind.example%2F'), { resolve: async () => ['192.168.0.1'] });
  assert.equal(res.status, 400);
});

test('レビュー指摘の判定ケース', () => {
  assert.equal(parseRobots('User-agent: *\nDisallow: /\nAllow: /public/').blocksAll, false);
  assert.equal(parseHtml('<html><body><svg><title>Logo</title></svg></body></html>').title, null);
  const ins = '<ins class="adsbygoogle" data-ad-client="ca-pub-1234567890123456"></ins>';
  assert.deepEqual(detectAdsense(parseHtml(ins), ins).pubs, ['pub-1234567890123456']);
});

test('本文の受信中に切断されても CheckError になる', async () => {
  const body = new ReadableStream({ pull(c) { c.error(new TypeError('network reset')); } });
  const f = new SafeFetcher({ fetch: async () => new Response(body, { status: 200 }), resolve: async () => ['93.184.216.34'] });
  await assert.rejects(f.get('https://example.com/robots.txt'), (e) => e.code === 'network');
});

test('回数制限：バインディングの結果に従い、ない場合は制限しない', async () => {
  const req = new Request('https://x.test/api/check?url=https://example.com/', { headers: { 'cf-connecting-ip': '203.0.113.1' } });
  assert.equal(await isRateLimited(req, {}), false);
  let key;
  assert.equal(await isRateLimited(req, { CHECK_LIMITER: { limit: async (o) => { key = o.key; return { success: false }; } } }), true);
  assert.equal(key, '203.0.113.1');
});
