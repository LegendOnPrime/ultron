'use strict';

/**
 * Short answers must reach whatever is waiting for them.
 *
 * "yes" is three characters and carries no wake word, so it hit BOTH filters
 * in handle(): the wake-word guard, and then the noise floor at
 * MIN_OPEN_CHARS = 6. A Claude Code permission request therefore sat on the
 * gate until it timed out into a denial, and nothing anywhere said why.
 *
 * These tests exist because the whole voice-approval feature is worthless if
 * the word "yes" cannot get through.
 *
 * Run:  node tests/answer.test.js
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

/** A coder stub that reports a permission waiting and records the answer. */
function coderStub(hasPending) {
  const answers = [];
  return {
    answers,
    hasPending: () => hasPending,
    answer: (ok, reason) => answers.push({ ok, reason }),
    isBusy: () => false,
    status: () => ({ sessions: [] }),
  };
}

function brainWith(coder, mode) {
  return createBrain({
    mode: mode || 'wake',            // wake mode = the strict case
    coder,
    listApps: () => [],
    listGames: () => [],
    listWindows: () => Promise.resolve([]),
    cwd: process.cwd(),
  });
}

async function main() {
  console.log('a waiting permission accepts a bare answer:');

  await test('"yes" reaches the coder gate without a wake word', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('yes');
    assert.ok(!out.ignored, `must not be ignored (reason: ${out.reason})`);
    assert.strictEqual(coder.answers.length, 1, 'the gate never got an answer');
    assert.strictEqual(coder.answers[0].ok, true);
  });

  await test('"no" reaches it too', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('no');
    assert.ok(!out.ignored, `must not be ignored (reason: ${out.reason})`);
    assert.strictEqual(coder.answers.length, 1);
    assert.strictEqual(coder.answers[0].ok, false);
  });

  await test('"yep" — under the 6-char noise floor — still lands', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('yep');
    assert.ok(!out.ignored, `must not be ignored (reason: ${out.reason})`);
    assert.strictEqual(coder.answers[0].ok, true);
  });

  // "yeah" / "okay" / "ok" are in YES_RE *and* in HALLUCINATION_RE -- whisper
  // emits them into silence, and they are also how people actually say yes.
  await test('"yeah" lands, despite being a known hallucination word', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('yeah');
    assert.ok(!out.ignored, `must not be ignored (reason: ${out.reason})`);
    assert.strictEqual(coder.answers[0].ok, true);
  });

  /* "okay" is deliberately NOT consent, and this test pins that.
     It is one of the strings whisper emits into silence, which is why it sits
     in HALLUCINATION_RE. Adding it to YES_RE would mean an empty room could
     approve a file write. "yeah" is different only because a person saying it
     is unambiguous and it is already in YES_RE. If a future change makes
     "okay" approve, this test should fail loudly. */
  await test('"okay" does NOT approve — silence must not consent', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('okay');
    assert.ok(out.ignored, '"okay" must not reach the gate as consent');
    assert.strictEqual(coder.answers.length, 0, 'a filler word may not approve');
  });

  // The other half of the bargain: a hallucination must NOT be able to answer
  // a permission prompt the user never even heard.
  await test('"hmm" is still filtered and cannot answer for the user', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('hmm');
    assert.ok(out.ignored, 'a non-answer must not reach the gate');
    assert.strictEqual(coder.answers.length, 0, 'nothing may answer for the user');
  });

  await test('a hallucinated "thank you" cannot answer either', async () => {
    const coder = coderStub(true);
    const out = await brainWith(coder).handle('thank you');
    assert.ok(out.ignored, 'whisper silence-filler must not reach the gate');
    assert.strictEqual(coder.answers.length, 0);
  });

  console.log('\nwith nothing waiting, the filters still hold:');

  await test('a bare short word is still ignored in wake mode', async () => {
    const coder = coderStub(false);
    const out = await brainWith(coder).handle('yes');
    assert.ok(out.ignored, 'without a pending answer this must not route');
  });

  await test('room noise is still dropped', async () => {
    const coder = coderStub(false);
    const out = await brainWith(coder).handle('huh');
    assert.ok(out.ignored, 'short unaddressed speech must stay filtered');
  });

  await test('thanks-for-watching hallucination is still dropped', async () => {
    const coder = coderStub(false);
    const out = await brainWith(coder, 'open').handle('thanks for watching');
    assert.ok(out.ignored, 'whisper hallucinations must stay filtered');
  });

  await test('a real addressed sentence still routes', async () => {
    const coder = coderStub(false);
    const out = await brainWith(coder).handle('Ultron what is open');
    assert.ok(!out.ignored, `an addressed sentence must route (${out.reason})`);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
