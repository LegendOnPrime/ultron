/* ULTRON companion console -- transcript, replies, and typed input.
 *
 * Owns #console only. ui.js owns the canvas and the window chrome; the two
 * touch through window.UltronConsole and nothing else.
 *
 * Everything rendered here is untrusted: a transcript is whatever whisper
 * heard, and a reply is whatever a model generated. Both go in as textContent,
 * never as HTML.
 */
(function () {
  'use strict';

  var MAX_ROWS = 40;
  var L = window.ultron;

  var el = {};
  var onCommand = null;      // ui.js supplies the hud-cmd handler
  var pendingConfirm = false;
  var mode = 'open';         // 'open' = no wake word; 'wake' = say "Ultron" first

  function $(id) { return document.getElementById(id); }

  function row(kind, text) {
    var line = document.createElement('div');
    line.className = 'clog-row clog-' + kind;

    var tag = document.createElement('span');
    tag.className = 'clog-tag';
    // 'LGD' was a LEGEND leftover the rename missed.
    tag.textContent = kind === 'heard' ? 'YOU'
      : kind === 'ignored' ? 'YOU'
        : kind === 'error' ? '!!' : 'ULT';

    var body = document.createElement('span');
    body.className = 'clog-text';
    body.textContent = text;                 // never innerHTML: untrusted content

    line.appendChild(tag);
    line.appendChild(body);
    el.log.appendChild(line);

    while (el.log.childNodes.length > MAX_ROWS) el.log.removeChild(el.log.firstChild);
    el.log.scrollTop = el.log.scrollHeight;
    return line;
  }

  function setState(text, cls) {
    if (!el.state) return;
    el.state.textContent = text;
    el.state.className = 'role-chip' + (cls ? ' ' + cls : '');
  }

  function submit() {
    var text = el.input.value.trim();
    if (!text) return;
    el.input.value = '';

    // Typed input skips the microphone but not the wake word, so the routing
    // rules are identical either way. Add it when the user did not.
    var addressed = /^\s*(?:hey\s+|ok\s+|okay\s+)?ultrons?\b/i.test(text);
    row('heard', text);

    if (!L || typeof L.ask !== 'function') {
      row('error', 'bridge unavailable');
      return;
    }

    setState('thinking', 'busy');
    L.ask(addressed ? text : 'Ultron ' + text).then(function (result) {
      setState(pendingConfirm ? 'awaiting yes/no' : 'ready', pendingConfirm ? 'warn' : '');
      if (!result) return;
      if (result.ignored) { row('reply', '(not addressed to me)'); return; }
      if (result.say) row(result.ok === false ? 'error' : 'reply', result.say);
    }).catch(function (err) {
      setState('error', 'warn');
      row('error', String(err && err.message ? err.message : err));
    });
  }

  var api = {
    init: function (handlers) {
      el.root = $('console');
      el.log = $('console-log');
      el.input = $('console-input');
      el.state = $('console-state');
      if (!el.root || !el.log || !el.input) return false;

      onCommand = handlers && handlers.onCommand;

      el.input.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') { e.preventDefault(); submit(); }
        if (e.key === 'Escape') { e.preventDefault(); el.input.blur(); }
        e.stopPropagation();               // do not let F11 etc. leak to the canvas
      });

      if (L && L.onConversation) {
        L.onConversation(function (msg) {
          if (!msg) return;
          pendingConfirm = Boolean(msg.needsConfirm);
          // Spoken utterances arrive here too; typed ones already echoed.
          if (msg.heard && msg.lane !== 'typed') {
            // Heard but not addressed to ULTRON: shown, and shown as such.
            // Silence here is indistinguishable from a dead microphone.
            var line = row(msg.ignored ? 'ignored' : 'heard', msg.heard);
            if (msg.ignored && line) {
              line.title = msg.reason === 'no wake word'
                ? 'heard, but not addressed to ULTRON — say "Ultron" first'
                : String(msg.reason || 'ignored');
            }
          }
          if (msg.reply) row(msg.ok === false ? 'error' : 'reply', msg.reply);
          if (pendingConfirm) setState('awaiting yes/no', 'warn');
        });
      }

      if (L && L.onVoice) {
        L.onVoice(function (v) {
          if (!v) return;
          if (typeof v.rms === 'number') api.level(v.rms, v.speech);
          if (v.mode) {
            mode = v.mode;
            setState(mode === 'wake' ? 'say "Ultron" first' : 'listening', mode === 'wake' ? 'warn' : 'live');
            row('reply', mode === 'wake'
              ? 'Wake word required — a game has the mic.'
              : 'Conversation mode — just talk.');
          }
          if (!v.state) return;
          if (v.state === 'ready') setState(mode === 'wake' ? 'say "Ultron" first' : 'listening', mode === 'wake' ? 'warn' : 'live');
          else if (v.state === 'silent') setState('silent', 'warn');
          else if (v.state === 'offline') setState('voice offline', 'warn');
          else if (v.state === 'error') {
            setState('voice error', 'warn');
            if (v.fatal) row('error', v.message || 'voice sidecar failed');
          }
        });
      }

      if (L && L.onHudCmd) {
        L.onHudCmd(function (cmd) { if (onCommand) onCommand(cmd); });
      }

      return true;
    },

    /** Mic level, forwarded to the existing sentinel meter in ui.js. */
    level: function (rms, speech) {
      var fill = $('rms-fill');
      if (!fill) return;
      var pct = Math.max(0, Math.min(100, Math.round(rms * 900)));
      fill.style.width = pct + '%';
      fill.classList.toggle('hot', Boolean(speech));
    },

    focus: function () { if (el.input) el.input.focus(); },
    isFocused: function () { return document.activeElement === el.input; },
    say: function (text) { row('reply', text); },
  };

  window.UltronConsole = api;
})();
