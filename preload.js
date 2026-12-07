'use strict';

/**
 * ULTRON preload bridge.
 *
 * Exposes a fixed, whitelisted surface as `window.ultron`. The raw
 * ipcRenderer is never handed to the renderer -- only the channels below
 * are reachable, and each is pinned to a single direction (on / send /
 * invoke) so the renderer cannot widen its own access.
 */

const { contextBridge, ipcRenderer } = require('electron');

const CH = {
  GAME_MODE: 'game-mode',
  DIRECTIVES: 'ultron:directives',
  TELEMETRY: 'ultron:telemetry',
  SET_INTERACTIVE: 'ultron:set-interactive',
  LAUNCH_APP: 'ultron:launch-app',
  LOG_IMPROVEMENT: 'ultron:log-improvement',
  READ_VAULT: 'ultron:read-vault',
  WAKE: 'ultron:wake',
  GET_STATE: 'ultron:get-state',

  MOVE_WINDOW: 'ultron:move-window',
  WINDOW_CMD: 'ultron:window-cmd',
  WINDOW_STATE: 'ultron:window-state',
  SET_GHOST: 'ultron:set-ghost',

  // companion (v3): voice in, brain, speech out
  ASK: 'ultron:ask',
  GAMES: 'ultron:games',
  VOICE: 'ultron:voice',
  SPEECH: 'ultron:speech',
  THEME: 'ultron:theme',
  CONVERSATION: 'ultron:conversation',
  HUD_CMD: 'ultron:hud-cmd',

  // Claude Code lane: session roster, streamed replies, auto-approved activity
  CODER: 'ultron:coder',
  CODER_SAY: 'ultron:coder-say',
  CODER_ACTIVITY: 'ultron:coder-activity',

  // star map (v2)
  GRAPH: 'ultron:graph',
  GRAPH_UPDATED: 'ultron:graph-updated',
  NOTE: 'ultron:note',
  REVEAL_NOTE: 'ultron:reveal-note'
};

/** Note ids cross the bridge as strings only; main.js re-validates anyway. */
function asId(value) {
  return typeof value === 'string' ? value : String(value == null ? '' : value);
}

/**
 * Subscribe to a main->renderer channel. Returns an unsubscribe function;
 * the event object is deliberately not forwarded to the callback.
 */
function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};

  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch (err) {
      console.error(`[ultron] listener for ${channel} threw:`, err);
    }
  };

  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('ultron', {
  // main -> renderer
  onGameMode: (cb) => subscribe(CH.GAME_MODE, cb),
  onDirectives: (cb) => subscribe(CH.DIRECTIVES, cb),
  onTelemetry: (cb) => subscribe(CH.TELEMETRY, cb),

  // renderer -> main (fire and forget)
  setInteractive: (flag) => ipcRenderer.send(CH.SET_INTERACTIVE, !!flag),

  /* Manual window drag. -webkit-app-region:drag is handled by the compositor
     before JS runs and does not fire reliably while the window is click-through,
     so the renderer moves the window explicitly instead. */
  moveWindow: (dx, dy) => ipcRenderer.send(CH.MOVE_WINDOW, { dx: Number(dx) || 0, dy: Number(dy) || 0 }),

  // frameless window chrome: minimize | maximize | fullscreen | pin | close
  windowCmd: (cmd) => ipcRenderer.send(CH.WINDOW_CMD, String(cmd || '')),
  onWindowState: (cb) => subscribe(CH.WINDOW_STATE, cb),
  setGhost: (flag) => ipcRenderer.send(CH.SET_GHOST, !!flag),

  // renderer -> main (request / response)
  launchApp: (id) => ipcRenderer.invoke(CH.LAUNCH_APP, typeof id === 'string' ? id : String(id == null ? '' : id)),
  logImprovement: (entry) => ipcRenderer.invoke(CH.LOG_IMPROVEMENT, entry),
  readVault: (file) => ipcRenderer.invoke(CH.READ_VAULT, typeof file === 'string' ? file : String(file == null ? '' : file)),
  wake: (payload) => ipcRenderer.invoke(CH.WAKE, payload),
  getState: () => ipcRenderer.invoke(CH.GET_STATE),

  // companion -- ask() is the typed equivalent of speaking to it
  ask: (text) => ipcRenderer.invoke(CH.ASK, typeof text === 'string' ? text : String(text == null ? '' : text)),
  getGames: () => ipcRenderer.invoke(CH.GAMES),
  onVoice: (cb) => subscribe(CH.VOICE, cb),

  /* ULTRON's own output level. Fires once per utterance with the whole
     precomputed spectrum -- {id, frameMs, frames, startedAt, speaking} -- and
     again with speaking:false when it ends. Read-only: the renderer can watch
     the voice, never drive it. */
  onSpeech: (cb) => subscribe(CH.SPEECH, cb),
  onTheme: (cb) => subscribe(CH.THEME, cb),
  onConversation: (cb) => subscribe(CH.CONVERSATION, cb),
  onHudCmd: (cb) => subscribe(CH.HUD_CMD, cb),

  // Claude Code lane -- read-only: the panel renders, it never approves.
  // Permission answers travel by voice, or by typing into the console, so
  // there is no bridge method here that could grant one.
  onCoder: (cb) => subscribe(CH.CODER, cb),
  onCoderSay: (cb) => subscribe(CH.CODER_SAY, cb),
  onCoderActivity: (cb) => subscribe(CH.CODER_ACTIVITY, cb),

  // star map -- vault graph, note reader, hand-off to Obsidian
  getGraph: () => ipcRenderer.invoke(CH.GRAPH),
  getNote: (id) => ipcRenderer.invoke(CH.NOTE, asId(id)),
  revealNote: (id) => ipcRenderer.invoke(CH.REVEAL_NOTE, asId(id)),
  onGraphUpdated: (cb) => subscribe(CH.GRAPH_UPDATED, cb)
});
