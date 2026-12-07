'use strict';

/**
 * Monitor parsing and placement plumbing.
 *
 * The Win32 half cannot be unit-tested without a desktop, so what is tested
 * here is everything around it: that a spoken monitor is understood, that it
 * never eats part of a site name, and that placement failing still opens the
 * page.
 *
 * Run:  node tests/window.test.js
 */

const assert = require('assert');
const system = require('../src/system');
const { withPlacement } = require('../src/window');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    const r = fn();
    if (r && typeof r.then === 'function') {
      return r.then(
        () => { passed += 1; console.log(`  ok   ${name}`); },
        (err) => { failed += 1; console.log(`  FAIL ${name}\n       ${err.message}`); },
      );
    }
    passed += 1;
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed += 1;
    console.log(`  FAIL ${name}\n       ${err.message}`);
  }
  return Promise.resolve();
}

async function main() {
  console.log('parseMonitor:');
  const p = system.parseMonitor;

  await test('digit after "monitor"', () => {
    assert.deepStrictEqual(p('youtube on monitor 2'), { monitor: 2, rest: 'youtube' });
  });
  await test('ordinal word before "screen"', () => {
    assert.deepStrictEqual(p('youtube on my second screen'), { monitor: 2, rest: 'youtube' });
  });
  await test('"display" is a synonym', () => {
    assert.deepStrictEqual(p('github on display 3'), { monitor: 3, rest: 'github' });
  });
  await test('number word', () => {
    assert.strictEqual(p('gmail on monitor two').monitor, 2);
  });
  await test('"the other monitor" means 2', () => {
    assert.strictEqual(p('gmail on the other monitor').monitor, 2);
  });
  await test('multi-word site survives', () => {
    assert.deepStrictEqual(p('stack overflow on monitor 1'),
      { monitor: 1, rest: 'stack overflow' });
  });

  console.log('\nparseMonitor leaves things alone:');
  await test('no clause -> unchanged', () => {
    assert.deepStrictEqual(p('youtube'), { monitor: null, rest: 'youtube' });
  });
  await test('unknown size word is not a monitor', () => {
    assert.deepStrictEqual(p('youtube on the big monitor'),
      { monitor: null, rest: 'youtube on the big monitor' });
  });
  await test('out-of-range number is refused, phrase kept whole', () => {
    assert.deepStrictEqual(p('youtube on monitor 9'),
      { monitor: null, rest: 'youtube on monitor 9' });
  });
  await test('mid-phrase mention is not a trailing clause', () => {
    assert.strictEqual(p('monitor settings').monitor, null);
  });
  await test('empty input is safe', () => {
    assert.deepStrictEqual(p(''), { monitor: null, rest: '' });
  });
  await test('null input is safe', () => {
    assert.deepStrictEqual(p(null), { monitor: null, rest: '' });
  });

  console.log('\nmatchSite carries it:');
  await test('known site + monitor', () => {
    const s = system.matchSite('youtube on monitor 2');
    assert.strictEqual(s.url, 'https://www.youtube.com');
    assert.strictEqual(s.monitor, 2);
    assert.strictEqual(s.name, 'youtube');
  });
  await test('no monitor -> no monitor key', () => {
    const s = system.matchSite('youtube');
    assert.strictEqual(s.url, 'https://www.youtube.com');
    assert.ok(!('monitor' in s), 'must not invent a monitor');
  });
  await test('bare domain + monitor', () => {
    const s = system.matchSite('example.com on my second screen');
    assert.strictEqual(s.url, 'https://example.com');
    assert.strictEqual(s.monitor, 2);
  });
  await test('spoken domain + monitor', () => {
    const s = system.matchSite('reddit dot com on monitor 1');
    assert.strictEqual(s.url, 'https://reddit.com');
    assert.strictEqual(s.monitor, 1);
  });
  await test('a monitor clause alone is not a site', () => {
    assert.strictEqual(system.matchSite('on monitor 2'), null);
  });
  await test('unknown word is still refused', () => {
    assert.strictEqual(system.matchSite('flibbertigibbet on monitor 2'), null);
  });

  console.log('\nwithPlacement never costs the page:');
  await test('no monitor -> opens, reports not placed', async () => {
    let opened = false;
    const r = await withPlacement({}, async () => { opened = true; return { ok: true }; });
    assert.strictEqual(opened, true);
    assert.strictEqual(r.opened, true);
    assert.strictEqual(r.placed, false);
  });
  await test('unusable python -> still opens', async () => {
    const prev = process.env.ULTRON_PYTHON;
    process.env.ULTRON_PYTHON = 'definitely-not-a-real-python-binary';
    try {
      let opened = false;
      const r = await withPlacement({ monitor: 2 },
        async () => { opened = true; return { ok: true }; });
      assert.strictEqual(opened, true, 'the page must open even with no placer');
      assert.strictEqual(r.opened, true);
      assert.strictEqual(r.placed, false);
    } finally {
      if (prev === undefined) delete process.env.ULTRON_PYTHON;
      else process.env.ULTRON_PYTHON = prev;
    }
  });
  await test('open() throwing is reported, not swallowed as success', async () => {
    const r = await withPlacement({}, async () => { throw new Error('nope'); });
    assert.strictEqual(r.opened, false);
  });
  await test('open() returning {ok:false} counts as failure', async () => {
    const r = await withPlacement({}, async () => ({ ok: false }));
    assert.strictEqual(r.opened, false);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main();
