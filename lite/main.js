'use strict';

/**
 * Claude, hands-free.
 *
 *   mic -> whisper -> Claude (full toolset) -> Kokoro -> speaker
 *
 * No Electron, no HUD, no local model, no intent router. The three things that
 * actually serve the goal, wired together and nothing else.
 *
 * Run:  node lite/main.js          (from the ULTRON folder)
 * Stop: Ctrl+C
 *
 * Do not run this at the same time as `npm start` -- both open the microphone,
 * and two whisper sidecars fighting over one mic produces nonsense.
 */

const os = require('os');
const path = require('path');

/* Hooks the user has configured globally are inherited along with their skills
   and MCP servers (mind.js omits settingSources on purpose). Two of them are
   actively hostile to a voice loop and are turned off here rather than by
   giving up the whole environment:

     GateGuard  -- intercepts the first Bash call demanding a fact preamble,
                   which would swallow the first spoken command.
     Wiki Stop  -- fires after a turn telling Claude to go update an Obsidian
                   vault. src/coder.js records a live run where exactly this
                   cost an extra turn and an extra spoken permission request
                   during a smoke test.

   Set LITE_KEEP_HOOKS=1 to inherit them anyway. */
if (process.env.LITE_KEEP_HOOKS !== '1') {
  process.env.ECC_GATEGUARD = 'off';
  process.env.ECC_DISABLED_HOOKS = [process.env.ECC_DISABLED_HOOKS, 'pre:bash:gateguard-fact-force']
    .filter(Boolean).join(',');
  process.env.CLAUDE_CODE_DISABLE_STOP_HOOKS = '1';
}

const { createVoice } = require('../src/voice');
const tts = require('../src/tts');
const { createMind } = require('./mind');

/** Say the name to start; then keep talking for this long without repeating it. */
const OPEN_MS = 40_000;
const WAKE_RE = /^\s*(?:hey\s+|ok\s+|okay\s+)?ultrons?\b[\s,.:;!?-]*/i;

const WORKSPACE = process.env.LITE_CWD || os.homedir();

let openUntil = 0;
let mind = null;
let voice = null;
let stopping = false;

const stamp = () => new Date().toLocaleTimeString('en-GB');
const log = (line) => console.log(`${stamp()}  ${line}`);
const heard = (line) => console.log(`${stamp()}  \x1b[36mYOU\x1b[0m  ${line}`);
const spoke = (line) => console.log(`${stamp()}  \x1b[97mULT\x1b[0m  ${line}`);

function say(text) {
  const line = String(text || '').trim();
  if (!line) return;
  tts.speak(line).then((out) => {
    if (out && !out.ok && !out.skipped) log(`tts failed: ${out.error}`);
  }).catch((err) => log(`tts threw: ${err.message}`));
}

/**
 * Decide whether an utterance is for us.
 *
 * A pending confirmation bypasses the wake word entirely. This is the bug that
 * broke voice approval in the full app: "yes" is three characters with no wake
 * word, so the wake guard and a six-character noise floor both dropped it
 * BEFORE it reached the permission gate -- the tool call then sat until it
 * timed out into a denial, and nothing anywhere explained why.
 */
function route(text) {
  const raw = String(text || '').trim();
  if (!raw) return;

  if (mind.hasPending()) {
    heard(raw);
    mind.ask(raw);
    return;
  }

  const addressed = WAKE_RE.test(raw);
  const open = Date.now() < openUntil;
  if (!addressed && !open) {
    console.log(`${stamp()}  \x1b[90m---  ${raw}\x1b[0m`);   // heard, not for us
    return;
  }

  const line = addressed ? raw.replace(WAKE_RE, '').trim() : raw;
  openUntil = Date.now() + OPEN_MS;

  // "Ultron" alone means "I'm about to say something" -- open the window and
  // stay quiet rather than talking over the sentence that is coming.
  if (!line) {
    heard(raw);
    return;
  }

  heard(line);
  mind.ask(line);
}

async function main() {
  console.log('');
  console.log('  ULTRON lite — Claude, hands-free');
  console.log(`  workspace: ${WORKSPACE}`);
  console.log(`  say "Ultron ..." to start; ${OPEN_MS / 1000}s open window after each exchange`);
  console.log('  free rein, except destructive actions — those ask first');
  console.log('  Ctrl+C to stop');
  console.log('');

  mind = createMind({
    say,
    log,
    onReply: (text) => spoke(text.replace(/\s*\n\s*/g, ' ').slice(0, 400)),
    cwd: WORKSPACE,
  });

  log('starting Claude…');
  await mind.start();
  log('brain ready');

  const probe = await tts.probe().catch(() => ({ ok: false }));
  log(probe && probe.ok ? 'voice ready (kokoro)' : 'voice unavailable — text only');

  voice = createVoice({
    log,
    onEvent: (event) => {
      if (event.type === 'ready') {
        log(`ears ready: ${event.model} on ${event.device}`);
        say('Online.');
        return;
      }
      if (event.type === 'error') {
        log(`ears error: ${event.message}`);
        return;
      }
      if (event.type === 'utterance') route(event.text);
    },
  });

  voice.start();
}

function shutdown() {
  if (stopping) return;
  stopping = true;
  console.log('');
  log('stopping…');
  try { if (voice) voice.stop(); } catch (err) { /* gone */ }
  try { if (mind) mind.stop(); } catch (err) { /* gone */ }
  try { tts.shutdown(); } catch (err) { /* gone */ }
  setTimeout(() => process.exit(0), 600);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

main().catch((err) => {
  console.error(`failed to start: ${err.message}`);
  process.exit(1);
});
