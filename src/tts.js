'use strict';

/**
 * Local text-to-speech: Kokoro-82M through the Ultron voice chain.
 *
 * Replaces the Windows SAPI path. SAPI only ever exposed David, Zira and Mark
 * -- all 2013-era concatenative voices -- so no amount of rate tuning got near
 * the intended voice. Kokoro synthesises the base timbre (am_onyx + am_fenrir)
 * and ffmpeg supplies everything that reads as machine.
 *
 * The model is 311MB of ONNX and costs seconds to load, so it lives in a
 * resident sidecar rather than being paid for per utterance -- the same shape
 * as voice.js supervising the whisper sidecar.
 *
 * Runs on CPU by default, deliberately: whisper already owns the GPU, and
 * keeping the two lanes on separate hardware means neither can stall the other.
 *
 * The exported surface is unchanged from the SAPI version -- speak, cancel,
 * speaking, probe -- so companion.js needs no edit.
 */

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

const SIDECAR = path.join(__dirname, '..', 'scripts', 'voice', 'tts_sidecar.py');
const MODEL_DIR = path.join(__dirname, '..', 'scripts', 'voice', 'models');

const MAX_CHARS = 600;
const BOOT_TIMEOUT_MS = 90_000;   // first load pulls 311MB of graph off disk
const SPEAK_TIMEOUT_MS = 60_000;  // never let a wedged utterance linger
const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;

let child = null;
let ready = false;
let readyWaiters = [];
let pending = new Map();          // id -> { resolve, timer }
let nextId = 1;
let retries = 0;
let restartTimer = null;
let stopped = false;

function python() {
  return process.env.ULTRON_PYTHON || 'python';
}

/** Resolve everyone waiting on boot, once. */
function flushReady(ok, detail) {
  const waiters = readyWaiters;
  readyWaiters = [];
  waiters.forEach((fn) => fn(ok, detail));
}

/** Subscribers to the speech spectrum. */
let levelListeners = [];

/**
 * Subscribe to ULTRON's own output level. The callback receives
 * `{ id, frameMs, frames, startedAt, speaking }` when an utterance begins,
 * and `{ speaking: false }` when it ends. `frames[i]` is
 * `[level, band0..bandN]`, ints 0-99, one frame per `frameMs`.
 *
 * Replay is the consumer's job: at time t, frame index is
 * `(now - startedAt) / frameMs`. Deriving it from the clock rather than a
 * timer keeps the animation in step even if a render frame is dropped.
 */
function onLevel(cb) {
  if (typeof cb !== 'function') return () => {};
  levelListeners.push(cb);
  return () => { levelListeners = levelListeners.filter((fn) => fn !== cb); };
}

function emitLevel(payload) {
  levelListeners.forEach((fn) => {
    try {
      fn(payload);
    } catch (err) {
      console.error('[ultron-tts] level listener threw:', err.message);
    }
  });
}

/** Settle one in-flight utterance. */
function settle(id, result) {
  const entry = pending.get(id);
  if (!entry) return;
  pending.delete(id);
  clearTimeout(entry.timer);
  entry.resolve(result);
}

/** Settle every in-flight utterance -- used when the sidecar dies. */
function settleAll(result) {
  [...pending.keys()].forEach((id) => settle(id, result));
}

function onMessage(msg) {
  if (msg.event === 'ready') {
    ready = true;
    retries = 0;
    flushReady(true, msg);
    return;
  }
  if (msg.event === 'speak-start') {
    // The precomputed spectrum of what is about to be said. Handed out before
    // the first sample sounds, so the HUD core reacts to ULTRON's own voice
    // and not only to the microphone.
    emitLevel({
      id: msg.id,
      frameMs: msg.frameMs || 30,
      frames: Array.isArray(msg.frames) ? msg.frames : [],
      startedAt: Date.now(),
      speaking: true,
      cached: !!msg.cached,
      readyMs: typeof msg.readyMs === 'number' ? msg.readyMs : null,
    });
    return;
  }
  if (msg.event === 'warn') {
    // The sidecar rendered speech but could not analyse it. Speech still
    // happens; the orb just will not move for this line. Worth saying out
    // loud rather than dropping, because a silent orb looks like a bug.
    console.error('[ultron-tts]', String(msg.warn).slice(0, 200));
    return;
  }
  if (msg.event === 'done') {
    emitLevel({ id: msg.id, speaking: false, frames: [], frameMs: 30, startedAt: Date.now() });
    settle(msg.id, { ok: true, cancelled: !!msg.cancelled, skipped: !!msg.skipped,
      cached: !!msg.cached });
    return;
  }
  if (msg.event === 'error') {
    if (msg.id == null) {
      // Boot-time failure: report it rather than hanging every future speak().
      flushReady(false, msg);
      return;
    }
    settle(msg.id, { ok: false, error: msg.error });
  }
}

function start() {
  if (child || stopped) return;

  let proc;
  try {
    proc = spawn(python(), ['-u', SIDECAR], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (err) {
    scheduleRestart();
    flushReady(false, { error: err.message });
    return;
  }

  child = proc;
  ready = false;

  let buffer = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', (chunk) => {
    buffer += chunk;
    let cut;
    while ((cut = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, cut).trim();
      buffer = buffer.slice(cut + 1);
      if (!line) continue;
      try {
        onMessage(JSON.parse(line));
      } catch (err) { /* not our protocol; ignore */ }
    }
  });

  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error('[ultron-tts]', text.slice(0, 300));
  });

  proc.on('error', (err) => console.error('[ultron-tts] spawn:', err.message));

  proc.on('close', (code) => {
    if (child === proc) child = null;
    ready = false;
    settleAll({ ok: false, error: `tts sidecar exited (${code})` });
    flushReady(false, { error: `sidecar exited (${code})` });
    scheduleRestart();
  });
}

/** Exponential backoff, capped -- a missing python must not spin the CPU. */
function scheduleRestart() {
  if (stopped || restartTimer) return;
  const delay = Math.min(RESTART_BASE_MS * Math.pow(2, retries), RESTART_MAX_MS);
  retries += 1;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    start();
  }, delay);
}

function send(obj) {
  if (!child || !child.stdin.writable) return false;
  try {
    child.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  } catch (err) {
    return false;
  }
}

/** Resolve once the sidecar is up, or immediately if it already is. */
function whenReady(timeoutMs) {
  if (ready) return Promise.resolve({ ok: true });
  start();
  return new Promise((resolve) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      resolve({ ok: false, error: 'tts sidecar did not become ready' });
    }, timeoutMs);

    readyWaiters.push((ok, detail) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(ok ? { ok: true } : { ok: false, error: (detail && detail.error) || 'tts unavailable' });
    });
  });
}

function speaking() {
  return pending.size > 0;
}

/** Stop whatever is being said right now. Used by silent mode and barge-in. */
function cancel() {
  if (!child) return;
  send({ cmd: 'cancel' });
}

/**
 * Speak `text`. Resolves when speech finishes (or is cancelled); never rejects,
 * because a companion that crashes because it could not talk is worse than a
 * silent one.
 *
 * @param {string} text
 * @param {{ interrupt?: boolean }} [options]
 */
function speak(text, options) {
  const opts = options || {};
  const body = String(text == null ? '' : text).trim().slice(0, MAX_CHARS);
  if (!body) return Promise.resolve({ ok: true, skipped: true });

  return whenReady(BOOT_TIMEOUT_MS).then((up) => {
    if (!up.ok) return { ok: false, error: up.error };

    if (opts.interrupt !== false) cancel();

    const id = nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: 'tts timed out' });
      }, SPEAK_TIMEOUT_MS);

      pending.set(id, { resolve, timer });

      if (!send({ cmd: 'speak', id, text: body })) {
        settle(id, { ok: false, error: 'tts sidecar not writable' });
      }
    });
  });
}

/** True when the voice is usable at all. Checked once at boot so failures are loud. */
function probe() {
  const missing = ['kokoro-v1.0.onnx', 'voices-v1.0.bin']
    .filter((f) => !fs.existsSync(path.join(MODEL_DIR, f)));

  if (missing.length) {
    return Promise.resolve({ ok: false, voices: 0, engine: 'kokoro', error: `missing model: ${missing.join(', ')}` });
  }

  return whenReady(BOOT_TIMEOUT_MS).then((up) => (
    up.ok
      ? { ok: true, voices: 2, engine: 'kokoro' }
      : { ok: false, voices: 0, engine: 'kokoro', error: up.error }
  ));
}

/** Shut the sidecar down for good. Called on app quit. */
function shutdown() {
  stopped = true;
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
  cancel();
  if (child) { try { child.kill(); } catch (err) { /* already gone */ } }
  child = null;
  ready = false;
  settleAll({ ok: false, error: 'tts shut down' });
}

module.exports = { speak, cancel, speaking, probe, shutdown, onLevel };
