// StreamPlayer with a fake <audio> element and mocked timers.   node --test tests/
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { StreamPlayer } from '../shared/player-core.js';

// A stand-in <audio>: the test decides when it plays, fails or stalls.
class FakeAudio extends EventTarget {
  static all = [];
  static nextPlayResult = null;
  constructor() {
    super();
    Object.assign(this, { src: '', volume: 1, currentTime: 0, paused: true, readyState: 0, networkState: 0, error: null, preload: '' });
    this.playResult = FakeAudio.nextPlayResult || Promise.resolve();
    FakeAudio.nextPlayResult = null;
    FakeAudio.all.push(this);
  }
  play() { this.paused = false; return this.playResult; }
  pause() { this.paused = true; }
  load() {}
  removeAttribute(name) { if (name === 'src') this.src = ''; }
  fire(type) {
    if (type === 'playing') this.readyState = 4;
    if (type === 'error') this.error = { code: 2 };
    this.dispatchEvent(new Event(type));
  }
}
const latest = () => FakeAudio.all.at(-1);

let reports, states, player;
const make = (opts = {}) => {
  reports = []; states = [];
  player = new StreamPlayer({ streams: ['https://a.test/live.mp3?token=secret'], createAudio: () => new FakeAudio(),
    report: r => reports.push(r), ...opts });
  player.addEventListener('state', e => states.push(e.detail.state));
  return player;
};
const flush = () => new Promise(r => setImmediate(r));   // let play() promise handlers run

beforeEach(() => { FakeAudio.all = []; mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: 1_000_000 }); });
afterEach(() => { player?.stop(); mock.timers.reset(); });

test('locks on playing and reports the attempt without the token', () => {
  make().start();
  assert.equal(player.state, 'connecting');
  mock.timers.tick(800);
  latest().fire('playing');
  assert.equal(player.state, 'playing');
  for (let t = 1; t <= 30; t++) { latest().currentTime = t; mock.timers.tick(1000); }   // steady play
  player.stop();
  assert.deepEqual(states, ['connecting', 'playing', 'idle']);
  assert.equal(reports.length, 1);
  const r = reports[0];
  assert.equal(r.outcome, 'stopped');
  assert.equal(r.source, 'a.test/live.mp3');
  assert.equal(r.connectMs, 800);
  assert.equal(r.playedMs, 30_000);
  assert.ok(r.events.some(e => e.e === 'playing'));
});

test('a single source is retried with backoff before FAULT', () => {
  make({ retryDelays: [2000, 5000], connectTimeoutMs: 12000 }).start();
  mock.timers.tick(12000);                     // try 1 times out
  assert.equal(FakeAudio.all.length, 1);
  mock.timers.tick(2000);                      // retry after 2 s
  assert.equal(FakeAudio.all.length, 2);
  latest().fire('error');                      // try 2 fails fast
  mock.timers.tick(4999);
  assert.equal(FakeAudio.all.length, 2);
  mock.timers.tick(1);                         // retry after 5 s
  assert.equal(FakeAudio.all.length, 3);
  assert.equal(player.state, 'connecting');
  mock.timers.tick(12000);                     // try 3 times out: no retries left
  assert.equal(player.state, 'fault');
  assert.deepEqual(reports.map(r => [r.outcome, r.try]), [['timeout', 1], ['error', 2], ['timeout', 3]]);
});

test('a retry that connects plays normally', () => {
  make().start();
  latest().fire('error');
  mock.timers.tick(2000);
  latest().fire('playing');
  assert.equal(player.state, 'playing');
  assert.deepEqual(states, ['connecting', 'playing']);
});

test('falls through to the next source after its retries', () => {
  make({ streams: ['https://a.test/1.mp3', 'https://b.test/2.mp3'], retryDelays: [1000] }).start();
  latest().fire('error'); mock.timers.tick(1000);
  latest().fire('error');
  assert.match(latest().src, /b\.test/);
  latest().fire('playing');
  assert.equal(player.state, 'playing');
});

test('stale callbacks from a torn-down element are ignored', async () => {
  let reject;
  FakeAudio.nextPlayResult = new Promise((_, r) => { reject = r; });
  make().start();
  const first = latest();
  const logs = [];
  player.addEventListener('log', e => logs.push(e.detail.msg));
  first.fire('error');                         // move on; first is now stale
  mock.timers.tick(1000);                      // halfway through the 2 s retry wait
  reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
  first.fire('error');
  await flush();
  assert.equal(reports.length, 1, 'only the first failure counted');
  assert.ok(!logs.some(m => m.includes('REJECTED')), 'stale rejection ignored');
  mock.timers.tick(1000);
  assert.equal(FakeAudio.all.length, 2, 'retry not pushed back by the stale failure');
});

test('stall after lock reconnects; budget of 3, refilled by steady play', () => {
  make({ stallTimeoutMs: 15000, watchdogEveryMs: 5000, maxReconnects: 3, stablePlayMs: 60000 }).start();
  const lockAndStall = () => {
    latest().fire('playing');
    mock.timers.tick(25000);                   // no currentTime progress
  };
  lockAndStall(); assert.equal(player.state, 'reconnecting');   // reconnect 1: a fresh try
  lockAndStall(); lockAndStall();              // reconnects 2 and 3
  lockAndStall();                              // limit reached
  assert.equal(player.state, 'fault');
  assert.equal(reports.filter(r => r.outcome === 'stall').length, 4);
});

test('steady play refills the reconnect budget', () => {
  make({ maxReconnects: 1, stablePlayMs: 60000 }).start();
  latest().fire('playing'); latest().fire('error');          // uses the only reconnect
  latest().fire('playing');
  for (let t = 0; t < 70; t++) { latest().currentTime = t; mock.timers.tick(1000); }
  latest().fire('error');                                     // budget refilled: reconnects again
  assert.notEqual(player.state, 'fault');
});

test('stop during a retry wait cancels it', () => {
  make().start();
  latest().fire('error');
  player.stop();
  mock.timers.tick(10000);
  assert.equal(FakeAudio.all.length, 1);
  assert.equal(player.state, 'idle');
  assert.equal(player.active, false);
});

test('volume uses a square curve and applies to the live element', () => {
  make().start();
  player.setVolume(0.5);
  assert.equal(latest().volume, 0.25);
  player.setVolume(2);
  assert.equal(player.volume, 1);
});

test('sources the browser cannot play are skipped without a try', () => {
  make({ streams: ['https://a.test/live.m3u8', 'https://b.test/live.mp3'], canPlayUrl: u => !u.endsWith('.m3u8') }).start();
  assert.equal(FakeAudio.all.length, 1);
  assert.match(latest().src, /b\.test/);
  assert.equal(reports.length, 0);
});

test('only unplayable sources: straight to fault', () => {
  make({ streams: ['https://a.test/live.m3u8'], canPlayUrl: () => false }).start();
  assert.equal(player.state, 'fault');
  assert.equal(FakeAudio.all.length, 0);
});

// Audio keeps arriving but the clock stands still: the output is stuck (e.g. a
// wedged USB interface), so reconnecting is pointless.
test('stall with the buffer still growing is an output fault, not a reconnect', () => {
  const details = [];
  make({ stallTimeoutMs: 15000, watchdogEveryMs: 5000 }).start();
  player.addEventListener('state', e => details.push(e.detail));
  const el = latest();
  let end = 2;
  el.buffered = { get length() { return 1; }, end: () => end };
  el.fire('playing');
  for (let i = 0; i < 5; i++) { end += 5; mock.timers.tick(5000); }   // 25 s of audio in, currentTime stuck
  assert.equal(player.state, 'fault');
  assert.equal(details.at(-1).reason, 'output');
  assert.equal(FakeAudio.all.length, 1, 'no reconnect');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outcome, 'output');
  assert.equal(reports[0].reason, 'AUDIO OUTPUT NOT RESPONDING');
});

test('stall with the buffer standing still still reconnects', () => {
  make({ stallTimeoutMs: 15000, watchdogEveryMs: 5000 }).start();
  latest().buffered = { length: 1, end: () => 3 };
  latest().fire('playing');
  mock.timers.tick(25000);
  assert.equal(player.state, 'reconnecting');
  assert.equal(reports[0].outcome, 'stall');
  assert.equal(reports[0].bufferedS, 3);
});
