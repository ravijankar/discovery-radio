import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createPoller } from '../shared/now-playing.js';

const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };
let doc;
beforeEach(() => {
  doc = Object.assign(new EventTarget(), { hidden: false });
  mock.timers.enable({ apis: ['setTimeout'] });
});
afterEach(() => mock.timers.reset());

test('polls on start and every interval', async () => {
  let n = 0;
  const p = createPoller({ fetchNow: async () => ++n, onData: () => {}, everyMs: 5000, doc });
  p.start(); await flush();
  assert.equal(n, 1);
  mock.timers.tick(5000); await flush();
  mock.timers.tick(5000); await flush();
  assert.equal(n, 3);
  p.stop();
  mock.timers.tick(20000); await flush();
  assert.equal(n, 3);
});

test('backs off after failures and recovers', async () => {
  let n = 0, fail = true;
  const p = createPoller({ fetchNow: async () => { n++; if (fail) throw new Error('down'); }, onData: () => {}, everyMs: 1000, maxBackoffMs: 8000, doc });
  p.start(); await flush();                   // fail 1 → next in 2 s
  mock.timers.tick(1999); await flush(); assert.equal(n, 1);
  mock.timers.tick(1); await flush();         // fail 2 → next in 4 s
  assert.equal(n, 2);
  mock.timers.tick(4000); await flush();      // fail 3 → 8 s (cap)
  assert.equal(n, 3);
  fail = false;
  mock.timers.tick(8000); await flush();      // success → back to 1 s
  assert.equal(n, 4);
  mock.timers.tick(1000); await flush();
  assert.equal(n, 5);
  p.stop();
});

test('pauses while hidden and polls once on return', async () => {
  let n = 0;
  const p = createPoller({ fetchNow: async () => ++n, onData: () => {}, everyMs: 1000, doc });
  p.start(); await flush();
  doc.hidden = true; doc.dispatchEvent(new Event('visibilitychange'));
  mock.timers.tick(10000); await flush();
  assert.equal(n, 1, 'hiding cancels the scheduled poll');
  doc.hidden = false; doc.dispatchEvent(new Event('visibilitychange')); await flush();
  assert.equal(n, 2, 'polls at once on return');
  mock.timers.tick(1000); await flush();
  assert.equal(n, 3, 'then resumes its interval');
  p.stop();
});
