/*
 * worker.js — Cloudflare Workers のエントリーポイント
 *   GET /api/check?url=https://… … チェック結果を JSON で返す
 *   それ以外 … public/ の静的ファイル（Workers Static Assets）
 */
import { CheckError, SafeFetcher, parseTargetUrl } from './ssrf.js';
import { runChecks } from './checks.js';

const API_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'"
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: API_HEADERS });
}

export async function handleCheck(request, options = {}) {
  if (request.method !== 'GET') return json({ error: 'GET のみ利用できます。' }, 405);
  const input = new URL(request.url).searchParams.get('url');
  let target;
  try {
    target = parseTargetUrl(input || '');
  } catch (e) {
    if (e instanceof CheckError) return json({ error: e.message, code: e.code }, 400);
    throw e;
  }
  const fetcher = new SafeFetcher(options);
  try {
    return json(await runChecks(target, fetcher));
  } catch (e) {
    if (!(e instanceof CheckError)) {
      console.error('check failed', e && e.stack);
      return json({ error: 'チェック中に予期しないエラーが発生しました。時間をおいて再度お試しください。', code: 'internal' }, 500);
    }
    // 入力そのものが拒否された（SSRF 対策）場合は 400、相手サイトに届かなかった場合は 502
    const status = e.code === 'blocked' || e.code === 'invalid' ? 400 : 502;
    return json({ error: e.message, code: e.code, url: target.href }, status);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/check') return handleCheck(request);
    if (url.pathname.startsWith('/api/')) return json({ error: '見つかりません。' }, 404);
    return env.ASSETS.fetch(request);
  }
};
