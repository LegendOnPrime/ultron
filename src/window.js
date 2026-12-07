'use strict';

/**
 * Put a window ULTRON is about to open onto a chosen monitor.
 *
 * Electron can place its OWN windows -- `screen` plus `setBounds` -- but it has
 * no handle on a window some other program creates. Asking Windows to open a
 * URL starts a browser that reuses one process for every window, so there is no
 * new PID to follow and nothing to attach to afterwards.
 *
 * `scripts/win/place_window.py` finds it by difference instead: snapshot every
 * top-level browser window, let the URL open, then take the one that was not
 * there before. That only works if the snapshot happens FIRST, which is what
 * this module exists to guarantee -- it holds the caller's `open` function and
 * does not run it until the sidecar reports `armed`.
 *
 * Placement is best-effort by construction. Every failure here -- no python, a
 * timeout, a monitor that does not exist -- must still leave the page open,
 * because "opened on the wrong screen" is a far better outcome than
 * "refused to open".
 */

const { spawn } = require('child_process');
const path = require('path');

const SCRIPT = path.join(__dirname, '..', 'scripts', 'win', 'place_window.py');
const ARM_TIMEOUT_MS = 4000;      // just an EnumWindows pass; generous already
const DEFAULT_TIMEOUT_MS = 15000;

function python() {
  return process.env.ULTRON_PYTHON || 'python';
}

/**
 * Run `open()` with a window-placer armed and waiting.
 *
 * @param {object} opts
 * @param {number} opts.monitor      1-based, sorted left-to-right
 * @param {boolean} [opts.fullscreen]
 * @param {number} [opts.timeoutMs]
 * @param {function(): Promise} open the thing that actually opens the window
 * @returns {Promise<{placed: boolean, monitor?: number, exe?: string,
 *                    waitedMs?: number, reason?: string, opened: boolean}>}
 */
async function withPlacement(opts, open) {
  const monitor = Number(opts && opts.monitor);
  if (!Number.isInteger(monitor) || monitor < 1) {
    return { placed: false, reason: 'no monitor requested', opened: await run(open) };
  }
  if (process.platform !== 'win32') {
    return { placed: false, reason: 'windows only', opened: await run(open) };
  }

  const args = ['-u', SCRIPT, '--monitor', String(monitor),
    '--timeout-ms', String(opts.timeoutMs || DEFAULT_TIMEOUT_MS)];
  if (opts.fullscreen) args.push('--fullscreen');

  let child;
  try {
    child = spawn(python(), args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      windowsHide: true,
    });
  } catch (err) {
    // No python is a normal state on a fresh machine, not an error worth
    // failing the user's actual request over.
    return { placed: false, reason: `spawn: ${err.message}`, opened: await run(open) };
  }

  const events = readEvents(child);
  const armed = await events.next(ARM_TIMEOUT_MS);

  if (!armed || armed.event !== 'armed') {
    // Never leave a stray poller behind holding a baseline it will never use.
    kill(child);
    const reason = armed && armed.error ? armed.error : 'placer did not arm';
    return { placed: false, reason, opened: await run(open) };
  }

  const opened = await run(open);
  if (!opened) {
    kill(child);
    return { placed: false, reason: 'open failed', opened: false };
  }

  const result = await events.next((opts.timeoutMs || DEFAULT_TIMEOUT_MS) + 2000);
  kill(child);

  if (result && result.event === 'placed') {
    return {
      placed: true,
      monitor: result.monitor,
      exe: result.exe,
      waitedMs: result.waitedMs,
      opened: true,
    };
  }
  return {
    placed: false,
    reason: result && result.event === 'timeout' ? 'no new window appeared'
      : (result && result.error) || 'placer ended without a result',
    opened: true,
  };
}

async function run(open) {
  if (typeof open !== 'function') return false;
  try {
    const r = await open();
    // openSite-style results report their own success; a bare resolve is a yes.
    if (r && typeof r === 'object' && 'ok' in r) return !!r.ok;
    return true;
  } catch (err) {
    return false;
  }
}

function kill(child) {
  try { child.kill(); } catch (err) { /* already gone */ }
}

/**
 * JSON-Lines reader with a per-read timeout.
 *
 * Buffers whole lines, because a JSON object can be split across two stdout
 * chunks and half an object parses as nothing.
 */
function readEvents(child) {
  const queue = [];
  let waiter = null;
  let buffer = '';
  let ended = false;

  function push(obj) {
    if (waiter) {
      const w = waiter;
      waiter = null;
      clearTimeout(w.timer);
      w.resolve(obj);
    } else {
      queue.push(obj);
    }
  }

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let nl = buffer.indexOf('\n');
    while (nl !== -1) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (line) {
        try { push(JSON.parse(line)); } catch (err) { /* not our line */ }
      }
      nl = buffer.indexOf('\n');
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const text = String(chunk).trim();
    if (text) console.error('[ultron-place]', text.slice(0, 200));
  });
  child.on('close', () => { ended = true; push(null); });
  child.on('error', (err) => {
    ended = true;
    push({ event: 'error', error: err.message });
  });

  return {
    next(timeoutMs) {
      if (queue.length) return Promise.resolve(queue.shift());
      if (ended) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          if (waiter) { waiter = null; resolve(null); }
        }, timeoutMs);
        waiter = { resolve, timer };
      });
    },
  };
}

module.exports = { withPlacement };
