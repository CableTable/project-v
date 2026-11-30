import test from 'node:test';
import assert from 'node:assert/strict';
import { watchScale } from './web/scale-watch.js';

test('watchScale calls back once per new screen scale and watches the new one (lowV4)', (t) => {
  const watched = [];
  globalThis.devicePixelRatio = 1;
  globalThis.matchMedia = (query) => ({ addEventListener: (type, run, options) => watched.push({ query, type, run, options }) });
  t.after(() => { delete globalThis.devicePixelRatio; delete globalThis.matchMedia; });
  const calls = [];
  watchScale((...args) => calls.push(args));
  assert.equal(calls.length, 0);
  for (const [n, scale] of [2, 1.5].entries()) {
    globalThis.devicePixelRatio = scale;
    watched[n].run({ type: 'change' }); // the event is not passed on: a callback with an optional argument must not get it
    assert.deepEqual(calls.at(-1), []);
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(watched.map(({ query, type, options }) => [query, type, options.once]),
    [['(resolution: 1dppx)', 'change', true], ['(resolution: 2dppx)', 'change', true], ['(resolution: 1.5dppx)', 'change', true]]);
});
