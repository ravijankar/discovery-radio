// ═══════════════════════════════════════════
//  player-core — the stream playback engine shared by every player
// ═══════════════════════════════════════════
//
// const player = new StreamPlayer({ streams: [url1, url2], player: 'wjc3' });
// player.addEventListener('state', e => e.detail.state);   // idle | connecting | playing | reconnecting | fault
//                                                          // (fault: detail.reason 'output' = audio output stuck)
// player.addEventListener('log',   e => e.detail);         // { msg, cls } for the on-screen log
// player.start(); player.stop(); player.setVolume(0.5);
//
// Connecting: each source is tried with a connect timeout; a failure retries the
// same source after each of `retryDelays`, then moves to the next source; when
// every source has failed, the state becomes 'fault'.
// Playing: a watchdog reconnects when playback stops advancing for
// `stallTimeoutMs`; error and ended events reconnect too. If audio kept
// arriving while playback stood still, the network is fine and the computer's
// audio output is stuck (e.g. a wedged USB interface): reconnecting can't help,
// so the state becomes 'fault' with { reason: 'output' } instead. At most `maxReconnects`
// in a row, and the budget refills after `stablePlayMs` of steady play.
// Every attempt that ends sends one record to `report` (see attemptRecord).
//
// Each attempt has an id; tearing down an attempt bumps it, so late callbacks
// from an old <audio> element (AbortError from play(), error events, timers)
// see a stale id and do nothing.

// HLS (.m3u8) plays natively only in Safari; elsewhere such sources are skipped.
let hlsNative;
export function defaultCanPlayUrl(url) {
  if (!/\.m3u8(\?|$)/i.test(url)) return true;
  if (hlsNative === undefined) {
    const el = typeof document !== 'undefined' ? document.createElement('audio') : null;
    hlsNative = !!(el && (el.canPlayType('application/vnd.apple.mpegurl') || el.canPlayType('application/x-mpegURL')));
  }
  return hlsNative;
}

const TRACKED_EVENTS = ['loadstart', 'loadedmetadata', 'canplay', 'playing', 'waiting', 'stalled', 'error', 'ended'];
const MAX_EVENTS = 30;

export class StreamPlayer extends EventTarget {
  constructor({
    streams,
    player = 'web',
    buildUrl = url => url,              // e.g. append a listener token
    retryDelays = [2000, 5000],         // per source, before moving on
    connectTimeoutMs = 12000,
    stallTimeoutMs = 15000,
    watchdogEveryMs = 5000,
    maxReconnects = 3,
    stablePlayMs = 60000,
    createAudio = () => new Audio(),
    canPlayUrl = defaultCanPlayUrl,     // false = skip this source without trying it
    report = null,                      // (record) => void, e.g. api.postDiagnostic
  }) {
    super();
    if (!streams?.length) throw new Error('StreamPlayer needs at least one stream');
    Object.assign(this, { streams, player, buildUrl, retryDelays, connectTimeoutMs, stallTimeoutMs,
      watchdogEveryMs, maxReconnects, stablePlayMs, createAudio, canPlayUrl, report });
    this.state = 'idle';
    this.volume = 0.5;
    this._audio = null;
    this._attemptId = 0;
    this._timers = new Set();
    this._attempt = null;               // diagnostics for the current attempt
    this._lockedAt = 0;
    this._reconnectsLeft = maxReconnects;
  }

  get playing() { return this.state === 'playing'; }
  /** True while connecting, playing or reconnecting: anything stop() would end. */
  get active() { return this.state === 'connecting' || this.state === 'playing' || this.state === 'reconnecting'; }

  start() {
    this._reconnectsLeft = this.maxReconnects;
    this._setState('connecting');
    this._try(0, 1);
  }

  stop() {
    this._finishAttempt(this.playing ? 'stopped' : 'cancelled', 'stopped by listener');
    this._teardown();
    this._setState('idle');
  }

  /** 0..1; applied on a square curve, which sounds even across the range. */
  setVolume(v) {
    this.volume = Math.max(0, Math.min(1, v));
    if (this._audio) this._audio.volume = this.volume ** 2;
  }

  // ── internals ─────────────────────────────

  _emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  _log(msg, cls = '') { this._emit('log', { msg, cls }); }
  _setState(state, extra = {}) {
    this.state = state;
    this._emit('state', { state, ...extra });
  }

  _after(ms, fn, repeat = false) {
    const id = repeat ? setInterval(fn, ms) : setTimeout(fn, ms);
    this._timers.add(id);
    return id;
  }

  _teardown() {
    this._attemptId++;
    for (const id of this._timers) { clearTimeout(id); clearInterval(id); }
    this._timers.clear();
    if (this._audio) {
      const el = this._audio;
      this._audio = null;
      el.pause();
      el.removeAttribute('src');
      el.load();
    }
  }

  _try(idx, tryNo) {
    if (idx >= this.streams.length) { this._fault('ALL SOURCES EXHAUSTED — STATION UNAVAILABLE'); return; }
    this._teardown();
    const myAttempt = this._attemptId;
    const stale = () => myAttempt !== this._attemptId;
    const base = this.streams[idx];
    const n = this.streams.length;
    if (!this.canPlayUrl(base)) {
      this._log(`HLS NOT SUPPORTED — SKIPPING SOURCE ${idx + 1}`, 'warn');
      this._try(idx + 1, 1);
      return;
    }
    this._log(`TRYING SOURCE ${idx + 1}/${n}${tryNo > 1 ? ` (TRY ${tryNo})` : ''}: ${base.split('/').pop().substring(0, 35)}`,
      idx > 0 || tryNo > 1 ? 'warn' : '');

    const el = this.createAudio();
    el.preload = 'none';
    el.volume = this.volume ** 2;
    el.src = this.buildUrl(base);
    this._audio = el;
    this._attempt = { source: base, idx, tryNo, startedAt: Date.now(), lockedAt: 0, events: [], el };
    const attempt = this._attempt;
    for (const type of TRACKED_EVENTS) {
      el.addEventListener(type, () => {
        if (attempt.events.length < MAX_EVENTS) attempt.events.push({ t: Date.now() - attempt.startedAt, e: type });
      });
    }

    // Before lock, the first failure of this attempt decides what happens next;
    // retrying starts a new attempt, so any later failures of this one are stale.
    const fail = (outcome, msg) => {
      if (stale() || attempt.lockedAt) return;
      this._log(msg, 'warn');
      this._finishAttempt(outcome, msg);
      this._teardown();
      if (tryNo <= this.retryDelays.length) {
        const delay = this.retryDelays[tryNo - 1];
        this._log(`RETRYING SOURCE ${idx + 1} IN ${Math.round(delay / 1000)} S`, 'warn');
        const retryAttempt = this._attemptId;
        this._after(delay, () => { if (retryAttempt === this._attemptId) this._try(idx, tryNo + 1); });
      } else {
        this._try(idx + 1, 1);
      }
    };

    this._after(this.connectTimeoutMs, () => fail('timeout', `SOURCE ${idx + 1} TIMEOUT`));

    el.addEventListener('playing', () => {
      if (stale() || attempt.lockedAt) return;
      attempt.lockedAt = this._lockedAt = Date.now();
      for (const id of this._timers) clearTimeout(id);   // the connect timeout
      this._timers.clear();
      this._log(`SIGNAL LOCKED — SOURCE ${idx + 1}`, 'ok');
      this._setState('playing', { source: base });
      this._startWatchdog(el, myAttempt);
    });

    el.addEventListener('error', () => {
      if (stale()) return;
      if (attempt.lockedAt) this._lost('error', 'STREAM ERROR');
      else fail('error', `SOURCE ${idx + 1} FAULT`);
    });

    el.addEventListener('ended', () => {
      if (!stale() && attempt.lockedAt) this._lost('ended', 'STREAM ENDED');
    });

    Promise.resolve(el.play()).catch(err => fail('rejected', `PLAY REJECTED: ${err?.name || err}`));
  }

  // A live stream's currentTime keeps advancing; if it stops for stallTimeoutMs
  // while not paused (network drop, server restart, silent stall), reconnect.
  // But if at least half that span of new audio was buffered meanwhile, the
  // stream is arriving and the output is what's stuck: stop and say so.
  _startWatchdog(el, myAttempt) {
    let lastTime = el.currentTime;
    let lastProgressAt = Date.now();
    let bufferedAtProgress = bufferedEnd(el);
    this._after(this.watchdogEveryMs, () => {
      if (myAttempt !== this._attemptId) return;
      if (el.currentTime !== lastTime) {
        lastTime = el.currentTime;
        lastProgressAt = Date.now();
        bufferedAtProgress = bufferedEnd(el);
      } else if (!el.paused && Date.now() - lastProgressAt > this.stallTimeoutMs) {
        if (bufferedEnd(el) - bufferedAtProgress >= this.stallTimeoutMs / 2000) this._outputStuck();
        else this._lost('stall', 'SIGNAL STALLED');
      }
    }, true);
  }

  _outputStuck() {
    const reason = 'AUDIO OUTPUT NOT RESPONDING';
    this._finishAttempt('output', reason);
    this._teardown();
    this._log(`${reason} — STREAM IS ARRIVING, CHECK SPEAKERS / AUDIO INTERFACE`, 'err');
    this._setState('fault', { reason: 'output' });
  }

  _lost(outcome, reason) {
    this._finishAttempt(outcome, reason);
    if (Date.now() - this._lockedAt > this.stablePlayMs) this._reconnectsLeft = this.maxReconnects;
    if (this._reconnectsLeft <= 0) {
      this._log(`${reason} — RECONNECT LIMIT REACHED`, 'err');
      this._fault('ALL SOURCES EXHAUSTED — STATION UNAVAILABLE');
      return;
    }
    this._reconnectsLeft--;
    this._log(`${reason} — RECONNECTING (${this.maxReconnects - this._reconnectsLeft}/${this.maxReconnects})`, 'warn');
    this._teardown();
    this._setState('reconnecting', { reason });
    this._try(0, 1);
  }

  _fault(msg) {
    this._teardown();
    this._log(msg, 'err');
    this._setState('fault');
  }

  _finishAttempt(outcome, reason) {
    const a = this._attempt;
    if (!a) return;
    this._attempt = null;
    if (!this.report) return;
    try { this.report(attemptRecord(this.player, a, outcome, reason)); } catch { /* never break playback */ }
  }
}

/** End of the last buffered range in seconds (0 when nothing is buffered). */
function bufferedEnd(el) {
  try { const b = el.buffered; return b?.length ? b.end(b.length - 1) : 0; } catch { return 0; }
}

/** The diagnostics record for one attempt: no query strings, so no tokens. */
export function attemptRecord(player, a, outcome, reason) {
  const now = Date.now();
  let source = a.source;
  try { const u = new URL(a.source); source = u.host + u.pathname; } catch { /* keep as is */ }
  return {
    player,
    page: typeof location !== 'undefined' ? location.host + location.pathname : '',
    source,
    try: a.tryNo,
    outcome,
    reason,
    connectMs: (a.lockedAt || now) - a.startedAt,
    playedMs: a.lockedAt ? now - a.lockedAt : null,
    bufferedS: Math.round(bufferedEnd(a.el)),
    readyState: a.el.readyState,
    networkState: a.el.networkState,
    errorCode: a.el.error?.code ?? null,
    events: a.events,
  };
}
