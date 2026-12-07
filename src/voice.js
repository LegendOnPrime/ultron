'use strict';

/**
 * Supervisor for the local speech sidecar (scripts/voice/sidecar.py).
 *
 * The sidecar owns the microphone and the whisper model; this module owns its
 * lifetime. It speaks JSON Lines on stdout, so the only real work here is
 * framing partial reads into whole lines and restarting the process when it
 * dies without turning that into a spin loop.
 */

const { spawn } = require('child_process');
const path = require('path');

const SIDECAR = path.join(__dirname, '..', 'scripts', 'voice', 'sidecar.py');
const RESTART_BASE_MS = 1500;
const RESTART_MAX_MS = 60_000;
const MAX_LINE_BYTES = 64 * 1024;   // a transcript line is never this long

function createVoice(options) {
  const opts = options || {};
  const python = opts.python || process.env.ULTRON_PYTHON || 'python';
  const onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
  const log = typeof opts.log === 'function' ? opts.log : () => {};

  let child = null;
  let buffer = '';
  let restarts = 0;
  let restartTimer = null;
  let stopped = false;
  let ready = false;

  function emit(event) {
    try {
      onEvent(event);
    } catch (err) {
      log(`voice listener threw: ${err.message}`);
    }
  }

  function handleLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch (err) {
      // Whisper's own libraries write progress noise to stdout occasionally;
      // a line that is not JSON is not an error, it is not ours.
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'ready') {
      ready = true;
      restarts = 0;              // a process that reached ready was not a crash loop
      log(`voice ready: ${msg.model} on ${msg.device}`);
    }
    if (msg.type === 'error' && msg.fatal) log(`voice fatal: ${msg.message}`);

    emit(msg);
  }

  function onStdout(chunk) {
    buffer += chunk;
    if (buffer.length > MAX_LINE_BYTES) {
      // Runaway line with no newline: drop it rather than grow without bound.
      buffer = '';
      log('voice: oversized line discarded');
      return;
    }
    let index = buffer.indexOf('\n');
    while (index !== -1) {
      handleLine(buffer.slice(0, index));
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf('\n');
    }
  }

  function scheduleRestart() {
    if (stopped || restartTimer) return;
    // Exponential backoff: a missing microphone or a missing dependency fails
    // instantly and forever, and retrying it every second helps nobody.
    const delay = Math.min(RESTART_BASE_MS * 2 ** restarts, RESTART_MAX_MS);
    restarts += 1;
    log(`voice restarting in ${Math.round(delay / 1000)}s (attempt ${restarts})`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      start();
    }, delay);
  }

  function start() {
    if (stopped || child) return;
    ready = false;
    buffer = '';

    try {
      child = spawn(python, ['-u', SIDECAR], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });
    } catch (err) {
      log(`voice failed to spawn: ${err.message}`);
      child = null;
      emit({ type: 'error', fatal: true, message: err.message });
      return scheduleRestart();
    }

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', onStdout);

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      const text = String(chunk).trim();
      // huggingface and ctranslate2 warn liberally on stderr; only surface
      // lines that look like a real failure.
      if (/error|traceback|not found|failed/i.test(text)) log(`voice stderr: ${text.slice(0, 300)}`);
    });

    child.on('error', (err) => {
      log(`voice process error: ${err.message}`);
      emit({ type: 'error', fatal: true, message: err.message });
    });

    child.on('close', (code) => {
      child = null;
      ready = false;
      emit({ type: 'closed', code });
      if (!stopped) {
        log(`voice exited (${code})`);
        scheduleRestart();
      }
    });
  }

  function send(cmd) {
    if (!child || !child.stdin.writable) return false;
    try {
      child.stdin.write(`${JSON.stringify({ cmd })}\n`);
      return true;
    } catch (err) {
      return false;
    }
  }

  function stop() {
    stopped = true;
    if (restartTimer) { clearTimeout(restartTimer); restartTimer = null; }
    if (!child) return;
    send('quit');
    const doomed = child;
    setTimeout(() => { try { doomed.kill(); } catch (err) { /* gone */ } }, 800);
    child = null;
  }

  return {
    start,
    stop,
    mute: () => send('mute'),
    unmute: () => send('unmute'),
    isReady: () => ready,
    isRunning: () => Boolean(child),
  };
}

module.exports = { createVoice, SIDECAR };
