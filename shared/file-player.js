// ═══════════════════════════════════════════
//  file-player — plays one audio file at a time (library tracks, the bulletin)
// ═══════════════════════════════════════════
//
// const fp = new FilePlayer({ player: 'library' });
// fp.addEventListener('state', e => e.detail.state);   // idle | loading | playing | paused | ended | fault
// fp.addEventListener('log',   e => e.detail);         // { msg, cls }
// fp.play(url, { startAt: 42 }); fp.pause(); fp.resume(); fp.toggle(); fp.seek(90); fp.stop();
// fp.preload(nextUrl);   // start buffering the next file; play(nextUrl) then starts at once
//
// Same event shape as StreamPlayer, but a file has an end, can pause and seek,
// and is never reconnected: a failure is a fault. Failures send one record to
// `report`, in the same shape as stream attempts.
import { attemptRecord } from './player-core.js';

const TRACKED_EVENTS = ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'waiting', 'stalled', 'error', 'ended'];

export class FilePlayer extends EventTarget {
  constructor({ player = 'file', connectTimeoutMs = 15000, createAudio = () => new Audio(), report = null } = {}) {
    super();
    Object.assign(this, { player, connectTimeoutMs, createAudio, report });
    this.state = 'idle';
    this.volume = 0.5;
    this.url = null;
    this._audio = null;
    this._attemptId = 0;
    this._timer = null;
    this._next = null;     // { url, el } buffered by preload()
  }

  get currentTime() { return this._audio?.currentTime ?? 0; }
  get duration() { return this._audio?.duration ?? NaN; }
  /** True while there is a file loaded that stop() would end. */
  get active() { return this.state === 'loading' || this.state === 'playing' || this.state === 'paused'; }

  play(url, { startAt = 0 } = {}) {
    this._teardown();
    const myAttempt = this._attemptId;
    const stale = () => myAttempt !== this._attemptId;
    this.url = url;
    const pre = this._next?.url === url ? this._next.el : null;
    if (pre) this._next = null; else this._dropNext();
    const el = pre || this.createAudio();
    el.preload = 'auto';
    el.volume = this.volume ** 2;
    if (!pre) el.src = url;
    this._audio = el;
    const a = { source: url, tryNo: 1, startedAt: Date.now(), lockedAt: 0, events: [], el };
    for (const type of TRACKED_EVENTS) {
      el.addEventListener(type, () => { if (a.events.length < 30) a.events.push({ t: Date.now() - a.startedAt, e: type }); });
    }
    this._setState('loading');

    const fail = (outcome, msg) => {
      if (stale()) return;
      this._log(msg, 'err');
      if (this.report) {
        try { this.report(attemptRecord(this.player, a, outcome, msg)); } catch { /* never break playback */ }
      }
      this._teardown();
      this._setState('fault');
    };

    this._timer = setTimeout(() => { if (!a.lockedAt) fail('timeout', 'FILE LOAD TIMEOUT'); }, this.connectTimeoutMs);

    if (startAt > 0 && el.readyState >= 1) el.currentTime = startAt;
    else if (startAt > 0) {
      el.addEventListener('loadedmetadata', () => { if (!stale()) el.currentTime = startAt; }, { once: true });
    }
    el.addEventListener('playing', () => {
      if (stale()) return;
      if (!a.lockedAt) { a.lockedAt = Date.now(); clearTimeout(this._timer); this._timer = null; }
      this._setState('playing');
    });
    el.addEventListener('pause', () => {
      if (!stale() && this.state === 'playing' && !el.ended) this._setState('paused');
    });
    el.addEventListener('ended', () => {
      if (stale()) return;
      this._setState('ended');
    });
    el.addEventListener('error', () => fail('error', `FILE ERROR ${el.error?.code ?? '?'}`));

    Promise.resolve(el.play()).catch(err => {
      if (err?.name === 'AbortError') return;   // superseded by pause() or a new play()
      fail('rejected', `PLAY REJECTED: ${err?.name || err}`);
    });
  }

  /** Buffer url so a later play(url) starts without a gap. One file at a time. */
  preload(url) {
    if (!url || this._next?.url === url || this.url === url) return;
    this._dropNext();
    const el = this.createAudio();
    el.preload = 'auto';
    el.src = url;
    this._next = { url, el };
  }

  pause() { if (this._audio && this.state === 'playing') this._audio.pause(); }

  resume() {
    if (!this._audio || this.state !== 'paused') return;
    Promise.resolve(this._audio.play()).catch(err => this._log(`RESUME FAILED: ${err?.name || err}`, 'err'));
  }

  toggle() { if (this.state === 'paused') this.resume(); else this.pause(); }

  seek(seconds) {
    const el = this._audio;
    if (!el || !isFinite(el.duration) || el.duration <= 0) return;
    el.currentTime = Math.max(0, Math.min(el.duration, seconds));
  }

  stop() {
    this._teardown();
    this._dropNext();
    this.url = null;
    this._setState('idle');
  }

  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this._audio) this._audio.volume = this.volume ** 2;
  }

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _log(msg, cls = '') { this._emit('log', { msg, cls }); }
  _setState(state) { this.state = state; this._emit('state', { state }); }

  _dropNext() {
    if (!this._next) return;
    const { el } = this._next;
    this._next = null;
    el.removeAttribute('src');
    el.load();
  }

  _teardown() {
    this._attemptId++;
    clearTimeout(this._timer);
    this._timer = null;
    if (this._audio) {
      const el = this._audio;
      this._audio = null;
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
  }
}
