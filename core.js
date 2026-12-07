'use strict';

/**
 * ULTRON core -- the reactive orb.
 *
 * Two live sources, and it listens to both:
 *   ultron:voice   {rms, speech}  -- the microphone, i.e. the user
 *   ultron:speech  {frames, ...}  -- ULTRON's own output, precomputed
 *
 * The speech spectrum arrives whole, before the first sample sounds, so replay
 * is driven off the wall clock rather than a timer: at any moment the frame is
 * (now - startedAt) / frameMs. A dropped render frame therefore costs a frame
 * of animation, never drift -- which a setInterval walk would accumulate.
 */

(function () {
  var NS = 'http://www.w3.org/2000/svg';
  var BARS = 72;
  var R0 = 132;          // inner radius of the spectrum ring
  var CX = 220, CY = 220;

  var host = null, bars = [], orb = null, glow = null, wordmark = null;
  var raf = 0;

  // --- live state -----------------------------------------------------------
  var micRms = 0;              // smoothed microphone level, 0..1
  var speech = null;           // {frames, frameMs, startedAt} while speaking
  var mode = 'idle';           // idle | listening | thinking | speaking | silent

  var MODE_VAR = {
    idle: '--u-idle', listening: '--u-listen', thinking: '--u-think',
    speaking: '--u-speak', silent: '--u-alert'
  };

  function el(name, attrs) {
    var node = document.createElementNS(NS, name);
    for (var k in attrs) node.setAttribute(k, attrs[k]);
    return node;
  }

  function build() {
    host = document.getElementById('ucore');
    if (!host) return false;

    var svg = el('svg', { viewBox: '0 0 440 440', width: '440', height: '440' });

    var defs = el('defs');
    var g = el('radialGradient', { id: 'uGlow', cx: '50%', cy: '50%', r: '50%' });
    g.appendChild(el('stop', { offset: '0%', 'stop-color': '#FFFFFF', 'stop-opacity': '0.92' }));
    g.appendChild(el('stop', { offset: '40%', 'stop-color': '#E6F7FF', 'stop-opacity': '0.42' }));
    g.appendChild(el('stop', { offset: '100%', 'stop-color': '#45E0FF', 'stop-opacity': '0' }));
    var b = el('radialGradient', { id: 'uBody', cx: '38%', cy: '34%', r: '70%' });
    b.appendChild(el('stop', { offset: '0%', 'stop-color': '#FFFFFF', 'stop-opacity': '0.99' }));
    b.appendChild(el('stop', { offset: '46%', 'stop-color': '#D6EEFB', 'stop-opacity': '0.72' }));
    b.appendChild(el('stop', { offset: '100%', 'stop-color': '#4E7B92', 'stop-opacity': '0.26' }));
    defs.appendChild(g); defs.appendChild(b);
    svg.appendChild(defs);

    // bezel
    svg.appendChild(el('circle', { cx: CX, cy: CY, r: 196, fill: 'none',
      style: 'stroke: var(--u-neon); opacity: 0.18', 'stroke-width': '1' }));
    svg.appendChild(el('circle', { cx: CX, cy: CY, r: 180, fill: 'none',
      style: 'stroke: var(--u-neon); opacity: 0.55', 'stroke-width': '1.5' }));
    var dash = el('circle', { cx: CX, cy: CY, r: 168, fill: 'none', 'stroke-dasharray': '2 10',
      style: 'stroke: var(--u-neon); opacity: 0.26', 'stroke-width': '1' });
    dash.setAttribute('class', 'spin');
    svg.appendChild(dash);

    // index ticks, counter-rotating
    var ticks = el('g', { style: 'stroke: var(--u-neon)', 'stroke-width': '1' });
    ticks.setAttribute('class', 'spinr');
    for (var t = 0; t < 48; t++) {
      var ta = (t / 48) * Math.PI * 2, major = t % 4 === 0, rIn = major ? 186 : 190;
      ticks.appendChild(el('line', {
        x1: (CX + rIn * Math.cos(ta)).toFixed(1), y1: (CY + rIn * Math.sin(ta)).toFixed(1),
        x2: (CX + 196 * Math.cos(ta)).toFixed(1), y2: (CY + 196 * Math.sin(ta)).toFixed(1),
        opacity: major ? '0.5' : '0.2'
      }));
    }
    svg.appendChild(ticks);

    // spectrum: one rect per bin, rotated into place, scaled per frame
    for (var i = 0; i < BARS; i++) {
      var wrap = el('g', { transform: 'rotate(' + ((i / BARS) * 360).toFixed(2) + ' ' + CX + ' ' + CY + ')' });
      var rect = el('rect', { x: '218.8', y: (88 - 58).toFixed(1), width: '2.4', height: '58', rx: '1.2' });
      rect.setAttribute('class', 'bar');
      rect.style.fill = 'var(--u-listen)';
      rect.style.transform = 'scaleY(0.08)';
      wrap.appendChild(rect);
      svg.appendChild(wrap);
      bars.push(rect);
    }

    glow = el('circle', { cx: CX, cy: CY, r: '104', fill: 'url(#uGlow)' });
    orb = el('circle', { cx: CX, cy: CY, r: '62', fill: 'url(#uBody)' });
    svg.appendChild(glow);
    svg.appendChild(orb);
    svg.appendChild(el('circle', { cx: CX, cy: CY, r: '62', fill: 'none',
      stroke: '#FFFFFF', 'stroke-width': '0.8', opacity: '0.4' }));

    host.appendChild(svg);
    host.classList.add('ready');
    return true;
  }

  /** Deterministic spectrum shape when only a scalar level is available. */
  function syntheticBand(i, level) {
    var sym = Math.abs(((i * 2) % BARS) / BARS - 0.5) * 2;
    var base = Math.pow(1 - sym, 1.6);
    var wob = Math.sin(i * 2.399) * 0.42 + Math.sin(i * 0.917) * 0.3 + Math.sin(i * 5.13) * 0.18;
    return (base * 0.72 + 0.28) * (0.18 + 0.82 * level) * (1 + wob * 0.4);
  }

  function paint() {
    raf = requestAnimationFrame(paint);
    if (!bars.length) return;

    var level = 0;
    var frame = null;

    if (speech && speech.frames.length) {
      var idx = Math.floor((Date.now() - speech.startedAt) / speech.frameMs);
      if (idx >= 0 && idx < speech.frames.length) {
        frame = speech.frames[idx];
        level = frame[0] / 99;
      } else if (idx >= speech.frames.length) {
        speech = null;                       // ran past the end; fall back to mic
      }
    }
    if (!frame) level = micRms;

    var colorVar = MODE_VAR[mode] || '--u-listen';
    var hot = 'var(--u-hot)';
    var main = 'var(' + colorVar + ')';

    for (var i = 0; i < BARS; i++) {
      var h;
      if (frame) {
        // 24 real bands spread over 72 bars, mirrored so the ring is symmetric
        var half = i < BARS / 2 ? i : BARS - 1 - i;
        var band = 1 + Math.floor((half / (BARS / 2)) * (frame.length - 1));
        h = frame[band] / 99;
      } else {
        h = syntheticBand(i, level);
      }
      if (h < 0.04) h = 0.04;
      if (h > 1) h = 1;
      var bar = bars[i];
      bar.style.transform = 'scaleY(' + h.toFixed(3) + ')';
      bar.style.fill = h > 0.72 ? hot : main;
      bar.style.opacity = (0.34 + h * 0.62).toFixed(2);
    }

    orb.setAttribute('r', (62 + level * 26).toFixed(1));
    glow.setAttribute('r', (104 + level * 42).toFixed(1));
  }

  function setMode(next) {
    if (next === mode) return;
    mode = next;
    document.body.classList.toggle('silent', next === 'silent');
  }

  function setTheme(name) {
    var themes = ['t-blue', 't-white', 't-mix', 't-black'];
    if (themes.indexOf('t-' + name) < 0) return;
    themes.forEach(function (c) { document.body.classList.remove(c); });
    document.body.classList.add('t-' + name);
    try { localStorage.setItem('ultron.theme', name); } catch (e) { /* private mode */ }
  }

  function start() {
    if (!build()) return;

    var saved = 'black';
    try { saved = localStorage.getItem('ultron.theme') || 'black'; } catch (e) { /* ignore */ }
    setTheme(saved);

    var U = window.ultron;
    if (U && U.onVoice) {
      U.onVoice(function (v) {
        if (!v) return;
        // Same smoothing the sentinel meter uses, so the two never disagree.
        micRms = micRms * 0.7 + Math.min(1, (v.rms || 0) * 9) * 0.3;
        if (!speech) setMode(v.speech ? 'listening' : 'idle');
      });
    }
    if (U && U.onSpeech) {
      U.onSpeech(function (p) {
        if (!p) return;
        if (p.speaking && p.frames && p.frames.length) {
          speech = { frames: p.frames, frameMs: p.frameMs || 30, startedAt: p.startedAt || Date.now() };
          setMode('speaking');
        } else {
          speech = null;
          setMode('idle');
        }
      });
    }
    if (U && U.onGameMode) U.onGameMode(function (on) { setMode(on ? 'silent' : 'idle'); });
    if (U && U.onTheme) U.onTheme(function (t) { setTheme(String(t || '')); });

    raf = requestAnimationFrame(paint);
  }

  // Exposed so the console and voice lane can drive it without an IPC hop.
  window.UltronCore = { setTheme: setTheme, setMode: setMode };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();
