import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { FilePlayer } from '../shared/file-player.js';

class FakeAudio extends EventTarget {
  static all = [];
  constructor() {
    super();
    Object.assign(this, { src: '', volume: 1, currentTime: 0, duration: 200, paused: true, ended: false, readyState: 0, networkState: 0, error: null });
    FakeAudio.all.push(this);
  }
  play() { this.paused = false; return Promise.resolve(); }
  pause() { this.paused = true; this.dispatchEvent(new Event('pause')); }
  load() {}
  removeAttribute(n) { if (n === 'src') this.src = ''; }
  fire(type) { if (type === 'error') this.error = { code: 4 }; if (type === 'ended') this.ended = true; this.dispatchEvent(new Event(type)); }
}
const latest = () => FakeAudio.all.at(-1);
let fp, states, reports;
const make = () => {
  states = []; reports = [];
  fp = new FilePlayer({ createAudio: () => new FakeAudio(), report: r => reports.push(r), connectTimeoutMs: 15000 });
  fp.addEventListener('state', e => states.push(e.detail.state));
  return fp;
};

beforeEach(() => { FakeAudio.all = []; mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 }); });
afterEach(() => mock.timers.reset());

test('loads, plays, pauses, resumes, ends', () => {
  make().play('/api/library/stream/a.mp3');
  latest().fire('playing');
  fp.pause();
  assert.equal(fp.state, 'paused');
  fp.resume(); latest().fire('playing');
  latest().fire('ended');
  assert.deepEqual(states, ['loading', 'playing', 'paused', 'playing', 'ended']);
  assert.equal(reports.length, 0);
});

test('an error is a fault, reported once, never retried', () => {
  make().play('/x.mp3');
  latest().fire('error');
  latest().fire('error');
  assert.equal(fp.state, 'fault');
  assert.equal(reports.length, 1);
  assert.equal(reports[0].outcome, 'error');
  assert.equal(FakeAudio.all.length, 1);
});

test('load timeout faults; a file that started is never timed out', () => {
  make().play('/slow.mp3');
  mock.timers.tick(15000);
  assert.equal(fp.state, 'fault');
  make().play('/ok.mp3');
  latest().fire('playing');
  mock.timers.tick(60000);
  assert.equal(fp.state, 'playing');
});

test('a new play() makes the old element stale', () => {
  make().play('/a.mp3');
  const old = latest();
  fp.play('/b.mp3');
  old.fire('error');
  old.fire('ended');
  assert.equal(fp.state, 'loading');
  assert.equal(reports.length, 0);
});

test('startAt seeks once metadata loads; seek clamps', () => {
  make().play('/a.mp3', { startAt: 42 });
  latest().fire('loadedmetadata');
  assert.equal(latest().currentTime, 42);
  fp.seek(999);
  assert.equal(latest().currentTime, 200);
});

test('stop: idle, and teardown pause events are ignored', () => {
  make().play('/a.mp3');
  latest().fire('playing');
  fp.stop();
  assert.equal(fp.state, 'idle');
  assert.deepEqual(states, ['loading', 'playing', 'idle']);
});

test('preload: play(sameUrl) reuses the buffered element; a different url drops it', () => {
  make().play('/1.mp3');
  latest().fire('playing');
  fp.preload('/2.mp3');
  const buffered = latest();
  assert.equal(buffered.src, '/2.mp3');
  assert.equal(buffered.preload, 'auto');
  fp.preload('/2.mp3');                       // same url again: nothing new
  assert.equal(FakeAudio.all.length, 2);
  fp.play('/2.mp3');
  assert.equal(FakeAudio.all.length, 2);      // no new element
  buffered.fire('playing');
  assert.equal(fp.state, 'playing');
  fp.preload('/3.mp3');
  const third = latest();
  fp.play('/4.mp3');                          // not what was buffered
  assert.equal(third.src, '');                // the buffer is released
  assert.equal(latest().src, '/4.mp3');
});

test('preload: startAt applies at once to a buffered element; stop drops the buffer', () => {
  make().play('/1.mp3');
  fp.preload('/2.mp3');
  const buffered = latest();
  buffered.readyState = 4;
  fp.play('/2.mp3', { startAt: 30 });
  assert.equal(buffered.currentTime, 30);
  fp.preload('/3.mp3');
  const third = latest();
  fp.stop();
  assert.equal(third.src, '');
});
