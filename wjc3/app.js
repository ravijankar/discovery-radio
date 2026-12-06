// ═══════════════════════════════════════════
//  WJC3 RADIO — Single-Station Player
//  Built on the shared modules in ../shared (linked as ./shared).
// ═══════════════════════════════════════════
import { StreamPlayer } from './shared/player-core.js';
import { createPoller } from './shared/now-playing.js';
import { api } from './shared/api.js';
import { createLog } from './shared/ui/log.js';
import { createKnob } from './shared/ui/knob.js';
import { createVU, createBarMeters } from './shared/ui/meters.js';

const STATION = {
  call: 'WJC3',
  name: 'WJC3 Radio',
  desc: 'Personal Jazz Archive · Live Stream',
  streams: [
    'https://radio.ravijankar.com/listen/jc3_radio/radio.mp3',
  ],
  nowPlayingUrl: 'https://radio.ravijankar.com/api/nowplaying/jc3_radio',
};

// Invite links (wjc3.ravijankar.com) carry ?token=, passed on to the stream.
const TOKEN = new URLSearchParams(location.search).get('token') || '';
const withToken = url => TOKEN ? `${url}${url.includes('?') ? '&' : '?'}token=${encodeURIComponent(TOKEN)}` : url;

const $ = id => document.getElementById(id);
const philWrap = $('philWrap'), eyeLabel = $('eyeLabel'), statusVal = $('statusVal');
const npArt = $('npArt'), npArtPlaceholder = $('npArtPlaceholder');
const npArtist = $('npArtist'), npTitle = $('npTitle'), npAlbum = $('npAlbum');
const npElapsed = $('npElapsed'), npDurationEl = $('npDuration'), npFill = $('npFill');
const errorStrip = $('errorStrip'), skipBtn = $('skipBtn');

// ── SHARED PIECES ────────────────────────────
const log = createLog($('logOut'), { max: 10 });
const vu = createVU([$('vuL'), $('vuR')]);
const meters = createBarMeters([
  { bar: $('mSig'), value: $('mSigVal'), range: [75, 95] },
  { bar: $('mBuf'), value: $('mBufVal'), range: [85, 97] },
]);
const player = new StreamPlayer({
  streams: STATION.streams,
  player: 'wjc3',
  buildUrl: withToken,
  report: api.postDiagnostic,
});
createKnob($('volKnob'), {
  slider: $('volSlider'), label: $('volKnobVal'), initial: 50,
  onChange: v => player.setVolume(v / 100),
});

// ── UTC CLOCK ────────────────────────────────
function tickClock() {
  $('utcClock').textContent = new Date().toISOString().substring(11, 19);
}
tickClock();
setInterval(tickClock, 1000);

// ── NOW PLAYING ──────────────────────────────
const fmtTime = s => {
  if (!s || isNaN(s)) return '—';
  s = Math.max(0, Math.floor(s));
  return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0');
};
let npElapsedBase = 0, npDuration = 0, npPollTime = 0;

function tickProgress() {
  if (!player.playing || !npDuration) return;
  const elapsed = npElapsedBase + (Date.now() - npPollTime) / 1000;
  npFill.style.width = Math.min(100, (elapsed / npDuration) * 100) + '%';
  npElapsed.textContent = fmtTime(elapsed);
}
setInterval(tickProgress, 1000);

function showArt(art) {
  npArt.style.display = art ? 'block' : 'none';
  npArtPlaceholder.style.display = art ? 'none' : 'flex';
  if (!art) return;
  npArt.onerror = () => showArt(null);
  npArt.src = art;
}

function showTrack({ artist, title, album, art, elapsed, duration }) {
  npArtist.textContent = (artist || '—').toUpperCase();
  npTitle.textContent = (title || '—').toUpperCase();
  npAlbum.textContent = (album || '').toUpperCase();
  showArt(art);
  if (elapsed !== undefined && duration !== undefined) {
    npElapsedBase = elapsed;
    npDuration = duration;
    npPollTime = Date.now();
    npDurationEl.textContent = fmtTime(npDuration);
    tickProgress();
  }
}

function clearTrack(title) {
  npArtist.textContent = '—';
  npTitle.textContent = title;
  npAlbum.textContent = '';
  npFill.style.width = '0%';
  npElapsed.textContent = '—';
  npDurationEl.textContent = '—';
  npDuration = 0;
}

// AzuraCast's now-playing first; the stream's ICY title if that has no song.
async function fetchNowPlaying() {
  try {
    const r = await fetch(STATION.nowPlayingUrl, { cache: 'no-store' });
    if (!r.ok) throw new Error('now playing ' + r.status);
    const data = await r.json();
    const listeners = data?.listeners?.current;
    if (listeners !== undefined) $('listenerCount').textContent = listeners;
    const np = data?.now_playing;
    if (np?.song) {
      const { artist, title, album, art } = np.song;
      return { artist, title, album, art, elapsed: np.elapsed, duration: np.duration };
    }
  } catch { /* fall through to ICY */ }
  const { ok, data } = await api.icyMeta(STATION.streams[0]);
  if (!ok || !data?.raw) throw new Error('no now-playing data');
  return { artist: data.artist, title: data.title, art: data.artUrl || null };
}

const nowPlaying = createPoller({
  fetchNow: fetchNowPlaying,
  onData: track => { if (player.playing) showTrack(track); },
  everyMs: 5000,
});

// ── PLAYER STATE → SCREEN ────────────────────
function setStatus(s) {
  statusVal.textContent = s;
  statusVal.className = 'stat-val status-val';
  if (s === 'RECEIVING') statusVal.classList.add('receiving');
  if (s === 'FAULT') statusVal.classList.add('fault');
}

player.addEventListener('log', e => log(e.detail.msg, e.detail.cls));
player.addEventListener('state', e => {
  const { state } = e.detail;
  const on = state === 'playing';
  philWrap.classList.toggle('playing', on || state === 'reconnecting');
  eyeLabel.textContent = player.active ? 'DISENGAGE TRANSMISSION' : 'ENGAGE TRANSMISSION';
  vu.run(on);
  meters.run(on);
  updateSkipBtn();
  if (on) {
    errorStrip.classList.remove('show');
    setStatus('RECEIVING');
    nowPlaying.start();
    return;
  }
  nowPlaying.stop();
  if (state === 'connecting' || state === 'reconnecting') {
    setStatus('ACQUIRING');
  } else if (state === 'fault') {
    setStatus('FAULT');
    errorStrip.classList.add('show');
    clearTrack('TRANSMISSION FAULT');
    showArt(null);
  } else {
    setStatus('STANDBY');
    errorStrip.classList.remove('show');
    clearTrack('AWAITING SIGNAL');
    showArt(null);
  }
});

philWrap.addEventListener('click', () => {
  if (player.active) {
    player.stop();
    log('TRANSMISSION TERMINATED BY OPERATOR', 'warn');
    return;
  }
  errorStrip.classList.remove('show');
  clearTrack('ACQUIRING SIGNAL');
  log('ACQUIRING WJC3 — INITIATING SIGNAL LOCK', 'hi');
  player.start();
});

// ── SKIP ─────────────────────────────────────
// Skipping needs a household or admin login. A 401 opens the login strip;
// logging in retries the skip.
let skipInFlight = false;   // true from click until the post-skip cooldown ends
const loginStrip = $('loginStrip'), loginForm = $('loginForm'), loginPw = $('loginPw'), loginMsg = $('loginMsg');

function updateSkipBtn() {
  skipBtn.disabled = !player.playing || skipInFlight;
}

async function skipTrack() {
  if (skipInFlight || !player.playing) return;
  skipInFlight = true;
  updateSkipBtn();
  skipBtn.textContent = '⬡ SKIPPING';
  try {
    const { ok, status } = await api.skip();
    if (ok) {
      log('SKIP COMMAND SENT — ADVANCING TRACK', 'hi');
      setTimeout(() => nowPlaying.pollNow(), 2500);
    } else if (status === 401) {
      log('SKIP NEEDS A LOGIN', 'warn');
      openLogin();
    } else {
      log('SKIP REJECTED — ' + status, 'err');
    }
  } catch (e) {
    log('SKIP ERROR: ' + e.message, 'err');
  }
  skipBtn.textContent = '⬡ SKIP';
  setTimeout(() => { skipInFlight = false; updateSkipBtn(); }, 2000);
}

function openLogin() {
  loginMsg.textContent = '';
  loginStrip.hidden = false;
  loginPw.focus();
}
function closeLogin() {
  loginStrip.hidden = true;
  loginPw.value = '';
}

loginForm.addEventListener('submit', async e => {
  e.preventDefault();
  loginMsg.textContent = 'VERIFYING…';
  const { ok, status } = await api.login(loginPw.value);
  if (!ok) {
    loginMsg.textContent = status === 429 ? 'TOO MANY ATTEMPTS — TRY LATER' : 'ACCESS DENIED';
    loginPw.select();
    return;
  }
  closeLogin();
  log('OPERATOR AUTHENTICATED', 'ok');
  skipInFlight = false;
  skipTrack();
});
$('loginCancel').addEventListener('click', closeLogin);
skipBtn.addEventListener('click', skipTrack);

// ── INIT ─────────────────────────────────────
log('WJC3 AUDIO SYSTEM ONLINE', 'ok');
log('STREAM: ' + STATION.streams[0].split('/').slice(-2).join('/'), 'ok');
log('CLICK THE EYE TO BEGIN TRANSMISSION');
