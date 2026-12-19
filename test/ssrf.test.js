import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isBlockedIPv4, isBlockedIPv6, parseTargetUrl, SafeFetcher, CheckError } from '../src/ssrf.js';

test('プライベート・予約済みの IPv4 を拒否する', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
    '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '198.18.0.1', '192.0.0.170']) {
    assert.equal(isBlockedIPv4(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '93.184.216.34']) assert.equal(isBlockedIPv4(ip), false, ip);
});

test('プライベート・予約済みの IPv6 を拒否する', () => {
  for (const ip of ['::1', '::', 'fe80::1', 'fd00:ec2::254', 'fc00::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a9fe:a9fe', '2002:c0a8:0101::1', '2001:db8::1', '[::1]']) {
    assert.equal(isBlockedIPv6(ip), true, ip);
  }
  for (const ip of ['2606:4700:4700::1111', '2001:4860:4860::8888', '::ffff:8.8.8.8']) assert.equal(isBlockedIPv6(ip), false, ip);
});

test('https 以外・ローカル・メタデータの URL を拒否する', () => {
  const bad = [
    'http://example.com', 'ftp://example.com', 'javascript:alert(1)', 'https://localhost/', 'https://foo.localhost/',
    'https://127.0.0.1/', 'https://169.254.169.254/latest/meta-data/', 'https://[::1]/', 'https://[::ffff:169.254.169.254]/',
    'https://0x7f.1/', 'https://2130706433/', 'https://0177.0.0.1/', 'https://metadata.google.internal/',
    'https://printer.local/', 'https://user:pass@example.com/', 'https://example.com:8443/', 'https://intranet/', ''
  ];
  for (const u of bad) assert.throws(() => parseTargetUrl(u), CheckError, u);
});

test('スキームがなければ https:// を補う', () => {
  assert.equal(parseTargetUrl('example.com').href, 'https://example.com/');
  assert.equal(parseTargetUrl(' https://Example.com/a#x ').href, 'https://example.com/a');
  assert.equal(parseTargetUrl('https://example.com:443/').href, 'https://example.com/');
});

function fakeFetch(routes) {
  return async (url) => {
    const r = routes[url];
    if (!r) return new Response('not found', { status: 404 });
    return typeof r === 'function' ? r() : new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? {} });
  };
}

test('DNS がプライベート IP を返すホストを拒否する', async () => {
  const f = new SafeFetcher({ fetch: fakeFetch({}), resolve: async () => ['93.184.216.34', '10.0.0.5'] });
  await assert.rejects(f.get('https://rebind.example/'), (e) => e.code === 'blocked');
});

test('リダイレクト先も検証する（内部アドレス・http・回数上限）', async () => {
  const resolve = async (h) => (h === 'internal.example' ? ['169.254.169.254'] : ['93.184.216.34']);
  const redirect = (to) => ({ status: 302, headers: { location: to } });
  let f = new SafeFetcher({ resolve, fetch: fakeFetch({ 'https://a.example/': redirect('https://internal.example/') }) });
  await assert.rejects(f.get('https://a.example/'), (e) => e.code === 'blocked');
  f = new SafeFetcher({ resolve, fetch: fakeFetch({ 'https://a.example/': redirect('https://127.0.0.1/') }) });
  await assert.rejects(f.get('https://a.example/'), (e) => e.code === 'blocked');
  f = new SafeFetcher({ resolve, fetch: fakeFetch({ 'https://a.example/': redirect('http://a.example/') }) });
  await assert.rejects(f.get('https://a.example/'), (e) => e.code === 'not_https');
  f = new SafeFetcher({ resolve, fetch: fakeFetch({ 'https://a.example/': redirect('/') }) });
  await assert.rejects(f.get('https://a.example/'), (e) => e.code === 'redirect');
});

test('レスポンスサイズの上限で打ち切る', async () => {
  const big = 'x'.repeat(5000);
  const f = new SafeFetcher({ resolve: async () => ['93.184.216.34'], fetch: fakeFetch({ 'https://a.example/': { body: big } }) });
  const res = await f.get('https://a.example/', { maxBytes: 1000 });
  assert.equal(res.body.length, 1000);
  assert.equal(res.truncated, true);
});

test('タイムアウトする', async () => {
  const keepAlive = setTimeout(() => {}, 1000);
  const hang = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)));
  const f = new SafeFetcher({ resolve: async () => ['93.184.216.34'], fetch: hang, limits: { timeoutMs: 50 } });
  await assert.rejects(f.get('https://a.example/'), (e) => e.code === 'timeout');
  clearTimeout(keepAlive);
});
