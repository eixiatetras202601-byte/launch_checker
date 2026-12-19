/*
 * app.js — 公開前チェックの画面
 *   フォーム送信 → /api/check を呼ぶ → 結果を描画。
 *   チェック対象は ?url= に入れるので、そのURLを共有すると同じチェックをやり直せます。
 */
(function () {
  'use strict';

  var STATUS = {
    ok: { label: 'OK', icon: '✓' },
    warn: { label: '要確認', icon: '!' },
    ng: { label: '不足', icon: '×' }
  };

  var $ = function (id) { return document.getElementById(id); };
  var form = $('check-form');
  var input = $('url-input');
  var submitBtn = $('submit-btn');
  var errorBox = $('url-error');
  var statusBox = $('status');
  var results = $('results');
  var inflight = null;

  function h(tag, attrs, kids) {
    var e = document.createElement(tag);
    for (var k in attrs || {}) {
      if (k === 'text') e.textContent = attrs[k];
      else if (attrs[k] != null) e.setAttribute(k, attrs[k]);
    }
    (kids || []).forEach(function (c) { if (c) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }

  // 入力値を https の URL に整える。問題があればエラーメッセージを返す
  function normalize(raw) {
    var v = (raw || '').trim();
    if (!v) return { error: 'URLを入力してください。' };
    if (!/^[a-z][a-z0-9+.-]*:/i.test(v)) v = 'https://' + v;
    var u;
    try { u = new URL(v); } catch (e) { return { error: 'URLの形式が正しくありません。' }; }
    if (u.protocol !== 'https:') return { error: 'https:// で始まるURLのみチェックできます。' };
    u.hash = '';
    return { url: u.href };
  }

  function showError(msg) {
    errorBox.textContent = msg;
    errorBox.hidden = !msg;
    if (msg) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
  }

  function setStatus(msg, loading) {
    statusBox.textContent = msg;
    statusBox.classList.toggle('loading', !!loading);
  }

  function shareUrlFor(url) {
    return location.origin + location.pathname + '?url=' + encodeURIComponent(url);
  }

  function run(raw, historyMode) {
    var n = normalize(raw);
    if (n.error) {
      showError(n.error);
      input.focus();
      return;
    }
    showError('');
    input.value = n.url;
    var share = shareUrlFor(n.url);
    if (historyMode === 'push' && location.href !== share) history.pushState({ url: n.url }, '', share);
    else if (historyMode === 'replace') history.replaceState({ url: n.url }, '', share);

    if (inflight) inflight.abort();
    var ctrl = new AbortController();
    inflight = ctrl;
    submitBtn.disabled = true;
    results.setAttribute('aria-busy', 'true');
    setStatus('チェックしています…（10秒ほどかかることがあります）', true);

    fetch('/api/check?url=' + encodeURIComponent(n.url), { signal: ctrl.signal, headers: { accept: 'application/json' } })
      .then(function (res) {
        return res.json().catch(function () { return { error: 'サーバーから正しい応答がありませんでした（ステータス ' + res.status + '）。' }; });
      })
      .then(function (data) {
        if (ctrl !== inflight) return;
        if (data.error) {
          results.hidden = true;
          setStatus('');
          showError(data.error);
          input.focus();
          return;
        }
        render(data, share);
        setStatus('チェックが完了しました。スコアは ' + data.score + ' 点です。');
        $('results-title').focus();
      })
      .catch(function (e) {
        if (e.name === 'AbortError') return;
        setStatus('');
        showError('チェックを実行できませんでした。通信状態を確認して、もう一度お試しください。');
      })
      .finally(function () {
        if (ctrl !== inflight) return;
        inflight = null;
        submitBtn.disabled = false;
        results.removeAttribute('aria-busy');
      });
  }

  function render(data, share) {
    var box = $('score-box');
    box.className = 'score ' + (data.score >= 80 ? 'good' : data.score >= 50 ? 'mid' : 'low');
    $('score-num').textContent = data.score;
    $('count-ok').textContent = data.counts.ok;
    $('count-warn').textContent = data.counts.warn;
    $('count-ng').textContent = data.counts.ng;
    $('target-url').textContent = data.url;
    $('final-url').textContent = data.finalUrl;
    $('checked-at').textContent = new Date(data.checkedAt).toLocaleString('ja-JP');
    $('share-url').value = share;

    var groups = $('item-groups');
    groups.textContent = '';
    data.categories.forEach(function (cat) {
      var items = data.items.filter(function (i) { return i.category === cat.id; });
      if (!items.length) return;
      var allOk = items.every(function (i) { return i.status === 'ok'; });
      var headingId = 'cat-' + cat.id;
      groups.appendChild(h('section', { class: 'group' + (allOk ? ' all-ok' : ''), 'aria-labelledby': headingId }, [
        h('h3', { id: headingId, text: cat.label }),
        h('ul', { class: 'items' }, items.map(renderItem))
      ]));
    });

    var notes = $('notes');
    notes.textContent = '';
    (data.notes || []).forEach(function (n) { notes.appendChild(h('li', { text: n })); });
    results.hidden = false;
  }

  function renderItem(it) {
    var st = STATUS[it.status];
    var kids = [
      h('div', { class: 'item-head' }, [
        h('span', { class: 'pill ' + it.status }, [h('span', { 'aria-hidden': 'true', text: st.icon + ' ' }), st.label]),
        h('h4', { text: it.label })
      ]),
      h('p', { class: 'item-summary', text: it.summary })
    ];
    if (it.hint) kids.push(h('p', { class: 'item-hint', text: it.hint }));
    if (it.details && it.details.length) {
      kids.push(h('details', null, [
        h('summary', { text: '詳細' }),
        h('ul', null, it.details.map(function (d) { return h('li', { text: d }); }))
      ]));
    }
    return h('li', { class: 'item ' + it.status }, kids);
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    run(input.value, 'push');
  });

  input.addEventListener('input', function () { if (!errorBox.hidden) showError(''); });

  $('copy-btn').addEventListener('click', function () {
    var field = $('share-url');
    var btn = this;
    var done = function () {
      btn.textContent = 'コピーしました';
      setStatus('共有用URLをコピーしました。');
      setTimeout(function () { btn.textContent = 'コピー'; }, 2000);
    };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(field.value).then(done, function () { field.select(); });
    } else {
      field.select();
      try { if (document.execCommand('copy')) done(); } catch (e) { /* 選択状態のまま手動でコピーしてもらう */ }
    }
  });

  $('filter').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-filter]');
    if (!btn) return;
    Array.prototype.forEach.call(this.querySelectorAll('[data-filter]'), function (b) {
      b.setAttribute('aria-pressed', String(b === btn));
    });
    results.classList.toggle('todo-only', btn.dataset.filter === 'todo');
  });

  function fromLocation() {
    var u = new URLSearchParams(location.search).get('url');
    if (u) {
      input.value = u;
      run(u, 'replace');
    } else {
      if (inflight) inflight.abort();
      input.value = '';
      results.hidden = true;
      setStatus('');
    }
  }

  window.addEventListener('popstate', fromLocation);
  fromLocation();
})();
