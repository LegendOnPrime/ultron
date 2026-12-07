/* ULTRON Claude Code panel -- sessions, activity, and the outstanding ask.
 *
 * Owns #coder only. It is a display: every string here came out of a language
 * model or off the filesystem, so nothing is ever set as HTML, and there is no
 * approve button. A permission is granted by voice (or by typing into the
 * companion console), never by a click in a panel that is also rendering the
 * agent's own words -- a page that can both show a request and grant it is one
 * injected line away from granting its own.
 */
(function () {
  'use strict';

  var MAX_ROWS = 30;
  var L = window.ultron;

  var el = {};
  var workTimer = null;

  function $(id) { return document.getElementById(id); }

  function row(kind, who, text) {
    var line = document.createElement('div');
    line.className = 'crow crow-' + kind;

    var tag = document.createElement('span');
    tag.className = 'crow-who';
    tag.textContent = who;

    var body = document.createElement('span');
    body.className = 'crow-text';
    body.textContent = text;              // never innerHTML: untrusted content

    line.appendChild(tag);
    line.appendChild(body);
    el.log.appendChild(line);

    while (el.log.childNodes.length > MAX_ROWS) el.log.removeChild(el.log.firstChild);
    el.log.scrollTop = el.log.scrollHeight;
  }

  /** Redraw the session chips. */
  function renderSessions(sessions) {
    el.sessions.textContent = '';
    (sessions || []).forEach(function (s) {
      var chip = document.createElement('span');
      chip.className = 'csession' + (s.focused ? ' focused' : '') + ' st-' + (s.status || 'idle');
      chip.title = s.cwd || '';

      var dot = document.createElement('span');
      dot.className = 'cdot';
      var name = document.createElement('span');
      name.textContent = s.name;

      chip.appendChild(dot);
      chip.appendChild(name);
      el.sessions.appendChild(chip);
    });
  }

  /** The pending permission. This is the one thing that must never be missed. */
  function renderAsk(pending) {
    if (!pending) {
      el.ask.hidden = true;
      el.root.classList.remove('asking');
      return;
    }
    el.askWhat.textContent = pending.session + ' wants to ' + pending.what;
    el.ask.hidden = false;
    el.root.classList.add('asking');
  }

  /** Count down the remaining work-mode window so it never looks open-ended. */
  function renderMode(workUntil, sessions) {
    if (workTimer) { clearInterval(workTimer); workTimer = null; }

    var busy = (sessions || []).some(function (s) { return s.status === 'working'; });

    function tick() {
      var left = Math.max(0, Math.round((workUntil - Date.now()) / 1000));
      if (workUntil && left > 0) {
        el.mode.textContent = 'working alone ' + Math.floor(left / 60) + ':' +
          String(left % 60).padStart(2, '0');
        el.mode.className = 'role-chip warn';
        return;
      }
      if (workTimer) { clearInterval(workTimer); workTimer = null; }
      el.mode.textContent = busy ? 'working' : 'idle';
      el.mode.className = 'role-chip' + (busy ? ' live' : '');
    }

    tick();
    if (workUntil && workUntil > Date.now()) workTimer = setInterval(tick, 1000);
  }

  var api = {
    init: function () {
      el.root = $('coder');
      el.head = $('coder-head');
      el.sessions = $('coder-sessions');
      el.log = $('coder-log');
      el.ask = $('coder-ask');
      el.askWhat = $('coder-ask-what');
      el.mode = $('coder-mode');
      if (!el.root || !el.log) return false;

      if (L && L.onCoder) {
        L.onCoder(function (state) {
          if (!state) return;
          var sessions = state.sessions || [];
          // The panel only exists once there is something to show.
          el.root.hidden = sessions.length === 0;
          renderSessions(sessions);
          renderAsk(state.pending);
          renderMode(state.workUntil, sessions);
        });
      }

      if (L && L.onCoderSay) {
        L.onCoderSay(function (msg) {
          if (!msg || !msg.text) return;
          el.root.hidden = false;
          row('say', msg.session || 'claude', msg.text);
        });
      }

      if (L && L.onCoderActivity) {
        L.onCoderActivity(function (msg) {
          if (!msg) return;
          // Auto-approved work still gets a line -- "hands free" must not mean
          // "invisible". This is the record of what happened while you weren't
          // being asked.
          row('auto', msg.session || 'claude', (msg.auto ? 'auto: ' : '') + msg.what);
        });
      }

      return true;
    },
  };

  window.UltronCoder = api;
})();
