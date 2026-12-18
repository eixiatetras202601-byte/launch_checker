/*
 * html.js — チェックに必要な部分だけを取り出す軽量な HTML パーサー
 *   DOM は組み立てず、正規表現でタグと属性を拾います（壊れた HTML でも止まらないことを優先）。
 */

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      try {
        return String.fromCodePoint(code);
      } catch {
        return m;
      }
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

export function parseAttrs(src) {
  const attrs = {};
  const re = /([^\s=\/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(src))) {
    const name = m[1].toLowerCase();
    if (name in attrs) continue;
    attrs[name] = decodeEntities(m[2] ?? m[3] ?? m[4] ?? '');
  }
  return attrs;
}

function textOf(fragment) {
  return decodeEntities(fragment.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
}

const TAG_RE = /<([a-zA-Z][a-zA-Z0-9-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/g;

export function parseHtml(html) {
  const out = { lang: null, hasHtmlTag: false, title: null, metas: [], links: [], anchors: [], scripts: [] };
  let s = html.replace(/<!--[\s\S]*?-->/g, '');

  s = s.replace(/<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/script\s*>/gi, (_, a, body) => {
    out.scripts.push({ attrs: parseAttrs(a), content: body });
    return ' ';
  });
  s = s.replace(/<(style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, (m, tag) => (tag.toLowerCase() === 'noscript' ? m.replace(/<\/?noscript[^>]*>/gi, ' ') : ' '));

  const t = /<title\b[^>]*>([\s\S]*?)<\/title\s*>/i.exec(s.replace(/<(svg|math)\b[\s\S]*?<\/\1\s*>/gi, ' '));
  if (t) out.title = textOf(t[1]);

  s.replace(/<a\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/a\s*>/gi, (_, a, inner) => {
    const attrs = parseAttrs(a);
    const alt = [...inner.matchAll(/\balt\s*=\s*["']([^"']*)["']/gi)].map((x) => x[1]).join(' ');
    out.anchors.push({
      href: attrs.href || '',
      text: [textOf(inner), attrs['aria-label'] || '', attrs.title || '', alt].join(' ').trim()
    });
    return ' ';
  });

  let m;
  TAG_RE.lastIndex = 0;
  while ((m = TAG_RE.exec(s))) {
    const tag = m[1].toLowerCase();
    if (tag === 'html' && !out.hasHtmlTag) {
      out.hasHtmlTag = true;
      const attrs = parseAttrs(m[2]);
      out.lang = 'lang' in attrs ? attrs.lang.trim() : null;
    } else if (tag === 'meta') {
      out.metas.push(parseAttrs(m[2]));
    } else if (tag === 'link') {
      out.links.push(parseAttrs(m[2]));
    }
  }
  return out;
}

// name= または property= で meta の content を探す（大文字小文字は区別しない）
export function metaContent(doc, key) {
  const k = key.toLowerCase();
  const hit = doc.metas.find((a) => (a.name || a.property || '').toLowerCase() === k);
  return hit ? (hit.content ?? '').trim() : null;
}

export function metaContents(doc, key) {
  const k = key.toLowerCase();
  return doc.metas.filter((a) => (a.name || a.property || '').toLowerCase() === k).map((a) => (a.content ?? '').trim());
}

export function linksByRel(doc, rel) {
  return doc.links.filter((l) => (l.rel || '').toLowerCase().split(/\s+/).includes(rel));
}
