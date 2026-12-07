'use strict';
/* ULTRON — note reader.
 *
 * Renders REAL markdown out of the user's Obsidian vault into #reader.
 * Vault content is untrusted input: every byte is HTML-escaped BEFORE any
 * markup is inserted, so a note containing <script> or <img onerror=...>
 * renders as inert visible text. No external libraries (CSP + offline).
 *
 * Exposes window.UltronReader = { init, open, close, isOpen, setGraph }.
 */
(function () {

  var IDS = ['reader', 'reader-title', 'reader-close', 'reader-path', 'reader-meta',
             'reader-tags', 'reader-trunc', 'reader-body', 'reader-backlinks',
             'reader-outlinks', 'reader-reveal', 'reader-status'];

  var el = {}, api = null, graph = null, onNav = null, current = null;
  var byId = {}, byBase = {};

  // --------------------------------------------------------------- escaping --
  var ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(s) { return String(s).replace(/[&<>"']/g, function (c) { return ESC[c]; }); }

  // -------------------------------------------------------------- resolving --
  function indexGraph(g) {
    graph = g; byId = {}; byBase = {};
    if (!g || !g.notes) return;
    for (var i = 0; i < g.notes.length; i++) {
      var n = g.notes[i];
      byId[n.id] = n;
      var base = n.id.split('/').pop();
      (byBase[base] = byBase[base] || []).push(n.id);
    }
  }

  /* Same resolution order the scanner uses: exact id, id+.md, unique basename,
     unique path-suffix. Returns null when genuinely ambiguous — we never guess,
     because a fabricated edge is worse than a visibly dead link. */
  function resolve(raw) {
    if (!raw) return null;
    var t = String(raw).split('#')[0].split('|')[0].trim()
      .replace(/\\/g, '/').replace(/^\.\//, '').replace(/\.md$/i, '');
    if (!t) return null;
    if (byId[t]) return t;
    var base = t.split('/').pop();
    if (byBase[t] && byBase[t].length === 1) return byBase[t][0];
    if (byBase[base] && byBase[base].length === 1 && t === base) return byBase[base][0];
    var hits = [], k;
    for (k in byId) if (k === t || k.slice(-(t.length + 1)) === '/' + t) hits.push(k);
    return hits.length === 1 ? hits[0] : null;
  }

  function titleOf(id) { return (byId[id] && byId[id].title) || id.split('/').pop(); }

  // ------------------------------------------------------- inline markdown ---
  // Input is ALREADY escaped. We only ever add our own tags.
  function inline(s) {
    var code = [];
    s = s.replace(/`([^`]+)`/g, function (m, c) {
      code.push('<code>' + c + '</code>'); return 'C' + (code.length - 1) + '';
    });

    // [[wikilink]] / [[target|display]] -> real navigation, dead links marked
    s = s.replace(/\[\[([^\]]+)\]\]/g, function (m, inner) {
      var parts = inner.split('|'), target = parts[0], label = parts[1] || parts[0];
      var id = resolve(target);
      label = label.split('#')[0].trim() || target;
      if (!id) return '<span class="wl dead" title="unresolved link">' + label + '</span>';
      return '<a class="wl" data-nav="' + esc(id) + '" title="' + esc(id) + '">' + label + '</a>';
    });

    // [text](url) — only http/https/obsidian survive; anything else is defanged
    s = s.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, function (m, txt, url) {
      if (!/^(https?:|obsidian:)/i.test(url)) return txt || url;
      return '<a class="ext" data-ext="' + esc(url) + '">' + (txt || url) + '</a>';
    });

    s = s.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g,
      function (m, pre, url) { return pre + '<a class="ext" data-ext="' + esc(url) + '">' + url + '</a>'; });

    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
    s = s.replace(/~~([^~]+)~~/g, '<s>$1</s>');

    return s.replace(/C(\d+)/g, function (m, i) { return code[+i]; });
  }

  // -------------------------------------------------------- block markdown ---
  function renderMarkdown(src) {
    var body = String(src).replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''); // drop frontmatter
    var text = esc(body).replace(/\r\n/g, '\n');

    var fences = [];
    text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, function (m, c) {
      fences.push('<pre><code>' + c.replace(/\n$/, '') + '</code></pre>');
      return 'F' + (fences.length - 1) + '';
    });

    var lines = text.split('\n'), out = [], para = [], list = null, quote = [], i;

    function flushPara() { if (para.length) { out.push('<p>' + inline(para.join(' ')) + '</p>'); para = []; } }
    function flushList() { if (list) { out.push('<' + list.tag + '>' + list.items.join('') + '</' + list.tag + '>'); list = null; } }
    function flushQuote() { if (quote.length) { out.push('<blockquote>' + inline(quote.join(' ')) + '</blockquote>'); quote = []; } }
    function flushAll() { flushPara(); flushList(); flushQuote(); }

    for (i = 0; i < lines.length; i++) {
      var ln = lines[i], m;

      if (/^F\d+$/.test(ln.trim())) { flushAll(); out.push(ln.trim()); continue; }
      if (!ln.trim()) { flushAll(); continue; }

      if ((m = ln.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
        flushAll();
        var h = m[1].length;
        out.push('<h' + h + '>' + inline(m[2].replace(/\s+#+\s*$/, '')) + '</h' + h + '>');
        continue;
      }
      if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(ln)) { flushAll(); out.push('<hr />'); continue; }

      if ((m = ln.match(/^\s{0,3}&gt;\s?(.*)$/))) { flushPara(); flushList(); quote.push(m[1]); continue; }

      if ((m = ln.match(/^\s{0,3}[-*+]\s+(.*)$/))) {
        flushPara(); flushQuote();
        if (!list || list.tag !== 'ul') { flushList(); list = { tag: 'ul', items: [] }; }
        list.items.push('<li>' + inline(m[1]) + '</li>'); continue;
      }
      if ((m = ln.match(/^\s{0,3}\d+[.)]\s+(.*)$/))) {
        flushPara(); flushQuote();
        if (!list || list.tag !== 'ol') { flushList(); list = { tag: 'ol', items: [] }; }
        list.items.push('<li>' + inline(m[1]) + '</li>'); continue;
      }
      if (/^\s{0,3}\|/.test(ln)) {                       // tables -> readable text rows
        flushList(); flushQuote();
        if (!/^[\s|:-]+$/.test(ln)) para.push(ln.replace(/^\s*\|/, '').replace(/\|\s*$/, '').replace(/\s*\|\s*/g, ' · '));
        continue;
      }

      flushList(); flushQuote();
      para.push(ln.trim());
    }
    flushAll();

    return out.join('\n').replace(/F(\d+)/g, function (m, k) { return fences[+k]; });
  }

  // -------------------------------------------------------------- rendering --
  function relList(host, ids) {
    if (!ids || !ids.length) { host.innerHTML = '<span class="rel-empty">none</span>'; return; }
    var html = '', i;
    for (i = 0; i < ids.length; i++)
      html += '<button class="rel" type="button" data-nav="' + esc(ids[i]) + '">' + esc(titleOf(ids[i])) + '</button>';
    host.innerHTML = html;
  }

  function bytes(n) {
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(1) + ' MB';
  }

  function paint(note) {
    current = note.id;
    el['reader-title'].textContent = note.title || note.id;
    el['reader-path'].textContent = note.path || (note.id + '.md');
    el['reader-meta'].textContent =
      bytes(note.sizeBytes || 0) + ' · ' +
      (note.mtime ? new Date(note.mtime).toLocaleDateString() : 'unknown') + ' · ' +
      ((note.backlinks || []).length) + ' in / ' + ((note.links || []).length) + ' out';

    var tags = (byId[note.id] && byId[note.id].tags) || note.tags || [], th = '', t;
    for (t = 0; t < tags.length; t++) th += '<span class="tag">#' + esc(tags[t]) + '</span>';
    el['reader-tags'].innerHTML = th;

    if (note.truncated) {
      el['reader-trunc'].hidden = false;
      el['reader-trunc'].textContent =
        'TRUNCATED — showing the first ' + bytes(note.content.length) + ' of ' + bytes(note.sizeBytes) + '.';
    } else { el['reader-trunc'].hidden = true; }

    el['reader-body'].innerHTML = renderMarkdown(note.content || '');
    el['reader-body'].scrollTop = 0;
    relList(el['reader-backlinks'], note.backlinks);
    relList(el['reader-outlinks'], note.links);
    el['reader-status'].textContent = '';
  }

  // ------------------------------------------------------------------- api ---
  function open(id) {
    if (!id) return;
    el.reader.hidden = false;
    el.reader.classList.add('open');
    el['reader-status'].textContent = 'loading…';

    if (!api || !api.getNote) {                      // standalone / mock mode
      paint({ id: id, title: titleOf(id), path: id + '.md', sizeBytes: 0, mtime: Date.now(),
              content: '# ' + titleOf(id) + '\n\nNo vault bridge — running on mock data.\n',
              links: (byId[id] && byId[id].links) || [], backlinks: (byId[id] && byId[id].backlinks) || [] });
      return;
    }

    Promise.resolve(api.getNote(id)).then(function (n) {
      if (!n || n.ok === false) {
        el['reader-body'].innerHTML = '';
        el['reader-title'].textContent = titleOf(id);
        el['reader-status'].textContent = 'could not read note: ' + esc((n && n.error) || 'unknown');
        return;
      }
      paint(n);
    }).catch(function (e) {
      el['reader-status'].textContent = 'read failed: ' + esc(e && e.message ? e.message : e);
    });
  }

  function close() {
    el.reader.classList.remove('open');
    el.reader.hidden = true;
    current = null;
  }

  function isOpen() { return !el.reader.hidden; }

  function init(bridge, navigate) {
    api = bridge; onNav = navigate;
    for (var i = 0; i < IDS.length; i++) el[IDS[i]] = document.getElementById(IDS[i]);

    el['reader-close'].addEventListener('click', close);

    el['reader-reveal'].addEventListener('click', function () {
      if (!current) return;
      if (!api || !api.revealNote) { el['reader-status'].textContent = 'no vault bridge'; return; }
      Promise.resolve(api.revealNote(current)).then(function (r) {
        el['reader-status'].textContent = (r && r.ok) ? ('opened via ' + (r.via || 'obsidian')) : 'could not open';
      }).catch(function () { el['reader-status'].textContent = 'could not open'; });
    });

    // one delegated handler covers wikilinks in the body and both relation lists
    el.reader.addEventListener('click', function (ev) {
      var nav = ev.target.closest ? ev.target.closest('[data-nav]') : null;
      if (nav) { ev.preventDefault(); var id = nav.getAttribute('data-nav'); if (onNav) onNav(id); open(id); return; }
      var ext = ev.target.closest ? ev.target.closest('[data-ext]') : null;
      if (ext && api && api.openExternal) { ev.preventDefault(); api.openExternal(ext.getAttribute('data-ext')); }
    });

    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape' && isOpen()) close(); });
  }

  window.UltronReader = { init: init, open: open, close: close, isOpen: isOpen, setGraph: indexGraph };
})();
