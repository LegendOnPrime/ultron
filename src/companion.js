'use strict';

/**
 * The companion loop: microphone -> transcript -> brain -> voice + HUD.
 *
 * This is the only place the three subsystems know about each other. main.js
 * owns windows, the vault and the tray; it calls start()/stop()/ask() and is
 * otherwise unaware that any of this exists.
 */

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { shell } = require('electron');

const { createBrain } = require('./brain');
const { createCoder } = require('./coder');
const { createVoice } = require('./voice');
const { scanGames } = require('./games');
const system = require('./system');
const tts = require('./tts');
const { withPlacement } = require('./window');

/** Launcher scripts in /apps, minus the extension. */
function listApps(appsDir) {
  try {
    return fs.readdirSync(appsDir)
      .filter((file) => /\.(?:bat|cmd|ps1)$/i.test(file))
      .map((file) => path.basename(file, path.extname(file)));
  } catch (err) {
    return [];
  }
}

/**
 * Hand a game to its platform's URI handler. openExternal never goes through a
 * shell, so the URI cannot be reinterpreted as a command no matter what the
 * catalog contains.
 */
async function launchGame(game) {
  if (!game || typeof game.uri !== 'string') return { ok: false, error: 'no launch uri' };
  if (!/^(?:steam|com\.epicgames\.launcher):/i.test(game.uri)) {
    return { ok: false, error: `refused unexpected scheme in ${game.uri.slice(0, 40)}` };
  }
  try {
    await shell.openExternal(game.uri);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

/**
 * Show the user a file or folder, exactly as double-clicking it would.
 *
 * The brain has already refused anything with an executable extension, and
 * this re-checks rather than trusting it: openPath on a .bat is a shell, and
 * the input path started life as a sentence spoken into a room.
 */
async function openTarget(target) {
  if (!target || typeof target.path !== 'string') return { ok: false, error: 'nothing to open' };
  if (system.isExecutable(target.path)) {
    return { ok: false, error: 'that one runs code, so I left it alone' };
  }
  const failure = await shell.openPath(target.path);   // '' when it worked
  return failure ? { ok: false, error: failure } : { ok: true };
}

/**
 * Start one of Windows' own applications. `app` can only have come from the
 * fixed allowlist in system.js, and it is executed directly -- no shell, no
 * arguments, so there is nothing for a transcript to inject into.
 */
function runBuiltin(app) {
  return new Promise((resolve) => {
    if (!app || typeof app.exec !== 'string') return resolve({ ok: false, error: 'unknown app' });
    try {
      const child = execFile(app.exec, [], { windowsHide: false, detached: true });
      child.on('error', (err) => resolve({ ok: false, error: err.message }));
      child.unref();
      // No exit code to wait for: it is a window the user wants to see, and it
      // outlives us on purpose.
      setTimeout(() => resolve({ ok: true }), 150);
    } catch (err) {
      resolve({ ok: false, error: err.message });
    }
  });
}

/**
 * Open a website in the default browser.
 *
 * The URL can only have come from the fixed map in system.js or from a bare
 * domain the user actually spoke, and this re-checks the scheme anyway:
 * openExternal will happily hand a `file:` or custom-scheme URL to whatever
 * claims it, and the input started life as a sentence in a room.
 */
async function openSite(site) {
  if (!site || typeof site.url !== 'string') return { ok: false, error: 'no address' };
  if (!/^https:\/\/[a-z0-9.-]+/i.test(site.url)) {
    return { ok: false, error: `refused a non-https address: ${site.url.slice(0, 40)}` };
  }

  const open = async () => {
    await shell.openExternal(site.url);
    return { ok: true };
  };

  // No monitor asked for: the old path exactly, with nothing new in the way.
  if (!site.monitor) {
    try {
      return await open();
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  // Placement is best-effort and must never cost the user the page itself.
  try {
    const res = await withPlacement(
      { monitor: site.monitor, fullscreen: !!site.fullscreen }, open);
    if (!res.opened) return { ok: false, error: 'could not open the browser' };
    return res.placed
      ? { ok: true, monitor: res.monitor }
      : { ok: true, placed: false, note: res.reason };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function createCompanion(deps) {
  const send = deps.send || (() => {});
  const log = deps.log || (() => {});
  const appsDir = deps.appsDir;

  let silent = false;      // user asked for quiet
  let gameMode = false;    // Apex is running: never speak, never listen
  let busy = false;        // one utterance in flight at a time

  // Claude Code sessions. Created before the brain so it can be handed in.
  const coder = createCoder({
    say: (text) => say(text),
    send,
    log,
    projectsDir: deps.projectsDir,
  });

  const brain = createBrain({
    coder,
    launchApp: deps.launchApp,
    launchGame,
    listApps: () => listApps(appsDir),
    listGames: () => scanGames(),
    openTarget,
    runBuiltin,
    openSite,
    // Where "open <something>" looks first, before the usual user folders.
    searchRoots: [deps.cwd, deps.vaultDir].filter(Boolean),
    hudCommand: (cmd) => {
      if (cmd === 'silent-on') setSilent(true);
      else if (cmd === 'silent-off') setSilent(false);
      send('ultron:hud-cmd', cmd);
    },
    cwd: deps.cwd || process.cwd(),
    onMode: (mode) => send('ultron:voice', { mode }),

    // Read live, never cached: the model is grounded in what is true right
    // now, not in what was true when the process started.
    facts: () => {
      const extra = (typeof deps.facts === 'function' ? deps.facts() : null) || {};
      return {
        autostart: extra.autostart,
        notes: extra.notes,
        gameMode,
        games: scanGames().map((game) => game.name),
      };
    },
  });

  const voice = createVoice({
    log,
    onEvent: (event) => {
      if (event.type === 'level') {
        send('ultron:voice', { rms: event.rms, speech: event.speech });
        return;
      }
      if (event.type === 'ready') {
        send('ultron:voice', { state: 'ready', model: event.model, device: event.device });
        return;
      }
      if (event.type === 'error') {
        send('ultron:voice', { state: 'error', message: event.message, fatal: event.fatal });
        return;
      }
      if (event.type === 'closed') {
        send('ultron:voice', { state: 'offline' });
        return;
      }
      if (event.type === 'utterance') {
        // Log every raw transcript BEFORE routing. Without this an utterance
        // that whisper heard but the wake word rejected is indistinguishable
        // from the microphone hearing nothing at all -- and those two have
        // completely different fixes.
        log(`heard: ${JSON.stringify(String(event.text || '').slice(0, 120))}`
          + (event.conf != null ? ` (conf ${event.conf})` : ''));
        handleUtterance(event.text, 'voice');
      }
    },
  });

  function setSilent(on) {
    silent = Boolean(on);
    if (silent) tts.cancel();
    send('ultron:voice', { state: silent ? 'silent' : 'ready' });
  }

  function say(text) {
    if (!text || silent || gameMode) return;
    tts.speak(text).then((out) => {
      if (!out.ok && !out.skipped) log(`tts failed: ${out.error}`);
    });
  }

  /**
   * @param {string} text  raw transcript, wake word included
   * @param {'voice'|'text'} source
   */
  async function handleUtterance(text, source) {

    // Drop overlapping speech rather than queueing it -- a backlog of stale
    // commands firing one after another is worse than missing one.
    if (busy) {
      log(`dropped overlapping utterance: ${String(text).slice(0, 60)}`);
      return { ignored: true, reason: 'busy' };
    }
    busy = true;

    try {
      const result = await brain.handle(text);

      if (result.ignored) {
        // The single most common "nothing works" case: ULTRON heard you fine
        // and decided you were not talking to it. Say so, loudly.
        log(`ignored (${result.reason || 'no reason given'}): ${String(text).slice(0, 80)}`);

        /* Still show it in the transcript. An unaddressed line and a dead
           microphone look identical when neither appears on screen, and they
           need opposite fixes -- one is "say Ultron first", the other is a
           broken mic. `noise` is excluded because that is junk by definition,
           not something the user said. */
        if (result.reason !== 'noise') {
          send('ultron:conversation', {
            heard: String(text).trim(),
            reply: '',
            lane: 'ignored',
            ignored: true,
            reason: result.reason || '',
            ok: true,
            at: Date.now(),
          });
        }
        return result;
      }
      log(`routed to ${result.lane || '?'}${result.say ? ` -> "${String(result.say).slice(0, 60)}"` : ''}`);

      send('ultron:conversation', {
        heard: String(text).trim(),
        reply: result.say || '',
        lane: result.lane,
        needsConfirm: Boolean(result.needsConfirm),
        ok: result.ok !== false,
        at: Date.now(),
      });

      say(result.say);
      return result;
    } catch (err) {
      log(`brain threw: ${err.message}`);
      return { ok: false, say: '', error: err.message };
    } finally {
      busy = false;
    }
  }

  return {
    start() {
      tts.probe().then((out) => {
        log(out.ok ? `tts ready (${out.voices} voices)` : `tts unavailable: ${out.error || 'no voices'}`);
      });
      voice.start();
    },

    stop() {
      coder.stopAll();
      voice.stop();
      tts.cancel();
    },

    /** Text input from the HUD. Same routing, no microphone involved. */
    ask(text) {
      return handleUtterance(text, 'text');
    },

    /**
     * A running game means the microphone belongs to the game -- team callouts
     * must not be overheard as commands. So the mic stays live but the wake
     * word becomes mandatory, rather than muting the companion outright.
     */
    setGameMode(on) {
      gameMode = Boolean(on);
      if (gameMode) {
        tts.cancel();
        brain.cancelPending();
        brain.setMode('wake');
        // Wake mode alone leaked: every routed command re-opened a 40s
        // follow-up window, and 40s of unaddressed speech mid-match is team
        // callouts. Strict suspends that window, so every single command
        // needs "Ultron" for as long as the game is running.
        brain.setStrict(true);
      } else {
        brain.setStrict(false);
        brain.setMode('open');
      }
      voice.unmute();
    },

    setMode: (mode) => brain.setMode(mode),
    getMode: () => brain.getMode(),

    setSilent,
    games: () => scanGames(),
    isListening: () => voice.isReady() && !gameMode,
  };
}

module.exports = { createCompanion, listApps, launchGame, openTarget, runBuiltin, openSite };




