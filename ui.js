'use strict';

/**
 * ULTRON HUD chrome.
 *
 * Replaces the LEGEND ui.js wholesale. Everything that drew the cosmic
 * starfield and the vault-atlas graph is gone -- that canvas, its force sim,
 * the star hit-testing, search and EXPLORE mode all went with it. What remains
 * is the frame around the core: window movement, the chrome buttons, and the
 * binding of real telemetry onto real panels.
 *
 * The core itself lives in core.js. The transcript is console.js. The Claude
 * Code lane is coderpanel.js. This file owns none of them.
 */

(function () {
  var U = window.ultron || {};

  function $(id) { return document.getElementById(id); }
  function txt(id, value) { var n = $(id); if (n) n.textContent = value; }

  function chip(id, label, cls) {
    var n = $(id);
    if (!n) return;
    n.textContent = label;
    n.className = 'chip' + (cls ? ' ' + cls : '');
  }

  // ---------------------------------------------------------------- traces --
  /**
   * Circuit traces from each panel toward the core, drawn once from the panels'
   * real measured positions -- so they stay correct at any window size instead
   * of being hardcoded to one resolution.
   */
  function drawTraces() {
    var svg = $('traces');
    if (!svg) return;
    while (svg.firstChild) svg.removeChild(svg.firstChild);

    var cx = window.innerWidth / 2, cy = window.innerHeight / 2;
    var gap = 208;                                   // clear of the core bezel
    var NS = 'http://www.w3.org/2000/svg';

    ['p-diag', 'p-alert', 'p-tasks', 'p-vault'].forEach(function (id) {
      var el = $(id);
      if (!el) return;
      var r = el.getBoundingClientRect();
      var left = r.left < cx;
      var x = left ? r.right : r.left;
      var y = r.top + r.height / 2;
      var tx = cx + (left ? -gap : gap);
      var mid = (x + tx) / 2;

      var p = document.createElementNS(NS, 'path');
      p.setAttribute('d', 'M ' + x + ' ' + y + ' H ' + mid +
                          ' L ' + (mid + (left ? 40 : -40)) + ' ' + cy + ' H ' + tx);
      svg.appendChild(p);

      var dot = document.createElementNS(NS, 'circle');
      dot.setAttribute('cx', x); dot.setAttribute('cy', y); dot.setAttribute('r', 2.2);
      svg.appendChild(dot);
    });
  }

  // ----------------------------------------------------------------- drag ---
  /**
   * Manual window movement in SCREEN space. Client coordinates are relative to
   * the window being moved, which feeds its own motion back and jitters.
   */
  function wireDrag() {
    var strip = $('drag-strip');
    if (!strip || !U.moveWindow) return;
    var dragging = false, lastX = 0, lastY = 0;

    strip.addEventListener('mousedown', function (e) {
      if (e.button !== 0 || e.target.closest('.wbtn')) return;
      dragging = true; lastX = e.screenX; lastY = e.screenY;
      document.body.classList.add('dragging');
      e.preventDefault();
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      var dx = e.screenX - lastX, dy = e.screenY - lastY;
      lastX = e.screenX; lastY = e.screenY;
      if (dx || dy) U.moveWindow(dx, dy);
    });
    window.addEventListener('mouseup', function () {
      dragging = false;
      document.body.classList.remove('dragging');
    });
  }

  // --------------------------------------------------------------- chrome ---
  function wireChrome() {
    var send = function (cmd) { if (U.windowCmd) U.windowCmd(cmd); };
    var map = { 'win-pin': 'pin', 'win-min': 'minimize', 'win-full': 'fullscreen', 'win-close': 'close' };

    Object.keys(map).forEach(function (id) {
      var b = $(id);
      if (b) b.addEventListener('click', function () { send(map[id]); });
    });

    var ghost = $('win-ghost');
    if (ghost) {
      ghost.addEventListener('click', function () {
        var on = !document.body.classList.contains('ghost');
        document.body.classList.toggle('ghost', on);
        ghost.classList.toggle('on', on);
        if (U.setGhost) U.setGhost(on);
      });
    }

    var THEMES = ['black', 'blue', 'mix', 'white'];
    var theme = $('win-theme');
    if (theme) {
      theme.addEventListener('click', function () {
        var cur = 'black';
        try { cur = localStorage.getItem('ultron.theme') || 'black'; } catch (e) { /* ignore */ }
        var next = THEMES[(THEMES.indexOf(cur) + 1) % THEMES.length];
        if (window.UltronCore) window.UltronCore.setTheme(next);
        theme.textContent = next.toUpperCase();
      });
      try { theme.textContent = (localStorage.getItem('ultron.theme') || 'black').toUpperCase(); }
      catch (e) { /* ignore */ }
    }

    if (U.onWindowState) {
      U.onWindowState(function (s) {
        if (!s) return;
        // main sends `pinned`; reading `alwaysOnTop` was always undefined, so
        // the PIN button never lit up even when the window was pinned.
        var pin = $('win-pin');
        if (pin) pin.classList.toggle('on', !!s.pinned);
        var full = $('win-full');
        if (full) full.classList.toggle('on', !!s.fullscreen);
      });
    }
  }

  // ---------------------------------------------------------- live binding --
  function fmtUptime(seconds) {
    var s = Math.max(0, Math.floor(seconds || 0));
    if (s < 60) return s + 's';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    return Math.floor(s / 3600) + 'h ' + Math.floor((s % 3600) / 60) + 'm';
  }

  function wireData() {
    if (U.onTelemetry) {
      U.onTelemetry(function (t) {
        if (!t) return;
        txt('d-cpu', (t.cpuLoad != null ? t.cpuLoad : '—') + '%');
        txt('d-mem', (t.freeMemPct != null ? t.freeMemPct : '—') + '% free');
        txt('d-up', fmtUptime(t.uptime));
      });
    }

    if (U.onVoice) {
      U.onVoice(function (v) {
        if (!v) return;
        txt('d-mic', v.speech ? 'live · speech' : 'live');
      });
    }

    if (U.onSpeech) {
      U.onSpeech(function (p) {
        if (!p) return;
        txt('d-voice', p.speaking ? 'kokoro · speaking' : 'kokoro · ready');
      });
    }

    if (U.onVoice) {
      U.onVoice(function (v) {
        // Red means ULTRON will not speak. Only `silent` sets it; `ready`
        // clears it. Other states (error, offline) say nothing about mute
        // and must not silently un-red a muted assistant.
        if (!v || !v.state) return;
        if (v.state === 'silent') document.body.classList.add('state-muted');
        else if (v.state === 'ready') document.body.classList.remove('state-muted');
      });
    }

    if (U.onDirectives) {
      U.onDirectives(function (d) {
        var n = (d && d.rules != null) ? d.rules : (Array.isArray(d) ? d.length : 0);
        txt('a-directives', n + ' rule' + (n === 1 ? '' : 's'));
      });
    }

    if (U.onGameMode) {
      U.onGameMode(function (on) {
        document.body.classList.toggle('silent', !!on);
        // Violet: a game owns the mic, so the wake word is mandatory. The
        // colour is the answer to "why is it ignoring me".
        document.body.classList.toggle('state-apex', !!on);
        txt('a-silent', on ? 'ACTIVE · apex detected' : 'off');
        chip('alert-chip', on ? 'SILENT' : 'CLEAR', on ? 'alert' : '');
        txt('status-text', on ? 'SILENT MODE · APEX DETECTED' : 'ALL SYSTEMS NOMINAL');
        txt('mast-text', on ? 'SYSTEM STATUS: SILENT' : 'SYSTEM STATUS: ONLINE');
      });
    }

    // The Claude Code roster doubles as the TASKS panel; coderpanel.js renders
    // the session rows into #coder-sessions, so we only own the empty state.
    if (U.onCoder) {
      U.onCoder(function (p) {
        var n = (p && p.sessions) ? p.sessions.length : 0;
        var empty = $('tasks-empty');
        if (empty) empty.style.display = n ? 'none' : '';
        chip('tasks-chip', n ? n + ' RUNNING' : 'IDLE', n ? 'on' : '');
        var pending = p && p.pending;
        txt('a-gate', pending ? 'AWAITING SPOKEN YES/NO' : 'clear');
        if (pending) chip('alert-chip', 'ASKING', 'warn');
      });
    }

    function paintGraph(g) {
      if (!g) return;
      // scanVault() returns its counters nested under `stats`. Reading
      // g.edgeCount / g.scanMs at the top level always yielded undefined, so
      // the panel showed "0 wikilinks" and a blank scan time while the main
      // log was correctly reporting 377 edges.
      var st = g.stats || {};
      var notes = st.noteCount != null ? st.noteCount : (g.notes || g.nodes || []).length;
      var links = st.edgeCount != null ? st.edgeCount
        : (g.edgeCount != null ? g.edgeCount : (g.edges || []).length);
      var scanMs = st.scanMs != null ? st.scanMs : g.scanMs;
      txt('v-notes', String(notes));
      txt('v-links', String(links));
      txt('v-scan', (scanMs != null ? scanMs + 'ms' : '—'));
      chip('vault-chip', 'LIVE', 'on');
      if (window.UltronReader && window.UltronReader.setGraph) window.UltronReader.setGraph(g);
    }

    if (U.getGraph) U.getGraph().then(paintGraph).catch(function () {});
    if (U.onGraphUpdated) U.onGraphUpdated(paintGraph);

    setInterval(function () {
      txt('v-clock', new Date().toLocaleTimeString('en-GB'));
    }, 1000);
  }

  // ------------------------------------------------------------------ boot --
  function boot() {
    wireDrag();
    wireChrome();
    wireData();
    drawTraces();
    window.addEventListener('resize', drawTraces);
    // Panels settle after their first data paint; redraw once so the traces
    // land on final geometry rather than the pre-layout guess.
    setTimeout(drawTraces, 900);

    txt('mast-text', 'SYSTEM STATUS: ONLINE');

    /* The TRANSCRIPT panel. console.js has always defined window.UltronConsole
       and subscribed to `ultron:conversation` inside init() -- but nothing
       ever CALLED it, so the panel sat empty while companion.js was faithfully
       sending every heard/reply pair into a channel with no listener.

       The method is init(), NOT mount(). Guarding with `&& .mount` turned a
       wrong name into a silent no-op: the panel never subscribed and nothing
       anywhere said so. Assert the shape and shout instead of skipping. */
    if (!window.UltronConsole || typeof window.UltronConsole.init !== 'function') {
      console.error('[ultron-ui] UltronConsole.init missing — transcript will stay empty');
    } else {
      var mounted = window.UltronConsole.init({
        // Voice-issued HUD commands (silent-on, silent-off, ...) arrive here.
        // Surfacing them keeps the transcript an honest record of everything
        // that happened, not just the lines that were spoken aloud.
        onCommand: function (cmd) {
          if (!cmd) return;
          var label = String(cmd).replace(/-/g, ' ');
          window.UltronConsole.say('[hud] ' + label);
        },
      });
      if (!mounted) {
        console.error('[ultron-ui] transcript failed to mount');
      } else {
        // A blank panel is ambiguous -- it looks identical whether nothing has
        // been said or the wiring is dead. One line on boot separates those.
        window.UltronConsole.say('transcript online — listening for conversation');
      }
    }

    if (window.UltronReader && window.UltronReader.init) window.UltronReader.init();

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && window.UltronReader && window.UltronReader.isOpen &&
          window.UltronReader.isOpen()) window.UltronReader.close();
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
