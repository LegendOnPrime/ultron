'use strict';

/**
 * Game discovery. Finds what is actually installed rather than relying on a
 * hand-maintained list of launcher scripts.
 *
 * Steam and Epic both keep a plain-text record of installed titles on disk:
 *   Steam  steamapps/appmanifest_<appid>.acf   (VDF)
 *   Epic   ProgramData/Epic/.../Manifests/*.item (JSON)
 *
 * Launching goes through the platform's own URI handler -- steam://rungameid
 * and com.epicgames.launcher://apps -- so nothing here ever builds a command
 * line or touches a shell. A spoken title cannot become an executable path.
 */

const fs = require('fs');
const path = require('path');

const CACHE_TTL_MS = 60_000;

/** Steam entries that are runtimes and tooling, not games. */
const STEAM_BLOCKLIST = new Set([
  '228980',   // Steamworks Common Redistributables
  '228990',   // DirectX / VC redistributables
  '250820',   // SteamVR
  '1070560',  // Steam Linux Runtime
  '1391110',  // Steam Linux Runtime - Soldier
  '1493710',  // Proton Experimental
  '1628350',  // Steam Linux Runtime - Sniper
]);

const NON_GAME_RE = /redistributab|runtime|proton|steamvr|directx|dedicated server|benchmark|soundtrack|\bsdk\b/i;

let cache = null;
let cachedAt = 0;

/* ------------------------------------------------------------ normalising -- */

/** Lowercase alphanumerics only -- "Counter-Strike 2" -> "counterstrike2". */
function flat(text) {
  return String(text == null ? '' : text).toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** Significant words, for token overlap scoring. */
function tokens(text) {
  return String(text == null ? '' : text)
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word && !['the', 'of', 'a', 'and'].includes(word));
}

/**
 * Initialisms for a title, as people actually say them: "Counter-Strike 2" ->
 * "cs2"; "Risk of Rain 2" -> both "rr2" and "ror2", because whether the filler
 * word survives the abbreviation is a coin flip and both are in common use.
 */
function initials(name) {
  const letter = (word) => (/^\d+$/.test(word) ? word : word[0]);
  const significant = tokens(name);
  const every = String(name == null ? '' : name).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

  const forms = new Set();
  for (const parts of [significant, every]) {
    if (parts.length >= 2) forms.add(parts.map(letter).join(''));
  }
  return [...forms];
}

/* ----------------------------------------------------------------- steam -- */

function steamRoots() {
  const candidates = [
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Steam'),
    process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Steam'),
    'C:\\Steam',
  ].filter(Boolean);

  return candidates.filter((dir) => {
    try { return fs.existsSync(path.join(dir, 'steamapps')); } catch (err) { return false; }
  });
}

/**
 * Every library folder Steam knows about. Games are frequently on a second
 * drive, so reading only the install directory finds a fraction of them.
 */
function steamLibraries(root) {
  const libs = [root];
  const vdf = path.join(root, 'steamapps', 'libraryfolders.vdf');

  try {
    const text = fs.readFileSync(vdf, 'utf8');
    const re = /"path"\s+"([^"]+)"/g;
    let match = re.exec(text);
    while (match) {
      libs.push(match[1].replace(/\\\\/g, '\\'));
      match = re.exec(text);
    }
  } catch (err) {
    // No libraryfolders.vdf: the install directory is the only library.
  }

  return [...new Set(libs)];
}

function scanSteam() {
  const games = [];

  for (const root of steamRoots()) {
    for (const lib of steamLibraries(root)) {
      const dir = path.join(lib, 'steamapps');

      let entries;
      try {
        entries = fs.readdirSync(dir).filter((f) => /^appmanifest_\d+\.acf$/i.test(f));
      } catch (err) {
        continue;
      }

      for (const file of entries) {
        let text;
        try {
          text = fs.readFileSync(path.join(dir, file), 'utf8');
        } catch (err) {
          continue;
        }

        const appid = (text.match(/"appid"\s+"(\d+)"/i) || [])[1];
        const name = (text.match(/"name"\s+"([^"]*)"/i) || [])[1];
        if (!appid || !name) continue;
        if (STEAM_BLOCKLIST.has(appid) || NON_GAME_RE.test(name)) continue;

        games.push({
          id: `steam:${appid}`,
          name,
          source: 'steam',
          uri: `steam://rungameid/${appid}`,
        });
      }
    }
  }

  return games;
}

/* ------------------------------------------------------------------ epic -- */

function scanEpic() {
  const dir = path.join(
    process.env.ProgramData || 'C:\\ProgramData',
    'Epic', 'EpicGamesLauncher', 'Data', 'Manifests',
  );

  let entries;
  try {
    entries = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.item'));
  } catch (err) {
    return [];
  }

  const games = [];
  for (const file of entries) {
    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch (err) {
      continue;
    }

    const appName = manifest.AppName;
    const display = manifest.DisplayName || appName;
    if (!appName || NON_GAME_RE.test(display)) continue;

    games.push({
      id: `epic:${appName}`,
      name: display,
      source: 'epic',
      uri: `com.epicgames.launcher://apps/${encodeURIComponent(appName)}?action=launch&silent=true`,
    });
  }

  return games;
}

/* --------------------------------------------------------------- catalog -- */

function scanGames(force = false) {
  const now = Date.now();
  if (!force && cache && now - cachedAt < CACHE_TTL_MS) return cache;

  const seen = new Set();
  const games = [];
  for (const game of [...scanSteam(), ...scanEpic()]) {
    const key = flat(game.name);
    if (!key || seen.has(key)) continue;      // same title on two stores: keep one
    seen.add(key);
    games.push(game);
  }

  games.sort((a, b) => a.name.localeCompare(b.name));
  cache = games;
  cachedAt = now;
  return games;
}

/**
 * Score how well a spoken phrase names a game. Returns 0 for "not this one".
 * Higher is better; the caller takes the best score above a floor.
 */
function score(query, game) {
  const q = flat(query);
  if (q.length < 2) return 0;

  const name = flat(game.name);
  if (!name) return 0;

  if (q === name) return 100;
  if (initials(game.name).includes(q)) return 95;    // "cs2" -> Counter-Strike 2
  if (name.startsWith(q)) return 80 + Math.min(10, q.length);
  if (q.startsWith(name)) return 75;
  if (name.includes(q) && q.length >= 4) return 60 + Math.min(10, q.length);

  // Token overlap catches "rain 2" for "Risk of Rain 2" and word reordering.
  const qWords = tokens(query);
  const nWords = tokens(game.name);
  if (!qWords.length) return 0;
  const hits = qWords.filter((word) => nWords.includes(word)).length;
  if (hits === 0) return 0;
  return Math.round(40 * (hits / qWords.length) * (hits / nWords.length) + 10 * hits);
}

/**
 * Best match for a spoken title, or null. Also reports whether the runner-up
 * was close, so an ambiguous phrase can ask instead of guessing.
 */
function matchGame(query, catalog) {
  const games = catalog || scanGames();
  if (!games.length) return null;

  const ranked = games
    .map((game) => ({ game, points: score(query, game) }))
    .filter((row) => row.points > 0)
    .sort((a, b) => b.points - a.points);

  if (!ranked.length) return null;

  const best = ranked[0];
  if (best.points < 30) return null;

  const runnerUp = ranked[1];
  return {
    ...best.game,
    score: best.points,
    ambiguous: Boolean(runnerUp && best.points - runnerUp.points < 15),
    alternative: runnerUp ? runnerUp.game.name : null,
  };
}

module.exports = { scanGames, matchGame, score, flat, initials };
