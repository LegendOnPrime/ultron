'use strict';

/**
 * ULTRON -- always-on transparent desktop overlay (Electron main process).
 *
 * Responsibilities: frameless click-through window parked on the secondary
 * monitor, Apex Legends process watcher (silent mode), memory-vault I/O,
 * tray + global shortcuts, and the frozen `ultron:*` IPC surface consumed by
 * preload.js.
 */

const { app, BrowserWindow, Menu, Tray, globalShortcut, ipcMain, screen, shell } = require('electron');
const { exec } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { ensureVault, VAULT_FILE_NAMES } = require('./scripts/bootstrap-vault');
const { scanVault } = require('./scripts/vault-graph');
const { createCompanion } = require('./src/companion');

/* --------------------------------------------------------------- config -- */

const WIN_W = 500;
const WIN_H = 750;
const EDGE_MARGIN = 24;

const VAULT_PATH = path.join(os.homedir(), 'Documents', 'ObsidianVault', 'UltronMemory');
const DIRECTIVES_FILE = 'System_Directives.md';
const LOG_FILE = 'Self_Improvement_Log.md';

const ICON_PATH = path.join(__dirname, 'assets', 'ultron.png');
const APPS_DIR = path.join(__dirname, 'apps');
const APP_ID_RE = /^[a-z0-9_-]+$/i;

/* Star-map source: the operator's real Obsidian vault. Read-only, always. */
const GRAPH_VAULT = readGraphVaultPath();
const GRAPH_TTL_MS = 30_000;
const GRAPH_WATCH_DEBOUNCE_MS = 1500;
const MAX_NOTE_BYTES = 256 * 1024;   // log.md is 310 KB; never ship it whole

const APEX_PROCESSES = ['r5apex.exe', 'r5apex_dx12.exe'];
const APEX_POLL_MS = 5000;
const TELEMETRY_MS = 1000;
const DIRECTIVE_WATCH_MS = 1500;
const GAME_MODE_OPACITY = 0.30;

// Opt-in: launching at login is off unless started with --autostart.
const AUTOSTART = process.argv.includes('--autostart');
/* placeWindow() has read this since the fullscreen HUD landed, but nothing ever
   declared it -- so every boot threw ReferenceError before the window appeared. */
const windowed = process.argv.includes('--windowed');

/* ---------------------------------------------------------------- state -- */

let win = null;
let tray = null;
let companion = null;      // voice + brain + speech, see src/companion.js
let gameMode = false;
let interactive = true;    // last state the renderer asked for
let ghost = false;         // ghost mode = click-through overlay (opt-in)
let quitting = false;
let apexBusy = false;
let apexTimer = null;
let telemetryTimer = null;
let lastCpuSample = sampleCpu();

let graphCache = null;         // last scanVault() result
let graphCacheAt = 0;          // epoch ms of that scan
let graphWatcher = null;
let graphWatchTimer = null;

function log(...args) { console.log('[ultron]', ...args); }
function warn(...args) { console.warn('[ultron]', ...args); }

/* ---------------------------------------------------------------- vault -- */

function vaultFile(name) { return path.join(VAULT_PATH, name); }

function readVaultFile(name) {
  try {
    return fs.readFileSync(vaultFile(name), 'utf8');
  } catch (err) {
    warn(`could not read ${name}: ${err.message}`);
    return '';
  }
}

function sampleCpu() {
  let idle = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    for (const value of Object.values(cpu.times)) total += value;
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/** Collapse any entry shape into one markdown-safe line. */
function normalizeEntry(entry) {
  let text = '';
  if (typeof entry === 'string') {
    text = entry;
  } else if (entry && typeof entry === 'object') {
    const parts = [];
    if (entry.title) parts.push(`**${entry.title}**`);
    if (entry.detail) parts.push(String(entry.detail));
    if (entry.source) parts.push(`(${entry.source})`);
    text = parts.length ? parts.join(' ') : JSON.stringify(entry);
  } else if (entry != null) {
    text = String(entry);
  }
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Append a timestamped bullet to Self_Improvement_Log.md beneath a
 * `## YYYY-MM-DD` heading for today, creating that heading if absent. The
 * probe is a substring test, so the vault's existing `### YYYY-MM-DD`
 * sub-heading counts as present and we append under it rather than opening a
 * duplicate day section.
 */
function appendImprovement(entry) {
  const text = normalizeEntry(entry);
  if (!text) return { ok: false, error: 'empty entry' };

  const file = vaultFile(LOG_FILE);
  const now = new Date();
  const heading = `## ${now.toISOString().slice(0, 10)}`;
  const clock = now.toTimeString().slice(0, 8);

  try {
    let body = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '# Self Improvement Log\n';
    if (!body.endsWith('\n')) body += '\n';
    if (!body.includes(heading)) body += `\n${heading}\n`;
    body += `- **${clock}** — ${text}\n`;
    fs.writeFileSync(file, body, 'utf8');
    return { ok: true };
  } catch (err) {
    warn(`improvement log write failed: ${err.message}`);
    return { ok: false, error: err.message };
  }
}

function vaultSizes() {
  const sizes = {};
  for (const name of VAULT_FILE_NAMES) {
    try { sizes[name] = fs.statSync(vaultFile(name)).size; } catch { sizes[name] = 0; }
  }
  return sizes;
}

/**
 * Best-effort read of the roster the config agent owns; never fatal. Only
 * HUD-relevant fields cross the bridge -- raw entries carry multi-kilobyte
 * systemPrompts the renderer has no use for.
 */
function readAgents() {
  const configPath = path.join(__dirname, 'ruflo.config.js');
  if (!fs.existsSync(configPath)) return [];
  try {
    delete require.cache[require.resolve(configPath)];
    const config = require(configPath);
    const agents = config && (config.agents || (config.swarm && config.swarm.agents));
    if (!Array.isArray(agents)) return [];
    return agents.map((a) => ({
      id: a.id || a.name || 'agent',
      name: a.name || a.id || 'Agent',
      role: a.role || a.type || '',
      model: a.model || '',
      color: a.color || ''
    }));
  } catch (err) {
    warn(`ruflo.config.js unreadable: ${err.message}`);
    return [];
  }
}

/* ----------------------------------------------------------- star graph -- */

/**
 * Star-map vault root, from `memory.graphVault` in ruflo.config.js. Falls
 * back to the conventional location so a missing/broken config degrades to
 * an empty graph rather than crashing the main process.
 */
function readGraphVaultPath() {
  try {
    const config = require(path.join(__dirname, 'ruflo.config.js'));
    const configured = config && config.memory && config.memory.graphVault;
    if (typeof configured === 'string' && configured.trim()) return path.resolve(configured);
  } catch (err) {
    console.warn('[ultron]', `graphVault unreadable from config: ${err.message}`);
  }
  return path.join(os.homedir(), 'Documents', 'ObsidianVault');
}

/** Cached vault scan. Rescans past the TTL or when the watcher invalidates. */
function getGraph(force = false) {
  if (!force && graphCache && Date.now() - graphCacheAt < GRAPH_TTL_MS) return graphCache;

  try {
    graphCache = scanVault(GRAPH_VAULT);
    graphCacheAt = Date.now();
    log(`vault scan: ${graphCache.stats.noteCount} notes, ${graphCache.stats.edgeCount} edges, ${graphCache.stats.scanMs}ms`);
  } catch (err) {
    warn(`vault scan failed: ${err.message}`);
    graphCache = {
      vaultPath: GRAPH_VAULT,
      scannedAt: new Date().toISOString(),
      notes: [],
      groups: [],
      stats: { noteCount: 0, edgeCount: 0, unresolvedCount: 0, unresolvedSample: [], orphanCount: 0, scanMs: 0 },
      error: err.message
    };
    graphCacheAt = Date.now();
  }
  return graphCache;
}

/**
 * Map a renderer-supplied note id onto an absolute path inside the vault,
 * or null if it escapes. The renderer is untrusted: this handler reads
 * arbitrary files off the operator's disk, so every rejection below is
 * load-bearing. Traversal, absolute paths, drive letters, UNC prefixes and
 * non-markdown extensions are all refused.
 */
function resolveNoteId(id) {
  if (typeof id !== 'string') return null;

  const raw = id.trim();
  if (!raw || raw.includes('\0')) return null;
  if (raw.startsWith('\\\\') || raw.startsWith('//')) return null;   // UNC
  if (/^[a-zA-Z]:/.test(raw)) return null;                           // drive letter
  if (path.isAbsolute(raw)) return null;

  const rel = /\.md$/i.test(raw) ? raw : `${raw}.md`;
  const root = path.resolve(GRAPH_VAULT);
  const resolved = path.resolve(root, rel);

  const relative = path.relative(root, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  if (path.extname(resolved).toLowerCase() !== '.md') return null;

  return resolved;
}

/**
 * Read one note for the reader pane. Content is capped -- the vault's
 * log.md is 310 KB and would stall the IPC channel and the renderer.
 */
function readNote(id) {
  const abs = resolveNoteId(id);
  if (!abs) {
    warn(`note request rejected: ${JSON.stringify(String(id)).slice(0, 120)}`);
    return { ok: false, error: 'rejected' };
  }

  let stat;
  try {
    stat = fs.statSync(abs);
  } catch {
    return { ok: false, error: 'not found' };
  }
  if (!stat.isFile()) return { ok: false, error: 'not a file' };

  let content = '';
  let truncated = false;
  let fd;
  try {
    fd = fs.openSync(abs, 'r');
    const cap = Math.min(stat.size, MAX_NOTE_BYTES);
    const buf = Buffer.allocUnsafe(cap);
    const read = fs.readSync(fd, buf, 0, cap, 0);
    content = buf.subarray(0, read).toString('utf8');
    truncated = stat.size > MAX_NOTE_BYTES;
    // A hard byte cut can land mid-codepoint; drop the mangled tail.
    if (truncated) content = content.replace(/�+$/, '');
  } catch (err) {
    return { ok: false, error: err.message };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  const graph = getGraph();
  const note = graph.notes.find((n) => n.id === id) || null;

  return {
    ok: true,
    id: note ? note.id : String(id).replace(/\.md$/i, ''),
    title: note ? note.title : path.basename(abs, '.md'),
    path: note ? note.path : path.relative(path.resolve(GRAPH_VAULT), abs).split(path.sep).join('/'),
    content,
    truncated,
    sizeBytes: stat.size,
    mtime: stat.mtimeMs,
    links: note ? note.links : [],
    backlinks: note ? note.backlinks : []
  };
}

/** Hand the note to Obsidian; fall back to Explorer if the URI scheme is unregistered. */
async function revealNote(id) {
  const abs = resolveNoteId(id);
  if (!abs) {
    warn(`reveal rejected: ${JSON.stringify(String(id)).slice(0, 120)}`);
    return { ok: false, error: 'rejected' };
  }
  if (!fs.existsSync(abs)) return { ok: false, error: 'not found' };

  try {
    await shell.openExternal(`obsidian://open?path=${encodeURIComponent(abs)}`);
    return { ok: true, via: 'obsidian' };
  } catch (err) {
    warn(`obsidian:// failed (${err.message}); showing in folder`);
    try {
      shell.showItemInFolder(abs);
      return { ok: true, via: 'explorer' };
    } catch (fallbackErr) {
      return { ok: false, error: fallbackErr.message };
    }
  }
}

/**
 * Live vault updates. Recursive fs.watch is Windows/macOS only and can throw
 * on network or FUSE mounts, so a failure degrades to "no live updates"
 * rather than taking down the main process.
 */
function watchGraphVault() {
  if (!fs.existsSync(GRAPH_VAULT)) {
    warn(`graph vault missing at ${GRAPH_VAULT}; star map will be empty`);
    return;
  }

  try {
    graphWatcher = fs.watch(GRAPH_VAULT, { recursive: true }, (_event, filename) => {
      const name = filename ? String(filename) : '';
      if (name && !name.toLowerCase().endsWith('.md')) return;
      if (name.includes('.obsidian') || name.includes('.git')) return;

      // Editors write in bursts; collapse them into one rescan.
      if (graphWatchTimer) clearTimeout(graphWatchTimer);
      graphWatchTimer = setTimeout(() => {
        graphWatchTimer = null;
        send('ultron:graph-updated', getGraph(true));
      }, GRAPH_WATCH_DEBOUNCE_MS);
    });
    graphWatcher.on('error', (err) => warn(`graph watcher error: ${err.message}`));
    log(`watching vault ${GRAPH_VAULT}`);
  } catch (err) {
    warn(`recursive watch unavailable (${err.message}); star map will not live-update`);
    graphWatcher = null;
  }
}

/* ------------------------------------------------------------ telemetry -- */

/** Cheap delta-based load percentage -- os.loadavg() is always 0 on Windows. */
function cpuLoad() {
  const now = sampleCpu();
  const idleDelta = now.idle - lastCpuSample.idle;
  const totalDelta = now.total - lastCpuSample.total;
  lastCpuSample = now;
  if (totalDelta <= 0) return 0;
  const busy = (1 - idleDelta / totalDelta) * 100;
  return Math.max(0, Math.min(100, Math.round(busy)));
}

function freeMemPct() {
  const total = os.totalmem();
  return total > 0 ? Math.round((os.freemem() / total) * 100) : 0;
}

/* --------------------------------------------------------------- window -- */

/* Some events announce a STATE and are then never repeated -- the voice sidecar
   reports `ready` exactly once, ~15s after boot. A renderer that is not
   subscribed at that instant never learns the state and shows its HTML default
   forever, which is why the transcript read "voice offline" while the mic was
   live. Cache the last state-carrying payload per channel and replay it when a
   renderer finishes loading. */
const REPLAY_CHANNELS = new Set(['ultron:voice']);
const lastState = new Map();

function send(channel, payload) {
  if (REPLAY_CHANNELS.has(channel) && payload && payload.state) {
    lastState.set(channel, payload);
  }
  if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return;
  win.webContents.send(channel, payload);
}

/** Replay cached state to a renderer that has just loaded. */
function replayState() {
  for (const [channel, payload] of lastState) {
    if (win && !win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

/**
 * Where to put the HUD.
 *
 * Default is the display the cursor is currently on -- i.e. the monitor the user
 * is actually looking at -- because a frameless click-through overlay that opens
 * on the "other" screen is very hard to retrieve. Pass --second-monitor to get
 * the original behaviour of preferring a non-primary display.
 */
function targetDisplay() {
  const primary = screen.getPrimaryDisplay();
  if (process.argv.includes('--second-monitor')) {
    return screen.getAllDisplays().find((d) => d.id !== primary.id) || primary;
  }
  try {
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()) || primary;
  } catch (err) {
    return primary;
  }
}

/**
 * Fill the primary display, edge to edge.
 *
 * The HUD's composition is landscape -- panels flanking a centre core -- and it
 * simply does not fold into the old 500x750 column. Because a fullscreen
 * always-on-top overlay covers the whole work surface, click-through and the
 * Ctrl+Alt+L show/hide are no longer conveniences here: they are the only thing
 * that keeps the machine usable. `--windowed` restores the old side panel.
 */
function placeWindow() {
  if (!win || win.isDestroyed()) return;

  if (windowed) {
    const area = targetDisplay().workArea;
    win.setBounds({
      x: Math.round(area.x + area.width - WIN_W - EDGE_MARGIN),
      y: Math.round(area.y + (area.height - WIN_H) / 2),
      width: WIN_W,
      height: WIN_H,
    }, false);
    return;
  }

  /* workArea, NOT bounds: filling `bounds` covers the taskbar, which on an
     always-on-top overlay leaves no way to reach anything else. Following the
     cursor's display rather than the primary one puts it on the monitor being
     worked on. */
  const a = targetDisplay().workArea;
  win.setBounds({ x: a.x, y: a.y, width: a.width, height: a.height }, false);
}

/**
 * The window is a full-rect transparent overlay, so it must pass clicks
 * through unless the renderer explicitly asks for interactivity. Game mode
 * always forces pass-through.
 */
/*
 * ULTRON is a normal interactive window by DEFAULT. Click-through is opt-in via
 * ghost mode (or forced by Apex silent mode). The overlay-first default made the
 * graph impossible to pan and the window impossible to resize -- an app the user
 * cannot put the mouse into is not an app.
 */
function applyMouseMode() {
  if (!win || win.isDestroyed()) return;
  if (gameMode) win.setIgnoreMouseEvents(true, { forward: true });
  else if (ghost && !interactive) win.setIgnoreMouseEvents(true, { forward: true });
  else win.setIgnoreMouseEvents(false);
}

function createWindow() {
  win = new BrowserWindow({
    width: WIN_W,
    height: WIN_H,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: false,      // keep a taskbar entry -- it is a real app window
    resizable: true,
    minimizable: true,
    maximizable: true,
    minWidth: 380,
    minHeight: 460,
    hasShadow: false,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false
    }
  });

  /* 'floating', not 'screen-saver'. screen-saver sits above essentially every
     other window including other apps' fullscreen, so clicking Chrome in the
     taskbar raised it BEHIND the HUD and it looked like Chrome had not opened.
     floating still keeps ULTRON above ordinary windows while it is pinned, and
     unpinning now genuinely puts it behind. */
  win.setAlwaysOnTop(true, 'floating');
  win.setVisibleOnAllWorkspaces(true);
  /* applyMouseMode(), NOT a hard setIgnoreMouseEvents(true).
     Click-through is opt-in via ghost mode -- see the comment on applyMouseMode.
     Hard-setting it here re-imposed the old overlay-first default at boot and
     ate every click, which is why the window buttons did nothing. */
  applyMouseMode();
  placeWindow();

  win.loadFile(path.join(__dirname, 'index.html'))
    .catch((err) => warn(`index.html failed to load: ${err.message}`));

  win.once('ready-to-show', () => { placeWindow(); win.showInactive(); });

  /* Forward renderer console output to the terminal.
     Without this the HUD can fail silently -- a renderer exception, a panel
     that never mounts -- and the main process log looks perfectly healthy.
     Warnings and errors only; info-level chatter would drown the real log. */
  win.webContents.on('console-message', (_e, level, message, line, sourceId) => {
    if (level < 1) return;                       // 0 = verbose/info
    const where = sourceId ? `${path.basename(sourceId)}:${line}` : 'renderer';
    warn(`[renderer ${where}] ${String(message).slice(0, 300)}`);
  });

  win.webContents.on('did-finish-load', () => {
    send('ultron:directives', readVaultFile(DIRECTIVES_FILE));
    send('game-mode', gameMode);
    send('ultron:graph-updated', getGraph());
    replayState();          // voice `ready` fires once and may predate this load
  });

  win.on('closed', () => { win = null; });
}

function toggleWindow() {
  if (!win || win.isDestroyed()) return createWindow();
  if (win.isVisible()) win.hide();
  else { placeWindow(); win.showInactive(); }
}

/* ------------------------------------------------------------ game mode -- */

function checkProcess(name) {
  return new Promise((resolve) => {
    exec(`tasklist /FI "IMAGENAME eq ${name}" /NH`, { windowsHide: true, timeout: 4000 }, (err, stdout) => {
      if (err) return resolve(false);
      resolve(String(stdout).toLowerCase().includes(name.toLowerCase()));
    });
  });
}

function setGameMode(next) {
  gameMode = next;
  log(`game mode ${next ? 'ON' : 'OFF'}`);
  if (win && !win.isDestroyed()) {
    win.setOpacity(next ? GAME_MODE_OPACITY : 1.0);
    applyMouseMode();
  }
  // Mutes the microphone and cancels speech mid-sentence: nothing talks over
  // a match.
  if (companion) companion.setGameMode(next);
  send('game-mode', next);
}

/** Edge-triggered: IPC fires only when the detected state actually flips. */
async function pollApex() {
  if (apexBusy) return;          // a slow tick must not stack another exec
  apexBusy = true;
  try {
    let running = false;
    for (const name of APEX_PROCESSES) {
      if (await checkProcess(name)) { running = true; break; }
    }
    if (running !== gameMode) setGameMode(running);
  } catch (err) {
    warn(`apex poll failed: ${err.message}`);
  } finally { apexBusy = false; }
}

/* --------------------------------------------------------------- launch -- */

function launchApp(id) {
  const raw = typeof id === 'string' ? id.trim() : '';
  const reject = (error) => {
    appendImprovement(`launch-app failed: ${error}`);
    return Promise.resolve({ ok: false, error });
  };

  // Whitelist only -- no separators, no traversal, no shell metacharacters.
  if (!APP_ID_RE.test(raw)) return reject(`rejected app id ${JSON.stringify(raw)}`);

  const target = path.join(APPS_DIR, `${raw}.bat`);
  if (!fs.existsSync(target)) return reject(`no launcher at apps/${raw}.bat`);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };

    let child;
    try {
      child = exec(`"${target}"`, { windowsHide: true, cwd: APPS_DIR });
    } catch (err) {
      appendImprovement(`launch-app ${raw} threw: ${err.message}`);
      return finish({ ok: false, error: err.message });
    }

    child.on('spawn', () => finish({ ok: true }));
    child.on('error', (err) => {
      appendImprovement(`launch-app ${raw} error: ${err.message}`);
      finish({ ok: false, error: err.message });
    });
    child.on('exit', (code) => {
      if (code) appendImprovement(`launch-app ${raw} exited with code ${code}`);
    });

    // The launcher may be long-lived; never leave the renderer hanging.
    setTimeout(() => finish({ ok: true }), 1500);
  });
}

/* ------------------------------------------------------------ ipc wiring -- */

function registerIpc() {
  ipcMain.on('ultron:set-interactive', (_event, flag) => {
    interactive = !!flag;
    applyMouseMode();
  });

  /* Ghost mode: the old always-on-top click-through overlay behaviour, now opt-in. */
  ipcMain.on('ultron:set-ghost', (_event, flag) => {
    ghost = !!flag;
    applyMouseMode();
    if (win && !win.isDestroyed()) win.setOpacity(ghost ? 0.82 : 1);
  });

  /* Window chrome. The window is frameless, so minimise / maximise / fullscreen /
     close have to be driven from the renderer's own title bar. */
  ipcMain.on('ultron:window-cmd', (_event, cmd) => {
    if (!win || win.isDestroyed()) return;
    switch (cmd) {
      case 'minimize': win.minimize(); break;
      case 'maximize':
        if (win.isMaximized()) win.unmaximize(); else win.maximize();
        break;
      case 'fullscreen':
        win.setFullScreen(!win.isFullScreen());
        break;
      case 'pin': {
        const next = !win.isAlwaysOnTop();
        win.setAlwaysOnTop(next, 'floating');
        // Unpinning has to actually send it behind, not merely allow it to be
        // covered later -- the point is to get at the window underneath now.
        if (!next) win.blur();
        break;
      }
      case 'close': win.hide(); break;                 // tray keeps the app alive
      default: break;
    }
    send('ultron:window-state', {
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
      pinned: win.isAlwaysOnTop(),
      ghost
    });
  });

  /* Manual drag. The renderer sends a per-move delta rather than an absolute
     position so we never fight the compositor over where the window "should" be. */
  ipcMain.on('ultron:move-window', (_event, d) => {
    if (!win || win.isDestroyed() || !d) return;
    const dx = Math.round(Number(d.dx) || 0);
    const dy = Math.round(Number(d.dy) || 0);
    if (!dx && !dy) return;
    const [x, y] = win.getPosition();
    win.setPosition(x + dx, y + dy, false);
  });

  ipcMain.handle('ultron:launch-app', (_event, id) => launchApp(id));

  ipcMain.handle('ultron:log-improvement', (_event, entry) => appendImprovement(entry));

  ipcMain.handle('ultron:read-vault', (_event, file) => {
    const name = typeof file === 'string' ? file : '';
    if (!VAULT_FILE_NAMES.includes(name)) {
      warn(`read-vault rejected ${JSON.stringify(name)}`);
      return '';
    }
    return readVaultFile(name);
  });

  ipcMain.handle('ultron:wake', (_event, payload) => {
    log('wake', payload && typeof payload === 'object' ? JSON.stringify(payload).slice(0, 200) : payload);
    if (win && !win.isDestroyed()) {
      if (!win.isVisible()) win.show();
      win.setAlwaysOnTop(true, 'screen-saver');
      interactive = true;
      applyMouseMode();
      win.focus();
    }
    return { ok: true };
  });

  ipcMain.handle('ultron:get-state', () => ({
    gameMode,
    vaultPath: VAULT_PATH,
    graphVaultPath: GRAPH_VAULT,
    agents: readAgents()
  }));

  // Typed input from the HUD -- the same routing the microphone uses, so the
  // brain can be exercised without saying anything out loud.
  ipcMain.handle('ultron:ask', (_event, text) => {
    if (!companion) return { ok: false, say: 'Companion not started.' };
    const raw = typeof text === 'string' ? text.slice(0, 2000) : '';
    if (!raw.trim()) return { ok: false, say: '' };
    return companion.ask(raw);
  });

  ipcMain.handle('ultron:games', () => (companion ? companion.games() : []));

  ipcMain.handle('ultron:graph', () => getGraph());

  ipcMain.handle('ultron:note', (_event, id) => readNote(id));

  ipcMain.handle('ultron:reveal-note', (_event, id) => revealNote(id));
}

/* ------------------------------------------------------------------ tray -- */

function createTray() {
  if (!fs.existsSync(ICON_PATH)) {
    warn(`tray icon missing at ${ICON_PATH} -- run "npm run icon"; tray disabled`);
    return;
  }

  try {
    tray = new Tray(ICON_PATH);
    tray.setToolTip('ULTRON');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Show/Hide ULTRON', click: toggleWindow },
      { label: 'Open Memory Vault', click: () => shell.openPath(VAULT_PATH) },
      { label: 'Reload HUD', click: () => { if (win && !win.isDestroyed()) win.reload(); } },
      { type: 'separator' },
      { label: 'Quit', click: quitApp }
    ]));
    tray.on('click', toggleWindow);
  } catch (err) {
    warn(`tray unavailable: ${err.message}`);
  }
}

/* ------------------------------------------------------------- lifecycle -- */

function configureAutoLaunch() {
  try {
    // Unpackaged, process.execPath is electron.exe -- which starts nothing on
    // its own. Registering it with no arguments (as this used to) put a login
    // item in the registry that opened a blank Electron every morning instead
    // of ULTRON. The app directory has to ride along until there is a build.
    const args = app.isPackaged ? [] : [path.resolve(__dirname)];
    app.setLoginItemSettings({ openAtLogin: AUTOSTART, path: process.execPath, args });
    log(AUTOSTART
      ? `auto-launch enabled: ${process.execPath}${args.length ? ` ${args[0]}` : ''}`
      : 'auto-launch disabled (pass --autostart to enable)');
  } catch (err) {
    warn(`auto-launch setup failed: ${err.message}`);
  }
}

function watchDirectives() {
  fs.watchFile(vaultFile(DIRECTIVES_FILE), { interval: DIRECTIVE_WATCH_MS }, (curr, prev) => {
    if (curr.mtimeMs === prev.mtimeMs) return;
    log('directives changed, re-pushing');
    send('ultron:directives', readVaultFile(DIRECTIVES_FILE));
  });
}

function startTimers() {
  pollApex();
  apexTimer = setInterval(pollApex, APEX_POLL_MS);

  telemetryTimer = setInterval(() => {
    send('ultron:telemetry', {
      uptime: Math.round(process.uptime()),
      gameMode,
      cpuLoad: cpuLoad(),
      freeMemPct: freeMemPct(),
      vaultFiles: vaultSizes()
    });
  }, TELEMETRY_MS);
}

function registerShortcuts() {
  // Control+Alt+C re-homes the HUD onto whichever monitor the cursor is on --
  // the escape hatch when a frameless overlay ends up somewhere unreachable.
  const recall = () => { placeWindow(); if (win && !win.isDestroyed()) { win.show(); win.focus(); } };

  /* Pin needs a keyboard route as well as the button. The HUD can be fullscreen
     and covering the very window the user is trying to reach, and "click the
     button on the thing that is in the way" is not a way out of that. */
  const togglePin = () => {
    if (!win || win.isDestroyed()) return;
    const next = !win.isAlwaysOnTop();
    win.setAlwaysOnTop(next, 'floating');
    if (!next) win.blur();          // actually drop behind, do not just permit it
    send('ultron:window-state', {
      maximized: win.isMaximized(),
      fullscreen: win.isFullScreen(),
      pinned: next,
      ghost,
    });
  };

  for (const [accel, fn] of [['Control+Alt+L', toggleWindow], ['Control+Alt+Q', quitApp],
    ['Control+Alt+C', recall], ['Control+Alt+P', togglePin]]) {
    if (!globalShortcut.register(accel, fn)) warn(`could not register ${accel}`);
  }
}

function quitApp() {
  quitting = true;
  app.quit();
}

function bootstrap() {
  try {
    const result = ensureVault(VAULT_PATH);
    if (result.created.length) log(`vault seeded: ${result.created.join(', ')}`);
  } catch (err) {
    warn(`vault bootstrap failed: ${err.message}`);
  }

  companion = createCompanion({
    send,
    log,
    appsDir: APPS_DIR,
    cwd: __dirname,
    vaultDir: GRAPH_VAULT,
    projectsDir: path.join(os.homedir(), 'Ai projects'),
    launchApp,
    facts: () => ({
      autostart: AUTOSTART,
      notes: (getGraph().nodes || []).length,
    }),
  });

  // ULTRON's own speech drives the core. tts.js hands us the precomputed
  // spectrum the moment playback starts; the renderer replays it off the clock.
  // Mic level still arrives separately on ultron:voice -- the core listens to
  // both, so it reacts to the user AND to itself.
  require('./src/tts').onLevel((payload) => send('ultron:speech', payload));

  configureAutoLaunch();
  registerIpc();
  createWindow();
  createTray();
  registerShortcuts();
  watchDirectives();
  watchGraphVault();
  startTimers();
  companion.start();

  screen.on('display-added', placeWindow);
  screen.on('display-removed', placeWindow);
  screen.on('display-metrics-changed', placeWindow);
}

function start() {
  app.on('second-instance', () => {
    if (!win || win.isDestroyed()) return createWindow();
    if (!win.isVisible()) win.showInactive();
    win.focus();
  });

  app.whenReady().then(bootstrap);

  // Frameless + tray-resident: closing the HUD must not end the session.
  app.on('window-all-closed', () => {
    if (process.platform === 'linux' && quitting) app.quit();
  });

  app.on('activate', () => {
    if (!win || win.isDestroyed()) createWindow();
  });

  app.on('will-quit', () => {
    if (companion) { companion.stop(); companion = null; }
    globalShortcut.unregisterAll();
    fs.unwatchFile(vaultFile(DIRECTIVES_FILE));
    if (graphWatchTimer) { clearTimeout(graphWatchTimer); graphWatchTimer = null; }
    if (graphWatcher) { try { graphWatcher.close(); } catch { /* ignore */ } graphWatcher = null; }
    if (apexTimer) clearInterval(apexTimer);
    if (telemetryTimer) clearInterval(telemetryTimer);
    if (tray) { tray.destroy(); tray = null; }
  });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  start();
}
