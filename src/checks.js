/*
 * checks.js — 公開前チェックの本体
 *   ページと /robots.txt・/sitemap.xml・/ads.txt・favicon を取得し、各項目を
 *   ok（OK）/ warn（要確認）/ ng（不足）で判定して、日本語の改善ヒントを付けます。
 */
import { CheckError, LIMITS } from './ssrf.js';
import { parseHtml, metaContent, metaContents, linksByRel } from './html.js';
import { registrableDomain, isHostedSubdomain } from './domain.js';

export const CATEGORIES = [
  { id: 'basic', label: '基本' },
  { id: 'seo', label: '検索・SNS共有' },
  { id: 'trust', label: '信頼性（規約・連絡先）' },
  { id: 'crawl', label: 'クローラー向けファイル' },
  { id: 'monetize', label: '広告・アクセス解析' }
];

const POINTS = { ok: 1, warn: 0.5, ng: 0 };

function item(id, category, label, status, summary, hint, details = []) {
  return { id, category, label, status, summary, hint: status === 'ok' ? (hint.ok || '') : (hint.fix || hint), details };
}

const len = (s) => [...s].length;

function looksLikeHtml(res) {
  return res.contentType.includes('text/html') || /^\s*<(!doctype|html|head|body)/i.test(res.body);
}

// 失敗しても例外にせず { ok:false, error } を返す取得（補助ファイル用）
async function tryGet(fetcher, url, opts) {
  try {
    return await fetcher.get(url, opts);
  } catch (e) {
    if (e instanceof CheckError) return { ok: false, status: 0, error: e.message, body: '', contentType: '', redirects: [] };
    throw e;
  }
}

/* ---------- 各チェック ---------- */

function checkHttps(page) {
  const details = page.redirects.map((r) => `${r.status} リダイレクト: ${r.url}`);
  details.push(`最終URL: ${page.url}（ステータス ${page.status}）`);
  if (page.truncated) details.push(`HTMLが大きいため、先頭 ${LIMITS.maxHtmlBytes / 1024 / 1024}MB だけを確認しました。`);
  const hint = {
    ok: 'HTTPS で正常に表示できています。http:// でアクセスされた場合も https:// へ転送されるか、ブラウザでも確かめておきましょう。',
    fix: ''
  };
  if (page.status >= 200 && page.status < 300) {
    if (!looksLikeHtml(page)) {
      hint.fix = 'HTML 以外のファイルが返されました。公開するページの URL（トップページなど）を指定しているか確認してください。';
      return item('https', 'basic', 'HTTPS接続とステータスコード', 'warn', `HTTPS で取得できましたが、HTMLではありません（${page.contentType || '種類不明'}）。`, hint, details);
    }
    return item('https', 'basic', 'HTTPS接続とステータスコード', 'ok', `HTTPS で表示できました（ステータス ${page.status}）。`, hint, details);
  }
  hint.fix = page.status >= 500
    ? 'サーバー側でエラーが起きています。ホスティングのログやデプロイ状況を確認してください。'
    : page.status === 404
      ? 'ページが見つかりません。URL・デプロイ先のパス・ルーティング設定を確認してください。'
      : page.status === 401 || page.status === 403
        ? 'アクセスが制限されています。Basic 認証・アクセス制限・Cloudflare Access などが公開前のまま残っていないか確認してください。'
        : 'ページが正常に表示できていません。ステータスコードの原因を確認してください。';
  return item('https', 'basic', 'HTTPS接続とステータスコード', 'ng', `ステータス ${page.status} が返されました。`, hint, details);
}

function checkTitle(doc) {
  const label = 'タイトル（title）';
  const hint = { ok: '検索結果やタブに表示されます。サービス名と「何ができるか」が伝わる内容になっているか見直しましょう。' };
  if (!doc.title) {
    return item('title', 'seo', label, 'ng', '<title> がありません。', { fix: '<head> 内に <title>サービス名｜何ができるか</title> を書きましょう。検索結果・ブラウザのタブ・ブックマークに表示されます。' });
  }
  const n = len(doc.title);
  if (n < 5 || n > 60) {
    return item('title', 'seo', label, 'warn', `「${doc.title}」（${n}文字）`, { fix: n < 5 ? 'タイトルが短すぎます。サービス名に加えて、内容が伝わる言葉を入れましょう。' : '検索結果では長いタイトルは途中で省略されます。日本語なら30〜40文字程度を目安に、大事な言葉を前に置きましょう。' });
  }
  return item('title', 'seo', label, 'ok', `「${doc.title}」（${n}文字）`, hint);
}

function checkDescription(doc) {
  const label = 'ページの説明（meta description）';
  const d = metaContent(doc, 'description');
  if (!d) {
    return item('description', 'seo', label, 'ng', 'meta description がありません。', { fix: '<meta name="description" content="…"> で、ページの内容を80〜120文字程度で説明しましょう。検索結果の説明文に使われることがあります。' });
  }
  const n = len(d);
  if (n < 30 || n > 160) {
    return item('description', 'seo', label, 'warn', `${n}文字：「${d}」`, { fix: n < 30 ? '説明が短めです。誰向けで何ができるのかを、80〜120文字程度で書くと伝わりやすくなります。' : '説明が長めです。検索結果では途中で省略されるため、大事な内容を前半に置き、120文字前後に収めましょう。' });
  }
  return item('description', 'seo', label, 'ok', `${n}文字：「${d}」`, { ok: '検索結果で使われる説明文です。ページごとに内容に合わせて書き分けるとより効果的です。' });
}

function checkOgp(doc) {
  const label = 'OGP（SNSで共有したときの表示）';
  const keys = ['og:title', 'og:description', 'og:image'];
  const values = Object.fromEntries(keys.map((k) => [k, metaContent(doc, k)]));
  const missing = keys.filter((k) => !values[k]);
  const details = keys.map((k) => `${k}: ${values[k] || '（なし）'}`);
  const tw = metaContent(doc, 'twitter:card');
  details.push(`twitter:card: ${tw || '（なし）'}`);
  if (missing.length === keys.length) {
    return item('ogp', 'seo', label, 'ng', 'OGP のタグがありません。', { fix: 'og:title・og:description・og:image（1200×630px 程度の画像を絶対URLで）を設定すると、X や LINE で共有されたときにタイトルと画像付きで表示されます。X 向けには <meta name="twitter:card" content="summary_large_image"> も追加しましょう。' }, details);
  }
  if (missing.length) {
    return item('ogp', 'seo', label, 'warn', `${missing.join('・')} がありません。`, { fix: `${missing.join('・')} を追加しましょう。特に og:image がないと、SNS で共有されたときに画像が表示されません。` }, details);
  }
  if (!/^https:\/\//i.test(values['og:image'])) {
    return item('ogp', 'seo', label, 'warn', 'og:image が https:// から始まる絶対URLではありません。', { fix: 'og:image は相対パスだと読み込まれないことが多いため、https://〜 から始まる絶対URLで書きましょう。' }, details);
  }
  return item('ogp', 'seo', label, 'ok', 'og:title・og:description・og:image が設定されています。', { ok: tw ? '共有時の見え方は、各SNSのカードプレビューツールでも確認しておくと安心です。' : 'X（旧Twitter）向けに <meta name="twitter:card" content="summary_large_image"> も追加するとより確実です。' }, details);
}

async function checkFavicon(doc, pageUrl, fetcher) {
  const label = 'ファビコン（favicon）';
  const icons = [...linksByRel(doc, 'icon'), ...linksByRel(doc, 'apple-touch-icon')].filter((l) => l.href);
  const details = icons.map((l) => `${l.rel}: ${l.href}`);
  const fix = { fix: '<link rel="icon" href="/favicon.svg" type="image/svg+xml"> などでアイコンを指定するか、サイト直下に /favicon.ico を置きましょう。iPhone のホーム画面用に apple-touch-icon（180×180px）もあると安心です。' };
  if (icons.length) {
    const first = icons[0].href;
    if (/^data:/i.test(first)) return item('favicon', 'basic', label, 'ok', 'アイコンが指定されています（data URL）。', { ok: '' }, details);
    let target;
    try {
      target = new URL(first, pageUrl);
    } catch {
      return item('favicon', 'basic', label, 'warn', 'アイコンの指定がありますが、URLが正しくありません。', fix, details);
    }
    if (target.protocol !== 'https:') {
      return item('favicon', 'basic', label, 'warn', 'アイコンが https 以外のURLで指定されています。', { fix: 'アイコンも https:// で配信しましょう（混在コンテンツとしてブロックされることがあります）。' }, details);
    }
    const res = await tryGet(fetcher, target, { maxBytes: LIMITS.maxProbeBytes, accept: 'image/*' });
    if (res.ok && !looksLikeHtml(res)) {
      return item('favicon', 'basic', label, 'ok', '<link rel="icon"> でアイコンが指定され、取得できました。', { ok: linksByRel(doc, 'apple-touch-icon').length ? '' : 'iPhone のホーム画面用に apple-touch-icon（180×180px）もあると安心です。' }, details);
    }
    return item('favicon', 'basic', label, 'warn', `指定されたアイコン（${target.href}）を取得できませんでした${res.status ? `（ステータス ${res.status}）` : ''}。`, { fix: 'アイコンのファイルが実際に配置されているか、パスが合っているか確認してください。' }, details);
  }
  const res = await tryGet(fetcher, new URL('/favicon.ico', pageUrl), { maxBytes: LIMITS.maxProbeBytes, accept: 'image/*' });
  if (res.ok && !looksLikeHtml(res)) {
    return item('favicon', 'basic', label, 'ok', '/favicon.ico が見つかりました（<link rel="icon"> の指定はありません）。', { ok: '<link rel="icon"> で明示しておくと、確実に表示されます。' });
  }
  return item('favicon', 'basic', label, 'ng', 'ファビコンが見つかりません。', fix);
}

function checkViewport(doc) {
  const label = 'viewport（スマートフォン表示の目安）';
  const v = metaContent(doc, 'viewport');
  if (v === null) {
    return item('viewport', 'basic', label, 'ng', 'meta viewport がありません。', { fix: '<meta name="viewport" content="width=device-width, initial-scale=1"> を <head> に追加しないと、スマートフォンでは縮小されたPC向けの表示になります。' });
  }
  const details = [`content: ${v}`];
  if (!/width\s*=\s*device-width/i.test(v)) {
    return item('viewport', 'basic', label, 'warn', 'width=device-width が指定されていません。', { fix: 'content に width=device-width, initial-scale=1 を含めると、端末の幅に合わせて表示されます。' }, details);
  }
  if (/user-scalable\s*=\s*(no|0)/i.test(v) || /maximum-scale\s*=\s*1(\.0*)?(\s|,|$)/i.test(v)) {
    return item('viewport', 'basic', label, 'warn', '拡大表示（ピンチズーム）が禁止されています。', { fix: 'user-scalable=no や maximum-scale=1 は、文字を拡大して読みたい人の妨げになります。ゲームなど特別な理由がなければ外しましょう。' }, details);
  }
  return item('viewport', 'basic', label, 'ok', 'スマートフォン向けの viewport が設定されています。', { ok: '実機やブラウザの開発者ツールで、幅 360px 程度でも崩れないか確認しておきましょう。' }, details);
}

function checkLang(doc) {
  const label = 'ページの言語（lang属性）';
  if (!doc.lang) {
    return item('lang', 'basic', label, 'ng', '<html> に lang 属性がありません。', { fix: '<html lang="ja"> のように書くと、読み上げソフトが正しい言語で読み上げ、ブラウザの翻訳機能も正しく働きます。' });
  }
  return item('lang', 'basic', label, 'ok', `lang="${doc.lang}"`, { ok: doc.lang.toLowerCase().startsWith('ja') ? '' : '日本語のページなら lang="ja" にしましょう。' });
}

function checkNoindex(doc, page) {
  const label = '検索エンジンへの公開設定（noindex）';
  const metas = ['robots', 'googlebot'].flatMap((k) => metaContents(doc, k)).filter(Boolean);
  const header = page.headers?.get?.('x-robots-tag') || '';
  const details = [...metas.map((m) => `meta robots: ${m}`), ...(header ? [`X-Robots-Tag: ${header}`] : [])];
  if ([...metas, header].some((v) => /noindex|none/i.test(v))) {
    return item('noindex', 'seo', label, 'ng', 'noindex が指定されています（検索結果に表示されません）。', { fix: '開発中に付けた noindex が残っていないか確認してください。検索に載せたいページなら、meta robots や X-Robots-Tag ヘッダーの noindex を外しましょう。' }, details);
  }
  return item('noindex', 'seo', label, 'ok', 'noindex は指定されていません。', { ok: '' }, details);
}

/* ---- 規約・連絡先リンク ---- */

const LINK_PATTERNS = {
  privacy: { href: /privacy|kojinjoho|personal-?info/i, text: /プライバシー|個人情報|privacy/i },
  terms: { href: /terms|(^|[\/#_.-])tos([\/#_.-]|$)|kiyaku|disclaimer|menseki|legal/i, text: /利用規約|規約|免責|disclaimer|terms|legal/i },
  contact: { href: /^mailto:|contact|inquiry|otoiawase|toiawase|forms\.gle|docs\.google\.com\/forms|(typeform\.com|tally\.so|jotform\.com|form-mailer\.jp|formrun\.\w+|forms\.office\.com)\/[^?#\s]+|(^|[\/#_.?=-])forms?([\/#_.?=-]|$)/i, text: /お問い?合わ?せ|問い?合わ?せ|ご連絡|連絡先|contact/i }
};

function findLinks(doc, kind) {
  const p = LINK_PATTERNS[kind];
  return doc.anchors.filter((a) => a.href && (p.href.test(a.href) || p.text.test(a.text)));
}

function describeLinks(links) {
  return links.slice(0, 5).map((a) => `${a.text || '（テキストなし）'} → ${a.href}`);
}

function checkPrivacy(doc, usesTracking) {
  const label = 'プライバシーポリシーへのリンク';
  const found = findLinks(doc, 'privacy');
  if (found.length) {
    return item('privacy', 'trust', label, 'ok', 'プライバシーポリシーへのリンクが見つかりました。', { ok: 'アクセス解析・広告・Cookie・問い合わせで受け取る情報について、実際の内容と合っているか確認しましょう。' }, describeLinks(found));
  }
  return item('privacy', 'trust', label, 'ng', 'プライバシーポリシーへのリンクが見つかりません。', {
    fix: (usesTracking ? 'アクセス解析や広告のタグを使っているため、Google の規約上もプライバシーポリシーの掲載が必要です。' : '') +
      '取得する情報・利用目的・Cookie・第三者（解析や広告の事業者）について書いたページを用意し、フッターなどからリンクしましょう。'
  });
}

function checkTerms(doc) {
  const label = '利用規約・免責事項へのリンク';
  const found = findLinks(doc, 'terms');
  if (found.length) {
    return item('terms', 'trust', label, 'ok', '利用規約・免責事項へのリンクが見つかりました。', { ok: '' }, describeLinks(found));
  }
  return item('terms', 'trust', label, 'warn', '利用規約・免責事項へのリンクが見つかりません。', { fix: 'ツールやゲームを公開するなら、禁止事項・免責事項・サービスの変更や終了について書いたページを用意しておくと、トラブルのときに自分を守れます。' });
}

function checkContact(doc, rawHtml) {
  const label = '問い合わせ先';
  const found = findLinks(doc, 'contact');
  if (found.length) {
    return item('contact', 'trust', label, 'ok', '問い合わせ先へのリンクが見つかりました。', { ok: '問い合わせ先のメールアドレスやフォームが実際に届くか、一度送って確かめておきましょう。' }, describeLinks(found));
  }
  const visible = rawHtml.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]*>/g, ' ');
  const email = /[\w.+-]+@[\w-]+(\.[\w-]+)+/.exec(visible);
  if (email) {
    return item('contact', 'trust', label, 'ok', `メールアドレスの記載が見つかりました（${email[0]}）。`, { ok: 'mailto: のリンクにしておくと、スマートフォンからも連絡しやすくなります。' });
  }
  return item('contact', 'trust', label, 'ng', '問い合わせ先が見つかりません。', { fix: 'メールアドレス（mailto: リンク）や問い合わせフォームへのリンクを、フッターなどに置きましょう。Google AdSense の審査でも、運営者に連絡できることが求められます。' });
}

/* ---- 広告・解析タグ ---- */

function scriptsText(doc) {
  return doc.scripts.map((s) => `${s.attrs.src || ''}\n${s.content}`).join('\n');
}

export function detectAdsense(doc, html = '') {
  const pubs = new Set();
  const all = scriptsText(doc);
  for (const m of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/data-ad-client\s*=\s*["']?ca-pub-(\d{10,20})/gi)) pubs.add(`pub-${m[1]}`);
  const hasScript = /pagead2\.googlesyndication\.com\/pagead\/js\/adsbygoogle\.js/i.test(all) || /adsbygoogle/i.test(all);
  for (const m of all.matchAll(/ca-pub-(\d{10,20})/g)) pubs.add(`pub-${m[1]}`);
  const meta = metaContent(doc, 'google-adsense-account');
  if (meta) for (const m of meta.matchAll(/ca-pub-(\d{10,20})/g)) pubs.add(`pub-${m[1]}`);
  return { found: hasScript || !!meta, hasScript, meta: !!meta, pubs: [...pubs] };
}

function checkAdsense(adsense) {
  const label = 'Google AdSense のコード';
  if (adsense.found) {
    const details = [];
    if (adsense.hasScript) details.push('adsbygoogle.js の読み込みあり');
    if (adsense.meta) details.push('<meta name="google-adsense-account"> あり');
    if (adsense.pubs.length) details.push(`サイト運営者ID: ${adsense.pubs.join(', ')}`);
    return item('adsense', 'monetize', label, 'ok', 'AdSense のコードが見つかりました。', { ok: 'プライバシーポリシーに、Google などの第三者配信の広告で Cookie を使うことを記載しましょう。' }, details);
  }
  return item('adsense', 'monetize', label, 'warn', 'AdSense のコードは見つかりませんでした。', { fix: '広告を載せない場合はこのままで問題ありません。AdSense を使う場合は、審査用のコードを <head> 内に貼り付けましょう（タグマネージャー経由の場合は検出できません）。' });
}

const ANALYTICS = [
  { name: 'Google アナリティクス 4（gtag.js）', re: /googletagmanager\.com\/gtag\/js|gtag\(\s*['"]config['"]|\bG-[A-Z0-9]{6,}\b/ },
  { name: 'Google タグマネージャー', re: /googletagmanager\.com\/gtm\.js|\bGTM-[A-Z0-9]{4,}\b/ },
  { name: 'Cloudflare Web Analytics', re: /static\.cloudflareinsights\.com\/beacon/ },
  { name: 'Plausible', re: /plausible\.io\/js/ },
  { name: 'Microsoft Clarity', re: /clarity\.ms\/tag|\bclarity\s*\(/ },
  { name: 'Umami', re: /umami|data-website-id/ },
  { name: 'Vercel Analytics', re: /\/_vercel\/insights/ },
  { name: 'Fathom', re: /usefathom\.com/ },
  { name: 'Matomo', re: /matomo\.js|piwik\.js/ }
];

function checkAnalytics(doc) {
  const label = 'アクセス解析（gtag など）';
  const all = scriptsText(doc) + '\n' + doc.scripts.map((s) => s.attrs['data-website-id'] ? 'data-website-id' : '').join('');
  const found = ANALYTICS.filter((a) => a.re.test(all)).map((a) => a.name);
  if (found.length) {
    return item('analytics', 'monetize', label, 'ok', `${found.join('、')} が見つかりました。`, { ok: 'プライバシーポリシーに、利用している解析ツールと Cookie について記載しましょう。' });
  }
  if (/google-analytics\.com\/analytics\.js|\bUA-\d+-\d+\b/.test(all)) {
    return item('analytics', 'monetize', label, 'warn', '旧ユニバーサル アナリティクス（UA）のタグのみ見つかりました。', { fix: 'ユニバーサル アナリティクスは計測を終了しています。Google アナリティクス 4 のタグ（gtag.js）に置き換えましょう。' });
  }
  const guess = doc.scripts.map((s) => s.attrs.src || '').filter((src) => /analytics|gtag|ga4|tracking/i.test(src));
  if (guess.length) {
    return item('analytics', 'monetize', label, 'ok', '解析用と思われるスクリプトが見つかりました（ファイル名から推定）。', { ok: '動的に読み込むタグは確定できないため、解析ツールのリアルタイム表示で計測されているか確認してください。' }, guess.map((g) => `script: ${g}`));
  }
  return item('analytics', 'monetize', label, 'warn', 'アクセス解析のタグは見つかりませんでした。', { fix: '公開後の利用状況を知りたい場合は、Google アナリティクス 4 や Cloudflare Web Analytics などを入れておくと改善に役立ちます。入れた場合はプライバシーポリシーへの記載も忘れずに。' });
}

/* ---- ads.txt / robots.txt / sitemap.xml ---- */

export function parseAdsTxt(body) {
  const lines = body.split(/\r?\n/).map((l) => l.replace(/#.*/, '').trim()).filter(Boolean);
  const google = lines.filter((l) => /^google\.com\s*,/i.test(l));
  const pubs = google.map((l) => (l.split(',')[1] || '').trim().toLowerCase()).filter(Boolean);
  return { lines: lines.length, google, pubs };
}

async function fetchAdsTxt(fetcher, host) {
  const res = await tryGet(fetcher, `https://${host}/ads.txt`, { maxBytes: LIMITS.maxTextBytes, accept: 'text/plain' });
  if (!res.ok || looksLikeHtml(res)) return { host, exists: false, status: res.status, error: res.error };
  return { host, exists: true, ...parseAdsTxt(res.body) };
}

async function checkAdsTxt(fetcher, pageUrl, adsense) {
  const label = 'ads.txt（広告の販売者情報）';
  const host = new URL(pageUrl).hostname;
  const root = registrableDomain(host);
  const isSub = root !== host;
  const [own, rootRes] = await Promise.all([
    isSub ? fetchAdsTxt(fetcher, host) : null,
    fetchAdsTxt(fetcher, root)
  ]);
  const describe = (r) => !r.exists
    ? `https://${r.host}/ads.txt: 見つかりません${r.status ? `（ステータス ${r.status}）` : ''}`
    : `https://${r.host}/ads.txt: ${r.lines}行、google.com の行 ${r.google.length}件${r.google.length ? `（${r.google.join(' / ')}）` : ''}`;
  const details = [rootRes, own].filter(Boolean).map(describe);
  if (isSub) details.push(`チェック対象はサブドメインのため、ルートドメイン（${root}）の ads.txt も確認しました。`);
  else if (isHostedSubdomain(host)) details.push(`${host} はホスティングサービスのサブドメインのため、このホスト直下を ads.txt の設置場所として扱いました。`);

  if (rootRes.exists && rootRes.google.length) {
    const mismatch = adsense.pubs.filter((p) => !rootRes.pubs.includes(p));
    if (mismatch.length) {
      return item('adstxt', 'monetize', label, 'warn', `ads.txt に、ページの AdSense のID（${mismatch.join(', ')}）がありません。`, { fix: `AdSense の管理画面に表示される ads.txt の1行（google.com, ${mismatch[0]}, DIRECT, f08c47fec0942fa0）を ${root} の ads.txt に追加しましょう。` }, details);
    }
    return item('adstxt', 'monetize', label, 'ok', `${root} の ads.txt に google.com の行があります。`, { ok: '' }, details);
  }
  if (isSub && own && own.exists && own.google.length) {
    return item('adstxt', 'monetize', label, adsense.found ? 'ng' : 'warn', `サブドメイン（${host}）には ads.txt がありますが、ルートドメイン（${root}）にはありません。`, { fix: `AdSense はルートドメインの ads.txt を確認します。https://${root}/ads.txt にも google.com の行を置きましょう。` }, details);
  }
  if (rootRes.exists) {
    return item('adstxt', 'monetize', label, adsense.found ? 'ng' : 'warn', 'ads.txt はありますが、google.com の行がありません。', { fix: 'AdSense を使う場合は「google.com, pub-XXXXXXXXXXXXXXXX, DIRECT, f08c47fec0942fa0」の行を追加しましょう（pub- 以降は自分のサイト運営者ID）。' }, details);
  }
  return item('adstxt', 'monetize', label, adsense.found ? 'ng' : 'warn', `${root} に ads.txt が見つかりません。`, {
    fix: adsense.found
      ? `AdSense のコードがあるため、https://${root}/ads.txt に「google.com, pub-XXXXXXXXXXXXXXXX, DIRECT, f08c47fec0942fa0」を置きましょう。ないと広告の収益が減ることがあります。`
      : `広告を載せない場合は不要です。AdSense を使う予定なら、https://${root}/ads.txt を用意しましょう。`
  }, details);
}

export function parseRobots(body) {
  const sitemaps = [];
  let groupAgents = [];
  let inRules = false;
  let disallowRoot = false;
  let allowSome = false;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.replace(/#.*/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
    } else if (key === 'user-agent') {
      if (inRules) {
        groupAgents = [];
        inRules = false;
      }
      groupAgents.push(value);
    } else if (key === 'disallow' || key === 'allow') {
      inRules = true;
      if (!groupAgents.includes('*')) continue;
      if (key === 'disallow' && value === '/') disallowRoot = true;
      if (key === 'allow' && value) allowSome = true;
    }
  }
  return { sitemaps, blocksAll: disallowRoot && !allowSome };
}

async function checkRobots(fetcher, origin) {
  const label = 'robots.txt';
  const url = `${origin}/robots.txt`;
  const res = await tryGet(fetcher, url, { maxBytes: LIMITS.maxTextBytes, accept: 'text/plain' });
  if (!res.ok || looksLikeHtml(res)) {
    const r = item('robots', 'crawl', label, 'warn', `${url} が見つかりません${res.status ? `（ステータス ${res.status}）` : ''}。`, { fix: 'なくても検索には載りますが、「User-agent: *」「Allow: /」「Sitemap: https://…/sitemap.xml」を書いた robots.txt を置くと、クローラーにサイトマップの場所を伝えられます。SPA で存在しないパスにも index.html を返す設定の場合は、robots.txt を実ファイルとして配置してください。' });
    return { result: r, sitemaps: [] };
  }
  const parsed = parseRobots(res.body);
  const details = parsed.sitemaps.map((s) => `Sitemap: ${s}`);
  if (parsed.blocksAll) {
    return { result: item('robots', 'crawl', label, 'ng', 'すべてのクローラーに対して、サイト全体のクロールを禁止しています（Disallow: /）。', { fix: '開発中の設定が残っていないか確認してください。検索に載せたい場合は「Disallow: /」を外しましょう。' }, details), sitemaps: parsed.sitemaps };
  }
  return { result: item('robots', 'crawl', label, 'ok', `robots.txt があります${parsed.sitemaps.length ? '（Sitemap の記載あり）' : ''}。`, { ok: parsed.sitemaps.length ? '' : 'robots.txt に「Sitemap: https://…/sitemap.xml」を書いておくと、サイトマップが見つけてもらいやすくなります。' }, details), sitemaps: parsed.sitemaps };
}

async function checkSitemap(fetcher, origin, robotsSitemaps) {
  const label = 'sitemap.xml';
  const candidates = [...new Set([...robotsSitemaps.slice(0, 2), `${origin}/sitemap.xml`])];
  const details = [];
  for (const c of candidates) {
    let u;
    try {
      u = new URL(c, origin);
    } catch {
      details.push(`${c}: URLが正しくありません`);
      continue;
    }
    if (u.protocol !== 'https:') {
      details.push(`${c}: https 以外のため確認していません`);
      continue;
    }
    const res = await tryGet(fetcher, u, { maxBytes: LIMITS.maxTextBytes, accept: 'application/xml,text/xml' });
    if (res.ok && /<(urlset|sitemapindex)\b/i.test(res.body)) {
      const count = (res.body.match(/<loc>/gi) || []).length;
      details.push(`${u.href}: ${/<sitemapindex/i.test(res.body) ? 'サイトマップインデックス' : 'URLセット'}、<loc> ${count}件${res.truncated ? '以上' : ''}`);
      return item('sitemap', 'crawl', label, 'ok', 'サイトマップが見つかりました。', { ok: '公開後は Google Search Console にサイトマップを登録しておきましょう。' }, details);
    }
    details.push(`${u.href}: ${res.ok ? 'サイトマップの形式ではありません' : `見つかりません${res.status ? `（ステータス ${res.status}）` : ''}`}`);
  }
  return item('sitemap', 'crawl', label, 'warn', 'サイトマップが見つかりません。', { fix: 'ページ数が少ないサイトでは必須ではありませんが、/sitemap.xml を用意して robots.txt と Google Search Console に登録すると、新しいページが見つかりやすくなります。' }, details);
}

/* ---------- 全体 ---------- */

export function score(items) {
  if (!items.length) return 0;
  return Math.round((items.reduce((s, i) => s + POINTS[i.status], 0) / items.length) * 100);
}

export async function runChecks(targetUrl, fetcher) {
  const page = await fetcher.get(targetUrl, { maxBytes: LIMITS.maxHtmlBytes, accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' });
  const final = new URL(page.url);
  const origin = final.origin;
  const doc = parseHtml(page.body);
  const adsense = detectAdsense(doc, page.body);
  const analytics = checkAnalytics(doc);

  const [favicon, adstxt, robots] = await Promise.all([
    checkFavicon(doc, page.url, fetcher),
    checkAdsTxt(fetcher, page.url, adsense),
    checkRobots(fetcher, origin)
  ]);
  const sitemap = await checkSitemap(fetcher, origin, robots.sitemaps);

  const items = [
    checkHttps(page),
    checkViewport(doc),
    checkLang(doc),
    favicon,
    checkTitle(doc),
    checkDescription(doc),
    checkOgp(doc),
    checkNoindex(doc, page),
    checkPrivacy(doc, adsense.found || analytics.status === 'ok'),
    checkTerms(doc),
    checkContact(doc, page.body),
    robots.result,
    sitemap,
    checkAdsense(adsense),
    adstxt,
    analytics
  ];
  const counts = { ok: 0, warn: 0, ng: 0 };
  for (const i of items) counts[i.status]++;

  const notes = ['JavaScript で後から描画される内容は確認できないため、最初に返される HTML だけを見て判定しています。'];
  if (page.truncated) notes.push('HTML が大きいため、先頭部分だけを確認しました。');

  return {
    url: targetUrl.href,
    finalUrl: page.url,
    checkedAt: new Date().toISOString(),
    score: score(items),
    counts,
    categories: CATEGORIES,
    items,
    notes
  };
}
