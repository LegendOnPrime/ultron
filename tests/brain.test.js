'use strict';

/**
 * Routing and safety tests for the brain. Run: node tests/brain.test.js
 *
 * The act and talk lanes are stubbed out -- what matters here is which lane an
 * utterance reaches and whether consent is ever granted by accident.
 */

const assert = require('assert');
const { createBrain, addressed, DESTRUCTIVE_RE, ACT_RE } = require('../src/brain');
const tts = require('../src/tts');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n         ${err.message}`);
  }
}

/** A brain whose side effects are all recorded instead of performed. */
/** A fixed catalog, so these tests do not depend on what is installed today. */
const CATALOG = [
  { id: 'steam:1172470', name: 'Apex Legends', source: 'steam', uri: 'steam://rungameid/1172470' },
  { id: 'steam:730', name: 'Counter-Strike 2', source: 'steam', uri: 'steam://rungameid/730' },
  { id: 'epic:Fortnite', name: 'Fortnite', source: 'epic', uri: 'com.epicgames.launcher://apps/Fortnite?action=launch&silent=true' },
];

/** A fixed process table, so these tests do not depend on what is running. */
const WINDOWS = [
  { name: 'chrome', title: 'ULTRON - Google Chrome', pid: 1 },
  { name: 'chrome', title: 'docs - Google Chrome', pid: 2 },
  { name: 'code', title: 'brain.js - Visual Studio Code', pid: 3 },
  { name: 'obsidian', title: 'Claude - Obsidian', pid: 4 },
];

/** A fixed disk, likewise. */
const FILES = {
  downloads: { path: 'C:\\Users\\test\\Downloads', name: 'Downloads', dir: true },
  'notes.md': { path: 'C:\\Users\\test\\Documents\\notes.md', name: 'notes.md', dir: false },
  installer: { path: 'C:\\Users\\test\\Downloads\\installer.exe', name: 'installer.exe', dir: false },
};

function harness(mode) {
  const calls = { launched: [], games: [], hud: [], modes: [], opened: [], builtins: [], sites: [], claude: [] };
  const brain = createBrain({
    mode: mode || 'open',
    onMode: (m) => calls.modes.push(m),
    launchApp: (id) => { calls.launched.push(id); return Promise.resolve({ ok: true }); },
    launchGame: (game) => { calls.games.push(game.name); return Promise.resolve({ ok: true }); },
    listApps: () => ['spotify', 'obsidian'],
    listGames: () => CATALOG,
    hudCommand: (cmd) => { calls.hud.push(cmd); },
    listWindows: () => Promise.resolve(WINDOWS),
    findPath: (query) => FILES[String(query).toLowerCase()] || null,
    openTarget: (hit) => { calls.opened.push(hit.name); return Promise.resolve({ ok: true }); },
    runBuiltin: (app) => { calls.builtins.push(app.name); return Promise.resolve({ ok: true }); },
    openSite: (s) => { calls.sites.push(s.url); return Promise.resolve({ ok: true }); },
    coder: {
      hasPending: () => false,
      ask: (t) => { calls.claude.push(t); return { ok: true }; },
      list: () => [], setWorkMode: () => 10, endWorkMode() {}, focusOn: () => null,
      createProject: async (n) => ({ name: n }),
    },
    directives: () => '',
    cwd: process.cwd(),
  });
  return { brain, calls };
}

async function main() {
  console.log('\nwake word (strict mode -- a game has the mic)');
  await test('bare command without the wake word is ignored', async () => {
    const { brain, calls } = harness('wake');
    const out = await brain.handle('launch apex');
    assert.strictEqual(out.ignored, true);
    assert.strictEqual(calls.games.length, 0, 'must not act on unaddressed speech');
  });

  await test('a teammate callout is not a command', async () => {
    const { brain, calls } = harness('wake');
    for (const line of ['pushing left', 'he is one shot', 'open the door', 'run it back']) {
      const out = await brain.handle(line);
      assert.strictEqual(out.ignored, true, `overheard: ${line}`);
    }
    assert.strictEqual(calls.games.length + calls.launched.length, 0);
  });

  console.log('\nconversation mode (the default)');
  await test('no wake word needed', async () => {
    const { brain, calls } = harness('open');
    await brain.handle('launch apex');
    assert.deepStrictEqual(calls.games, ['Apex Legends']);
  });

  await test('"Ultron" alone opens the mic and says NOTHING', async () => {
    // The bug this replaces: it announced "Listening." out loud, straight over
    // the sentence the user had paused in the middle of.
    const { brain } = harness('wake');
    const out = await brain.handle('Ultron');
    assert.strictEqual(out.say, '', 'must not speak over the user');
    assert.strictEqual(out.listening, true);
  });

  await test('the sentence after a pause needs no wake word', async () => {
    const { brain, calls } = harness('wake');
    await brain.handle('Ultron');            // "Ultron..." <pause>
    await brain.handle('launch fortnite');   // "...launch fortnite"
    assert.deepStrictEqual(calls.games, ['Fortnite'], 'follow-up must be heard');
  });

  await test('follow-ups keep working without repeating the name', async () => {
    const { brain, calls } = harness('wake');
    await brain.handle('Ultron launch apex');
    await brain.handle('recenter');
    await brain.handle('go silent');
    assert.deepStrictEqual(calls.hud, ['recenter', 'silent-on']);
  });

  await test('whisper hallucinations on silence are discarded', async () => {
    const { brain } = harness('open');
    for (const junk of ['Thank you.', 'Thanks for watching!', 'you', 'Bye.', '.', 'um', 'Okay.']) {
      const out = await brain.handle(junk);
      assert.strictEqual(out.ignored, true, `routed junk: ${junk}`);
    }
  });

  await test('mode can be switched by voice', async () => {
    const { brain, calls } = harness('open');
    await brain.handle('Ultron wake word mode');
    assert.strictEqual(brain.getMode(), 'wake');
    assert.deepStrictEqual(calls.modes, ['wake']);
    const out = await brain.handle('launch apex');
    assert.strictEqual(out.ignored, true, 'strict mode must now apply');
  });

  await test('"ultron" and "hey ultron" both address it', () => {
    assert.strictEqual(addressed('Ultron, launch apex'), 'launch apex');
    assert.strictEqual(addressed('Hey Ultron launch apex'), 'launch apex');
    assert.strictEqual(addressed('okay ultron: launch apex'), 'launch apex');
    assert.strictEqual(addressed('please launch apex'), null);
  });

  await test('a word merely containing "ultron" does not wake it', () => {
    assert.strictEqual(addressed('ultronary run just now'), null);
  });

  console.log('\nreflex lane -- games');
  await test('launches an installed game by short name', async () => {
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron launch apex');
    assert.strictEqual(out.lane, 'reflex');
    assert.strictEqual(out.action, 'launch-game');
    assert.deepStrictEqual(calls.games, ['Apex Legends']);
  });

  await test('"play fortnite" reaches the Epic title', async () => {
    const { brain, calls } = harness();
    await brain.handle('Hey Ultron play fortnite');
    assert.deepStrictEqual(calls.games, ['Fortnite']);
  });

  await test('an initialism resolves', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron launch cs2');
    assert.deepStrictEqual(calls.games, ['Counter-Strike 2']);
  });

  await test('an uninstalled game is refused, not improvised', async () => {
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron launch minecraft');
    assert.match(out.say, /can't find minecraft/i);
    assert.strictEqual(calls.games.length, 0);
    assert.strictEqual(calls.launched.length, 0);
    assert.notStrictEqual(out.lane, 'act', 'must not hand an unknown title to an agent');
  });

  await test('non-game launchers still work', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron open spotify');
    assert.deepStrictEqual(calls.launched, ['spotify']);
  });

  await test('hud commands route locally', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron recenter');
    await brain.handle('Ultron go silent');
    assert.deepStrictEqual(calls.hud, ['recenter', 'silent-on']);
  });

  console.log('\nsystem lane -- what is actually running');
  await test('"what applications do I have open" is answered from the process table', async () => {
    // The bug this replaces: this reached the local model, which had no machine
    // access and told the user to go look at their own taskbar.
    const { brain } = harness();
    const out = await brain.handle('Ultron what applications do I have open on my PC right now');
    assert.strictEqual(out.lane, 'system', 'must not reach a model');
    assert.match(out.say, /Chrome/);
    assert.match(out.say, /VS Code/);
    assert.match(out.say, /Obsidian/);
  });

  await test('the same question, asked several ways', async () => {
    const { brain } = harness();
    for (const phrase of [
      "what's running right now",
      'tell me what programs are open',
      'list my open windows',
      "can't you check the task manager and tell me",
      'how many windows do I have open',
    ]) {
      const out = await brain.handle(phrase);
      assert.strictEqual(out.lane, 'system', `missed: ${phrase}`);
    }
  });

  await test('duplicate windows collapse to one application', async () => {
    const { brain } = harness();
    const out = await brain.handle('what apps are open');
    assert.match(out.say, /4 windows open across 3 apps/, out.say);
    assert.strictEqual((out.say.match(/Chrome/g) || []).length, 1, 'Chrome twice is still Chrome');
  });

  await test('a launch command is never mistaken for a question', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron open spotify');
    await brain.handle('Ultron launch apex');
    assert.deepStrictEqual(calls.launched, ['spotify']);
    assert.deepStrictEqual(calls.games, ['Apex Legends']);
  });

  await test('a failure reports the failure instead of inventing a list', async () => {
    const { brain } = harness();
    const out = await brain.handle('what is open');
    assert.strictEqual(out.lane, 'system');
    const broken = createBrain({
      listWindows: () => Promise.reject(new Error('powershell missing')),
      listGames: () => CATALOG, listApps: () => [], cwd: process.cwd(),
    });
    const bad = await broken.handle('what is open');
    assert.strictEqual(bad.ok, false);
    assert.match(bad.say, /powershell missing/);
    assert.ok(out.say.length > 0);
  });

  console.log('\nopening files and folders');
  await test('"open my downloads" opens the folder', async () => {
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron open my downloads');
    assert.strictEqual(out.action, 'open-path');
    assert.deepStrictEqual(calls.opened, ['Downloads']);
  });

  await test('a named file opens', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron open notes.md');
    assert.deepStrictEqual(calls.opened, ['notes.md']);
  });

  await test('an executable is refused, not double-clicked', async () => {
    // "open the installer" is one misheard word away from running an unknown
    // .exe, so the open path stops at anything that executes.
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron open installer');
    assert.strictEqual(calls.opened.length, 0, 'must not run a program by mistake');
    assert.match(out.say, /program, not a document/i);
  });

  await test('"play" and "launch" never reach the filesystem', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron play notes.md');
    await brain.handle('Ultron launch downloads');
    assert.strictEqual(calls.opened.length, 0, 'those verbs mean a program');
  });

  await test('a windows app launches from the allowlist', async () => {
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron open notepad');
    assert.strictEqual(out.action, 'launch-builtin');
    assert.deepStrictEqual(calls.builtins, ['Notepad']);
  });

  console.log('\nwebsites');
  await test('"can you open YouTube?" opens the site, not a folder', async () => {
    // Two bugs in one sentence, both seen live: the polite prefix defeated the
    // verb matcher, and the trailing "?" survived into the lookup so the fuzzy
    // file search answered it with a folder called "Insta Youtube Nad tiktok".
    const { brain, calls } = harness();
    const out = await brain.handle('Ultron, can you open YouTube?');
    assert.strictEqual(out.action, 'open-site', `got ${out.action}: ${out.say}`);
    assert.deepStrictEqual(calls.sites, ['https://www.youtube.com']);
  });

  await test('politeness never changes the lane', async () => {
    for (const phrase of [
      'open google', 'can you open google', 'could you please open google',
      'i want you to open google', 'please open google', 'okay, open google',
    ]) {
      const { brain, calls } = harness();
      await brain.handle(phrase);
      assert.deepStrictEqual(calls.sites, ['https://www.google.com'], `failed: ${phrase}`);
    }
  });

  await test('a spoken domain works', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron open reddit dot com');
    assert.deepStrictEqual(calls.sites, ['https://reddit.com']);
  });

  await test('an unknown word is never turned into a URL', async () => {
    // "open <anything>" must not become "visit a domain I invented".
    const { brain, calls } = harness();
    await brain.handle('Ultron open blorptron');
    assert.strictEqual(calls.sites.length, 0);
  });

  await test('installed apps still beat the web player', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron open spotify');           // spotify is in listApps
    assert.deepStrictEqual(calls.launched, ['spotify']);
    assert.strictEqual(calls.sites.length, 0);
  });

  console.log('\nnavigation');
  await test('"go to X" navigates; it does not switch Claude sessions', async () => {
    // Heard live: "go to the videos folder in my files" answered
    // "no session called videos folder in my files" -- the session switcher
    // had claimed the verb.
    const { brain, calls } = harness();
    await brain.handle('Ultron go to the downloads');
    assert.deepStrictEqual(calls.opened, ['Downloads']);
  });

  await test('a location tail is not part of the name', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron go to the downloads folder in my files');
    assert.deepStrictEqual(calls.opened, ['Downloads'], 'should strip "folder in my files"');
  });

  await test('switching only claims the words when the session exists', async () => {
    // With no matching session it must fall through, not answer with an error.
    const { brain } = harness();
    const out = await brain.handle('Ultron switch to the trading bot');
    assert.notStrictEqual(out.lane, 'coder', `claimed it anyway: ${out.say}`);
  });

  console.log('\ntalking to Claude Code');
  await test('the instruction need not start the sentence', async () => {
    // Heard live: "No, no, no. Tell Claude to open YouTube." -- the old regex
    // was anchored to the start and never matched.
    const { brain, calls } = harness();
    await brain.handle('Ultron, No, no, no. Tell Claude to open YouTube.');
    assert.strictEqual(calls.claude.length, 1, 'should have reached the coder lane');
  });

  await test('whisper mishearings of "Claude Code" still route', async () => {
    for (const heard of ['tell clodco to open youtube', 'ask cloud code to run the tests',
      'tell clode to check the logs', 'have claude code fix the build']) {
      const { brain, calls } = harness();
      await brain.handle(`Ultron ${heard}`);
      assert.strictEqual(calls.claude.length, 1, `missed: ${heard}`);
    }
  });

  console.log('\nconfirmation gate');
  await test('destructive phrasing is held for confirmation, not run', async () => {
    const { brain } = harness();
    const out = await brain.handle('Ultron delete my old project files');
    assert.strictEqual(out.needsConfirm, true);
    assert.strictEqual(brain.hasPending(), true);
    assert.match(out.say, /delete my old project files/, 'must read back what it heard');
  });

  await test('"no" cancels and clears the pending job', async () => {
    const { brain } = harness();
    await brain.handle('Ultron remove the build folder');
    const out = await brain.handle('Ultron no');
    assert.match(out.say, /Cancelled/);
    assert.strictEqual(brain.hasPending(), false);
  });

  await test('an unrelated reply is NOT taken as consent', async () => {
    const { brain, calls } = harness();
    await brain.handle('Ultron delete the cache');
    // The classic bug: anything-not-"no" counted as yes.
    const out = await brain.handle('Ultron launch apex');
    assert.strictEqual(brain.hasPending(), false, 'pending must be dropped');
    assert.deepStrictEqual(calls.games, ['Apex Legends'], 'must run the NEW request');
    assert.notStrictEqual(out.lane, 'act', 'must not have executed the destructive job');
  });

  await test('a stale confirmation expires instead of firing', async () => {
    const { brain } = harness();
    await brain.handle('Ultron delete the cache');
    // Reach in and age the pending job past its TTL.
    const out = await (async () => {
      const clock = Date.now;
      Date.now = () => clock() + 120_000;
      try { return await brain.handle('Ultron yes'); } finally { Date.now = clock; }
    })();
    assert.match(out.say, /expired/i);
  });

  console.log('\nclassifiers');
  await test('destructive verbs are caught', () => {
    for (const phrase of ['delete the repo', 'rm the folder', 'force push to main',
      'reset my branch', 'uninstall python', 'publish the package']) {
      assert.ok(DESTRUCTIVE_RE.test(phrase), `missed: ${phrase}`);
    }
  });

  await test('a filename routes to the act lane, not to chat', () => {
    // Regression: "read package.json" reached the talk lane, and the local
    // model answered about a file it had never opened.
    for (const phrase of ['read package.json and tell me the version',
      'what is in main.js', 'check styles.css', 'open my notes']) {
      assert.ok(ACT_RE.test(phrase), `should escalate: ${phrase}`);
    }
  });

  await test('ordinary chat is not flagged destructive', () => {
    for (const phrase of ['what is the weather', 'tell me a joke',
      'how many notes do I have', 'who won the game']) {
      assert.ok(!DESTRUCTIVE_RE.test(phrase), `false positive: ${phrase}`);
      assert.ok(!ACT_RE.test(phrase), `false escalation: ${phrase}`);
    }
  });

  console.log('\ntts');
  await test('sapi is available', async () => {
    const out = await tts.probe();
    assert.ok(out.ok, `no usable voice: ${out.error || 'none installed'}`);
    console.log(`       (${out.voices} voice(s) installed)`);
  });

  await test('shell metacharacters in speech are data, not code', async () => {
    // Kept across the SAPI -> Kokoro move, and it means something different now:
    // the old path base64-encoded this text because it was an argument to
    // PowerShell, whereas the sidecar receives it as JSON and no shell is
    // involved at all. The invariant is the one worth guarding either way --
    // hostile text must be spoken, never executed -- so the test outlives the
    // engine that motivated it.
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const marker = path.join(os.tmpdir(), `ultron-tts-injection-${Date.now()}.txt`);
    const evil = `hi'; New-Item -Path '${marker}' -ItemType File; $x='`;

    const out = await tts.speak(evil, { rate: 10 });
    assert.strictEqual(fs.existsSync(marker), false, 'INJECTION: powershell executed the text');
    assert.ok(out.ok, `speech failed: ${out.error}`);
  });

  console.log(`\n${passed} passed, ${failed} failed\n`);
  process.exit(failed ? 1 : 0);
}

main();

