'use strict';

/**
 * Strict mode — a game owns the microphone.
 *
 * Wake-word mode alone was NOT enough. Every routed utterance extended
 * openUntil by FOLLOWUP_MS (40s), so a single "Ultron, launch apex" left the
 * mic open to 40 seconds of unaddressed speech. Mid-match that is team
 * callouts, routed as commands.
 *
 * These tests pin the property that matters: while a game is running, an
 * utterance without the wake word must NEVER route, no matter what was said
 * immediately before it.
 *
 * Run:  node tests/strict.test.js
 */

const assert = require('assert');
const { createBrain } = require('../src/brain');

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
}

function makeBrain() {
  return createBrain({
    mode: 'open',
    listApps: () => [],
    listGames: () => [],
    listWindows: () => Promise.resolve([]),
    cwd: process.cwd(),
  });
}

async function main() {
  console.log('the leak this exists to close:');

  await test('without strict, chatter routes after an addressed command', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    await brain.handle('Ultron what is open');
    // 40s follow-up window is now open.
    const after = await brain.handle('push left they are pushing left');
    assert.ok(!after.ignored,
      'baseline: wake mode alone lets the next sentence through — this is the leak');
  });

  await test('WITH strict, the same chatter is ignored', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    brain.setStrict(true);
    await brain.handle('Ultron what is open');
    const after = await brain.handle('push left they are pushing left');
    assert.ok(after.ignored, 'team callouts must not route during a game');
    assert.strictEqual(after.reason, 'no wake word');
  });

  console.log('\nstrict still lets the user drive:');

  await test('an addressed command still works', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    brain.setStrict(true);
    const out = await brain.handle('Ultron what is open');
    assert.ok(!out.ignored, `an addressed command must route (${out.reason})`);
  });

  await test('every command needs the wake word, not just the first', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    brain.setStrict(true);
    const first = await brain.handle('Ultron what is open');
    assert.ok(!first.ignored);
    const second = await brain.handle('Ultron what is open');
    assert.ok(!second.ignored, 'a second addressed command must also route');
    const third = await brain.handle('what is open');
    assert.ok(third.ignored, 'and an unaddressed one between them must not');
  });

  await test('a bare "Ultron" does not open the window in strict mode', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    brain.setStrict(true);
    const woke = await brain.handle('Ultron');
    assert.ok(!woke.ignored, 'the wake word itself is still heard');
    const follow = await brain.handle('what is open');
    assert.ok(follow.ignored, 'but it must not open a follow-up window');
  });

  console.log('\nleaving the game restores conversation:');

  await test('clearing strict re-opens the follow-up window', async () => {
    const brain = makeBrain();
    brain.setMode('wake');
    brain.setStrict(true);
    await brain.handle('Ultron what is open');
    assert.ok((await brain.handle('what is open')).ignored, 'still strict');

    brain.setStrict(false);
    brain.setMode('open');
    const after = await brain.handle('what is open');
    assert.ok(!after.ignored, 'conversation mode must work again after the game');
  });

  await test('isStrict reports the flag', async () => {
    const brain = makeBrain();
    assert.strictEqual(brain.isStrict(), false);
    brain.setStrict(true);
    assert.strictEqual(brain.isStrict(), true);
    brain.setStrict(false);
    assert.strictEqual(brain.isStrict(), false);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
