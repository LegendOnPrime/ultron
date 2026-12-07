'use strict';

/**
 * Ground truth about this machine: what is actually running, and where a file
 * the user named actually lives.
 *
 * Everything in here reads the real system. Nothing is allowed to guess -- the
 * entire reason this module exists is that a language model asked "what do I
 * have open right now" will either refuse or produce a confident list of
 * applications the user does not have open. Neither is an answer.
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const SYSTEM32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
const PS = process.env.ULTRON_POWERSHELL
  || path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const PROBE_TIMEOUT_MS = 10_000;
const CACHE_MS = 2_500;
const SPOKEN_MAX = 7;
const SCAN_LIMIT = 4000;       // directory entries, total, per lookup
const SCAN_DEPTH = 2;

/**
 * Questions about what is running. Deliberately narrow: these must never
 * swallow "open spotify", which is a command and not a question.
 */
const SYSTEM_RE = new RegExp([
  '\\b(?:what|which|how\\s+many)\\b[^.?!]{0,60}?\\b(?:open|running)\\b',
  '\\b(?:list|show|tell\\s+me)\\b[^.?!]{0,40}?\\b(?:open|running)\\b',
  '\\b(?:apps?|applications?|programs?|windows|processes)\\b[^.?!]{0,30}?\\b(?:open|running)\\b',
  // "can't you check the task manager" -- the user asking for the real thing.
  '\\b(?:check|use|look\\s+(?:in|at)|via|with|through)\\s+(?:the\\s+)?task\\s*manager\\b',
].join('|'), 'i');

/**
 * Processes that own a visible window but are not "an application I opened" in
 * any sense a person means. Windows runs a lot of these.
 */
const NOISE = new Set([
  'textinputhost', 'applicationframehost', 'shellexperiencehost', 'searchhost',
  'searchapp', 'startmenuexperiencehost', 'lockapp', 'widgets', 'widgetboard',
  'systemsettingsbroker', 'runtimebroker', 'dwm', 'sihost', 'ctfmon',
  'nvcontainer', 'gameinputsvc', 'shellhost', 'crossdeviceresume',
]);

/** Process name -> what the user calls it. */
const FRIENDLY = new Map([
  ['chrome', 'Chrome'], ['msedge', 'Edge'], ['firefox', 'Firefox'],
  ['brave', 'Brave'], ['opera', 'Opera'],
  ['code', 'VS Code'], ['devenv', 'Visual Studio'], ['idea64', 'IntelliJ'],
  ['windowsterminal', 'Windows Terminal'], ['wt', 'Windows Terminal'],
  ['powershell', 'PowerShell'], ['pwsh', 'PowerShell'], ['cmd', 'Command Prompt'],
  ['explorer', 'File Explorer'], ['taskmgr', 'Task Manager'],
  ['obsidian', 'Obsidian'], ['notion', 'Notion'], ['spotify', 'Spotify'],
  ['discord', 'Discord'], ['slack', 'Slack'], ['steam', 'Steam'],
  ['steamwebhelper', 'Steam'], ['epicgameslauncher', 'Epic Games Launcher'],
  ['r5apex', 'Apex Legends'], ['r5apex_dx12', 'Apex Legends'],
  ['fortniteclient-win64-shipping', 'Fortnite'],
  ['notepad', 'Notepad'], ['winword', 'Word'], ['excel', 'Excel'],
  ['nvidia app', 'NVIDIA App'], ['nvidia overlay', 'NVIDIA Overlay'],
  ['electron', 'Electron app'],
  ['systemsettings', 'Settings'], ['msteams', 'Teams'], ['olk', 'Outlook'],
]);

/**
 * Windows' own applications, by the name a person says. A fixed allowlist:
 * "open notepad" resolves here and nowhere else, so this can never become a
 * way to execute an arbitrary path that happened to be misheard.
 */
const BUILTINS = new Map([
  ['task manager', ['Task Manager', 'taskmgr.exe']],
  ['taskmanager', ['Task Manager', 'taskmgr.exe']],
  ['notepad', ['Notepad', 'notepad.exe']],
  ['calculator', ['Calculator', 'calc.exe']],
  ['calc', ['Calculator', 'calc.exe']],
  ['paint', ['Paint', 'mspaint.exe']],
  ['file explorer', ['File Explorer', 'explorer.exe']],
  ['explorer', ['File Explorer', 'explorer.exe']],
  ['command prompt', ['Command Prompt', 'cmd.exe']],
  // "open terminal" is the single most obvious thing to say to a desktop
  // assistant and it matched nothing -- only the full phrase "command prompt"
  // was listed, so the request fell through to the chat model, which cannot
  // open anything. cmd.exe rather than wt.exe because cmd always exists.
  ['terminal', ['Command Prompt', 'cmd.exe']],
  ['cmd', ['Command Prompt', 'cmd.exe']],
  ['command line', ['Command Prompt', 'cmd.exe']],
  ['console', ['Command Prompt', 'cmd.exe']],
  ['windows terminal', ['Windows Terminal', 'wt.exe']],
  ['wt', ['Windows Terminal', 'wt.exe']],
  ['powershell', ['PowerShell', 'powershell.exe']],
  ['power shell', ['PowerShell', 'powershell.exe']],
  ['registry editor', ['Registry Editor', 'regedit.exe']],
  ['control panel', ['Control Panel', 'control.exe']],
  ['snipping tool', ['Snipping Tool', 'SnippingTool.exe']],
  ['character map', ['Character Map', 'charmap.exe']],
  ['event viewer', ['Event Viewer', 'eventvwr.exe']],
  ['resource monitor', ['Resource Monitor', 'resmon.exe']],
  ['disk cleanup', ['Disk Cleanup', 'cleanmgr.exe']],
  ['magnifier', ['Magnifier', 'magnify.exe']],
  /* Deliberately NOT here, both verified against this machine:
       device manager -- devmgmt.msc is a console file, and runBuiltin uses
         execFile (CreateProcess), which cannot launch one. It would resolve
         and then fail at launch, which is worse than not matching.
       wordpad -- write.exe no longer ships on this Windows build.
     Every entry above was checked to exist before being added. */
]);

/**
 * Sites people ask for by name. "Open YouTube" is one of the most obvious
 * things to say to a desktop assistant, and until this existed it fell all the
 * way through to the local model, which truthfully answered that it could not
 * open a browser.
 *
 * Desktop apps win over these: the games and launcher lanes run first, so
 * "open spotify" starts the installed client and only falls back to the web
 * player when it isn't installed.
 */
const SITES = new Map([
  ['youtube', 'https://www.youtube.com'], ['yt', 'https://www.youtube.com'],
  ['google', 'https://www.google.com'], ['gmail', 'https://mail.google.com'],
  ['google maps', 'https://maps.google.com'], ['maps', 'https://maps.google.com'],
  ['google drive', 'https://drive.google.com'], ['drive', 'https://drive.google.com'],
  ['google docs', 'https://docs.google.com'], ['docs', 'https://docs.google.com'],
  ['github', 'https://github.com'], ['reddit', 'https://www.reddit.com'],
  ['twitter', 'https://x.com'], ['x', 'https://x.com'],
  ['netflix', 'https://www.netflix.com'], ['spotify', 'https://open.spotify.com'],
  ['twitch', 'https://www.twitch.tv'], ['discord', 'https://discord.com/app'],
  ['chatgpt', 'https://chatgpt.com'], ['claude', 'https://claude.ai'],
  ['wikipedia', 'https://www.wikipedia.org'], ['amazon', 'https://www.amazon.com'],
  ['instagram', 'https://www.instagram.com'], ['facebook', 'https://www.facebook.com'],
  ['linkedin', 'https://www.linkedin.com'], ['whatsapp', 'https://web.whatsapp.com'],
  ['stack overflow', 'https://stackoverflow.com'], ['stackoverflow', 'https://stackoverflow.com'],
  ['outlook', 'https://outlook.live.com'], ['polymarket', 'https://polymarket.com'],
  ['steam store', 'https://store.steampowered.com'],
]);

/** Top-level domains we will open from a bare spoken domain name. */
const TLD_RE = /\.(?:com|org|net|io|ai|dev|gg|tv|co|uk|edu|gov|me|app)$/;

/**
 * Extensions that run code when double-clicked. A misheard filename must never
 * reach one of these through the "open that for me" path.
 */
const EXECUTABLE_RE =
  /\.(?:exe|bat|cmd|ps1|psm1|msi|scr|com|pif|vbs|vbe|jse?|wsf|wsh|hta|reg|lnk|cpl|jar|msc)$/i;

/** Windows bookkeeping that lives in every folder and is never what was meant. */
const HIDDEN_FILE_RE = /^(?:desktop\.ini|thumbs\.db|ntuser\.\w+|iconcache\w*)$/i;

/* ------------------------------------------------------ what is running -- */

const WINDOW_SCRIPT = [
  '$ErrorActionPreference="SilentlyContinue";',
  '$p = Get-Process | Where-Object { $_.MainWindowTitle } |',
  'Select-Object -Property ProcessName, MainWindowTitle, Id;',
  'ConvertTo-Json -InputObject @($p) -Compress',
].join(' ');

let cache = { at: 0, list: null };

/**
 * Every process that owns a visible top-level window -- which is as close as
 * Windows gets to "an application the user has open".
 *
 * @returns {Promise<Array<{name:string,title:string,pid:number}>>}
 */
function listOpenWindows() {
  if (cache.list && Date.now() - cache.at < CACHE_MS) return Promise.resolve(cache.list);

  return new Promise((resolve, reject) => {
    execFile(
      PS,
      ['-NoProfile', '-NonInteractive', '-Command', WINDOW_SCRIPT],
      { timeout: PROBE_TIMEOUT_MS, windowsHide: true, maxBuffer: 4 << 20 },
      (err, stdout) => {
        if (err && !stdout) return reject(new Error(`could not read the process list: ${err.message}`));

        let parsed;
        try {
          parsed = JSON.parse(String(stdout).trim() || '[]');
        } catch (e) {
          return reject(new Error('the process list came back unreadable'));
        }

        // A single result comes back as an object, not a one-element array.
        const rows = Array.isArray(parsed) ? parsed : [parsed];
        const list = rows
          .filter((row) => row && row.ProcessName)
          .map((row) => ({
            name: String(row.ProcessName),
            title: String(row.MainWindowTitle || ''),
            pid: Number(row.Id) || 0,
          }))
          .filter((row) => !NOISE.has(row.name.toLowerCase()));

        cache = { at: Date.now(), list };
        resolve(list);
      },
    );
  });
}

function pretty(name) {
  const key = String(name || '').toLowerCase();
  if (FRIENDLY.has(key)) return FRIENDLY.get(key);
  return name.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * Turn the window list into one spoken sentence. Deduplicated by application,
 * because eleven Chrome windows is still "Chrome".
 */
function describeOpenWindows(list) {
  const rows = Array.isArray(list) ? list : [];
  if (!rows.length) return 'Nothing with a visible window is open right now.';

  const seen = [];
  for (const row of rows) {
    const label = pretty(row.name);
    if (!seen.includes(label)) seen.push(label);
  }

  const shown = seen.slice(0, SPOKEN_MAX);
  const rest = seen.length - shown.length;
  const tail = rest > 0 ? `, and ${rest} more` : '';
  const count = `${rows.length} window${rows.length === 1 ? '' : 's'}`;

  return `${count} open across ${seen.length} app${seen.length === 1 ? '' : 's'}: `
    + `${shown.join(', ')}${tail}.`;
}

/* ------------------------------------------------------------- builtins -- */

/** @returns {{name:string,exec:string}|null} */
function builtinApp(query) {
  const want = String(query == null ? '' : query).toLowerCase().replace(/\s+/g, ' ').trim();
  if (!BUILTINS.has(want)) return null;
  const [name, file] = BUILTINS.get(want);
  const full = path.join(SYSTEM32, file);
  return { name, exec: fs.existsSync(full) ? full : file };
}

/**
 * Resolve a spoken name into a website.
 *
 * Only ever returns an https URL -- either from the fixed map above or from a
 * bare domain the user actually said. It never guesses a URL from an unknown
 * word, because "open <anything>" would otherwise become "visit a domain I
 * invented", which is a very bad thing for a microphone to be able to do.
 *
 * @returns {{name:string,url:string}|null}
 */
const MONITOR_WORDS = new Map([
  ['one', 1], ['1', 1], ['first', 1], ['1st', 1],
  ['two', 2], ['2', 2], ['second', 2], ['2nd', 2], ['other', 2],
  ['three', 3], ['3', 3], ['third', 3], ['3rd', 3],
  ['four', 4], ['4', 4], ['fourth', 4], ['4th', 4],
]);

const MONITOR_RE = new RegExp(
  '\\s+(?:on|to|onto)\\s+(?:(?:the|my)\\s+)?'
  + '(?:([a-z0-9]+)\\s+(?:monitor|screen|display)'
  + '|(?:monitor|screen|display)\\s+([a-z0-9]+))\\s*$', 'i');

/**
 * Pull a spoken monitor out of a phrase: "youtube on my second screen".
 *
 * Returns the display number AND the phrase with that clause removed, because
 * the caller still has to resolve "youtube" and would otherwise be matching a
 * site name with an instruction stuck to the end of it.
 *
 * Only an explicit number or ordinal counts. "on the big monitor" is left
 * alone deliberately -- ULTRON does not know which one is big, and a guess
 * moves a window the user is currently looking at.
 *
 * @returns {{monitor:number|null, rest:string}}
 */
function parseMonitor(text) {
  const raw = String(text == null ? '' : text);
  const m = raw.match(MONITOR_RE);
  if (!m) return { monitor: null, rest: raw };
  const word = String(m[1] || m[2] || '').toLowerCase();
  const monitor = MONITOR_WORDS.get(word);
  // An unrecognised word means this was never a monitor clause -- leave the
  // phrase whole rather than amputating a word off a site name.
  if (!monitor) return { monitor: null, rest: raw };
  return { monitor, rest: raw.slice(0, m.index).trim() };
}

function matchSite(query) {
  const raw = String(query == null ? '' : query).toLowerCase()
    .replace(/\s+/g, ' ').trim()
    .replace(/^(?:the|my)\s+/, '')
    .replace(/[?!.,]+$/, '')
    .replace(/\s+(?:website|web\s*site|site|page)$/, '')
    .trim();
  if (!raw) return null;

  // "youtube on my second screen" is one request, not a site whose name is
  // "youtube on my second screen".
  const { monitor, rest } = parseMonitor(raw);
  const name = (rest || '').trim();
  if (!name) return null;
  const on = (site) => (monitor ? { ...site, monitor } : site);

  if (SITES.has(name)) return on({ name, url: SITES.get(name) });

  const squashed = name.replace(/\s+/g, '');
  if (SITES.has(squashed)) return on({ name: squashed, url: SITES.get(squashed) });

  // "reddit dot com" and "reddit.com" are the same request spoken two ways.
  const domain = name.replace(/\s*\bdot\b\s*/g, '.').replace(/\s+/g, '');
  if (/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(domain) && TLD_RE.test(domain)) {
    return on({ name: domain, url: `https://${domain}` });
  }
  return null;
}

/* ---------------------------------------------------------------- files -- */

function isExecutable(target) {
  return EXECUTABLE_RE.test(String(target == null ? '' : target));
}

function flat(text) {
  return String(text == null ? '' : text).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/**
 * The folders a person names out loud, and where they actually are.
 *
 * Desktop, Documents and Pictures are routinely redirected into OneDrive, and
 * when they are, the path under the home directory simply does not exist. Both
 * locations are tried, nearest first.
 */
function folderCandidates(leaf) {
  const home = os.homedir();
  const oneDrive = process.env.OneDrive || process.env.OneDriveConsumer
    || path.join(home, 'OneDrive');
  return [path.join(home, leaf), path.join(oneDrive, leaf)];
}

function knownFolders() {
  const home = os.homedir();
  const leaves = [
    ['downloads', 'Downloads'], ['documents', 'Documents'], ['desktop', 'Desktop'],
    ['pictures', 'Pictures'], ['videos', 'Videos'], ['music', 'Music'],
  ];

  const found = [];
  for (const [alias, leaf] of leaves) {
    const hit = folderCandidates(leaf).find((dir) => fs.existsSync(dir));
    if (hit) found.push([alias, hit]);
  }
  // "open my files" means the home folder, not whatever file happens to start
  // with those five letters -- the fuzzy matcher answered it with "filestore".
  found.push(['home', home], ['userfolder', home], ['files', home], ['my files', home]);
  return found;
}

/** Shallow, bounded walk. A voice command is not worth indexing a disk for. */
function scan(root, depth, budget) {
  const found = [];
  const queue = [[root, 0]];

  while (queue.length && budget.left > 0) {
    const [dir, level] = queue.shift();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      continue;                                  // permissions, junctions, gone
    }

    for (const entry of entries) {
      if (budget.left-- <= 0) break;
      if (entry.name.startsWith('.') || entry.name.startsWith('$')) continue;
      // Windows leaves these in every folder. "open my desktop" matched
      // desktop.ini before this line existed.
      if (HIDDEN_FILE_RE.test(entry.name)) continue;

      const full = path.join(dir, entry.name);
      found.push({ path: full, name: entry.name, dir: entry.isDirectory() });
      if (entry.isDirectory() && level < depth) queue.push([full, level + 1]);
    }
  }
  return found;
}

/**
 * Resolve something the user said into a real path on this disk.
 *
 * @param {string} query      "my downloads", "notes.md", "C:\\some\\path"
 * @param {string[]} [roots]  extra places to look, most relevant first
 * @returns {{path:string,name:string,dir:boolean}|null}
 */
function findPath(query, roots) {
  const raw = String(query == null ? '' : query).trim()
    .replace(/^(?:my|the|a)\s+/i, '')
    .replace(/^(?:file|folder|directory)\s+/i, '')
    .replace(/\s+(?:file|folder|directory)$/i, '')
    .trim();
  if (!raw) return null;

  // An actual path, said or typed verbatim.
  if (/^[a-z]:[\\/]/i.test(raw) || raw.startsWith('\\\\')) {
    try {
      const stat = fs.statSync(raw);
      return { path: path.resolve(raw), name: path.basename(raw), dir: stat.isDirectory() };
    } catch (err) {
      return null;
    }
  }

  const want = flat(raw);
  if (want.length < 3) return null;

  for (const [alias, dir] of knownFolders()) {
    if (alias === want || want === `${alias}folder`) {
      // The home folder's basename is the account name, and "Opening <username>."
      // is not a sentence anyone wants read back to them.
      const named = dir === os.homedir() ? 'your home folder' : path.basename(dir);
      return { path: dir, name: named, dir: true };
    }
  }

  const bases = (Array.isArray(roots) ? roots : []).concat(
    folderCandidates('Desktop'), folderCandidates('Documents'), folderCandidates('Downloads'),
  );

  const budget = { left: SCAN_LIMIT };
  let starts = null;
  let contains = null;

  for (const base of bases) {
    if (!base || !fs.existsSync(base)) continue;
    for (const hit of scan(base, SCAN_DEPTH, budget)) {
      const name = flat(hit.name);
      const stem = flat(path.basename(hit.name, path.extname(hit.name)));
      if (name === want || stem === want) return hit;              // exact wins outright
      if (!starts && (name.startsWith(want) || stem.startsWith(want))) starts = hit;
      if (!contains && name.includes(want)) contains = hit;
    }
  }

  return starts || contains;
}

module.exports = {
  listOpenWindows,
  describeOpenWindows,
  builtinApp,
  matchSite,
  findPath,
  isExecutable,
  SYSTEM_RE,
  SITES,
  parseMonitor,
  // exported for tests
  pretty,
  NOISE,
};

