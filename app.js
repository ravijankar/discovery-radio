// ═══════════════════════════════════════════
//  DISCOVERY I — AUDIO RECEPTION SYSTEM
//  app.js — Runtime Logic
//  Playback, knob, meters, log and now-playing come from ./shared (v2 Phase 2).
// ═══════════════════════════════════════════
import { StreamPlayer } from './shared/player-core.js';
import { FilePlayer } from './shared/file-player.js';
import { music, Queue, shuffled, RADIO_SHOW_GENRE } from './shared/music.js';
import { createPoller } from './shared/now-playing.js';
import { api } from './shared/api.js';
import { homeUrl } from './shared/home-url.js';
import { createLog } from './shared/ui/log.js';
import { createKnob } from './shared/ui/knob.js';
import { createVU, createBarMeters } from './shared/ui/meters.js';
// STATIONS is defined by stations.js, a classic script loaded before this module.

// ── STATE ───────────────────────────────────
// currentStation is the selected station, or a stand-in with call 'LIBRARY'
// while a library track is selected.
let currentStation = null;
let currentVolume = 0.5;
let streamPlayer = null;   // StreamPlayer for the selected station (live streams)
const filePlayer = new FilePlayer({ player: 'library', report: api.postDiagnostic });
const bulletinPlayer = new FilePlayer({ player: 'bulletin', report: api.postDiagnostic });
let bulletinPlaying = false, preBulletin = null;
let lastBulletinHour = -1;
const isLibrary = () => currentStation?.call === 'LIBRARY';

// ── DOM REFS ─────────────────────────────────
const $ = id => document.getElementById(id);
const philWrap    = $('philWrap');
const recvStat   = $('recvStation');
const recvDesc   = $('recvDesc');
const freqOut    = $('freqReadout');
const sigOut     = $('sigReadout');
const modeOut    = $('modeReadout');
const errorStrip = $('errorStrip');
const ERROR_STRIP_TEXT = errorStrip.textContent;
const consoleOut = $('consoleOut');
const npwArtist  = $('npwArtist');
const npwTitle   = $('npwTitle');
const npwAlbum   = $('npwAlbum');
const npwArt     = $('npwArt');
const npwPlaceholder = $('npwPlaceholder');
const skipRow    = $('skipRow');
const skipBtn    = $('skipBtn');
const skipFlash  = $('skipFlash');

// ── CONSOLE LOG, METERS, KNOB ────────────────
const addLog = createLog(consoleOut, { max: 14, lineClass: 'console-line', tsClass: 'console-ts', autoscroll: true });

function levelClass(i, total, h) {
  const pct = h / 28;
  if (pct > 0.85) return 'l4';
  if (pct > 0.6)  return 'l3';
  return (i / total) > 0.5 ? 'l2' : 'l1';
}
const vu = createVU([$('vuL'), $('vuR')], { bars: 20, level: levelClass });
const meters = createBarMeters([
  { bar: $('mSig'),   value: $('mSigVal'),   range: [75, 95] },
  { bar: $('mBuf'),   value: $('mBufVal'),   range: [85, 97] },
  { bar: $('mNoise'), value: $('mNoiseVal'), range: [2, 10], idle: 5 },
]);
const animateVU = on => vu.run(on);
const animateMeters = on => meters.run(on);

createKnob($('volKnob'), {
  slider: $('volSlider'), label: $('volKnobVal'), initial: 50, bodyInset: 14,
  onChange: v => {
    currentVolume = v / 100;
    streamPlayer?.setVolume(currentVolume);
    filePlayer.setVolume(currentVolume);
    bulletinPlayer.setVolume(currentVolume);
  },
});

// ── SKIP (WJC3 only; needs a household or admin login) ──
const loginStrip = $('loginStrip'), loginForm = $('loginForm'), loginPw = $('loginPw'), loginMsg = $('loginMsg');

function updateSkipBtn() {
  const show = !!streamPlayer?.playing && currentStation?.call === 'WJC3';
  skipRow.style.display = show ? '' : 'none';
  if (!show) closeLogin();
  refreshWjc3Controls();
}

function flashSkip(text, color = 'var(--green)') {
  skipFlash.textContent = text;
  skipFlash.style.color = color;
  setTimeout(() => { skipFlash.textContent = ''; }, 2000);
}

// Returns 'ok', 'login' (the login form is open) or 'failed', for the Mac app's mini player.
async function skip() {
  skipBtn.disabled = true;
  const r = await api.skip().catch(() => ({ ok: false, status: 0 }));
  skipBtn.disabled = false;
  if (r.status === 401) {
    flashSkip('LOGIN NEEDED', 'var(--amber)');
    openLogin();
    return 'login';
  }
  flashSkip(r.ok ? 'SKIPPED' : 'FAILED', r.ok ? 'var(--green)' : 'var(--amber)');
  if (r.ok) setTimeout(() => { nowPlaying.pollNow(); wjc3Poller.pollNow(); }, 2500);
  return r.ok ? 'ok' : 'failed';
}

function openLogin() { loginMsg.textContent = ''; loginStrip.hidden = false; loginPw.focus(); }
function closeLogin() { loginStrip.hidden = true; loginPw.value = ''; }

skipBtn.addEventListener('click', skip);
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
  addLog('OPERATOR AUTHENTICATED', 'ok');
  skip();
});
$('loginCancel').addEventListener('click', closeLogin);

// ── NOW PLAYING ──────────────────────────────
// One poller; it follows the selected station, pauses while the tab is hidden
// and backs off when the endpoint fails.
let npStation = null;

const nowPlaying = createPoller({
  everyMs: 5000,
  fetchNow: async () => {
    const st = npStation;
    const r = await fetch(homeUrl(st.nowPlayingUrl), { cache: 'no-store' });
    if (!r.ok) throw new Error('now playing ' + r.status);
    const data = await r.json();
    let song = null;
    if (st.nowPlayingUrl.includes('kexp.org')) {
      const x = data?.results?.[0];
      if (x) song = { artist: x.artist, title: x.song, album: x.album, art: x.thumbnail_uri };
    } else {
      const s = data?.now_playing?.song;   // AzuraCast
      if (s) song = { artist: s.artist, title: s.title, album: s.album, art: s.art };
    }
    return { st, song };
  },
  onData: ({ st, song }) => {
    if (song && currentStation === st) updateNpw(song.artist, song.title, song.album, song.art);
  },
});

function startNowPlaying(st) {
  if (!st.nowPlayingUrl) return;
  npStation = st;
  nowPlaying.start();
}

function stopNowPlaying() {
  nowPlaying.stop();
  npStation = null;
}

function updateNpw(artist, title, album, artUrl) {
  npwArtist.textContent = (artist || '—').toUpperCase();
  npwTitle.textContent  = (title  || '—').toUpperCase();
  npwAlbum.textContent  = (album  || '').toUpperCase();
  const parts = [artist, title].filter(Boolean);
  if (parts.length) recvDesc.textContent = parts.join(' — ').toUpperCase();
  showArt(artUrl);
}

function showArt(url) {
  npwArt.style.display = url ? 'block' : 'none';
  npwPlaceholder.style.display = url ? 'none' : 'flex';
  if (!url) return;
  npwArt.onerror = () => showArt(null);
  npwArt.src = url;
}

function clearNpw() {
  npwArtist.textContent = '—';
  npwTitle.textContent  = '—';
  npwAlbum.textContent  = '';
  showArt(null);
}

// ── PLAYBACK ─────────────────────────────────
// Stations play through a StreamPlayer (retries, stall watchdog, reconnects,
// diagnostics); library tracks and the bulletin through FilePlayers.

philWrap.addEventListener('click', () => {
  if (bulletinPlaying) { stopBulletin(); return; }
  if (isLibrary() && filePlayer.active) { filePlayer.toggle(); return; }
  if (streamPlayer?.active) { stopAll(); return; }
  if (!currentStation) return;
  if (isLibrary()) {
    if (queue.current) playQueue({ startAt: resumeAt });
  } else {
    playStation(currentStation, document.querySelector(`[data-call="${currentStation.call}"]`));
  }
});

// The Mac app's Dock menu works the knob, and labels itself from state():
// live (a station or the bulletin: Stop), playing (a library song: Pause),
// paused or stopped (Play), none (nothing to play yet). Its WJC3 mini player
// uses wjc3() (active: tuned to WJC3, locked: receiving), toggleWjc3() (WJC3
// mode's TUNE IN / DISENGAGE) and skip().
window.discoveryPlayback = {
  toggle: () => philWrap.click(),
  wjc3: () => ({ active: wjc3Active(), locked: wjc3Active() && !!streamPlayer?.playing }),
  toggleWjc3: () => wjc3El.tune.click(),
  skip: () => skip(),
  state() {
    if (bulletinPlaying) return 'live';
    if (isLibrary() && filePlayer.active) return filePlayer.state === 'paused' ? 'paused' : 'playing';
    if (streamPlayer?.active) return 'live';
    return currentStation ? 'stopped' : 'none';
  },
};

function allOff() {
  document.querySelectorAll('.station-item').forEach(el => el.classList.remove('active'));
}

function stopSources() {
  if (streamPlayer) { streamPlayer.stop(); streamPlayer = null; }
  filePlayer.stop();
}

function newStreamPlayer(st) {
  const p = new StreamPlayer({ streams: st.streams.map(u => homeUrl(u)), player: 'discovery', report: api.postDiagnostic });
  p.setVolume(currentVolume);
  p.addEventListener('log', e => { if (p === streamPlayer) addLog(e.detail.msg, e.detail.cls); });
  p.addEventListener('state', e => { if (p === streamPlayer) onStationState(st, e.detail.state, e.detail.reason); });
  return p;
}

function onStationState(st, state, reason) {
  if (state === 'playing') {
    philWrap.classList.add('playing');
    sigOut.textContent  = 'LOCKED';
    modeOut.textContent = 'RECEIVING';
    errorStrip.classList.remove('show');
    addLog('RX: ' + st.loc + ' / ' + st.freq, 'ok');
    animateVU(true);
    animateMeters(true);
  } else if (state === 'reconnecting') {
    sigOut.textContent  = 'REACQUIRING';
    modeOut.textContent = 'RECONNECTING';
    animateVU(false);
    animateMeters(false);
  } else if (state === 'fault') {
    onAllFailed(st, reason);
  }
  updateSkipBtn();
}

function onAllFailed(st, reason) {
  stopSources();
  philWrap.classList.remove('playing');
  sigOut.textContent  = 'NONE';
  modeOut.textContent = 'FAULT';
  freqOut.textContent = '-- -- -- --';
  errorStrip.textContent = reason === 'output' ? '⚠ AUDIO OUTPUT FAULT — CHECK SPEAKERS / INTERFACE' : ERROR_STRIP_TEXT;
  errorStrip.classList.add('show');
  allOff(); animateVU(false); animateMeters(false);
  clearNpw();
  stopNowPlaying();
  updateSkipBtn();
  if (st.call === 'LIBRARY') {
    recvStat.innerHTML   = 'LOAD ERROR<span class="recv-cursor"></span>';
    recvDesc.textContent = 'Track unavailable — check server';
    addLog('LIBRARY TRACK FAILED TO LOAD', 'err');
  } else if (reason === 'output') {
    recvStat.innerHTML   = 'NO AUDIO OUT<span class="recv-cursor"></span>';
    recvDesc.textContent = 'Station is fine — check speakers / audio interface, then play again';
  } else {
    recvStat.innerHTML   = 'SIGNAL LOST<span class="recv-cursor"></span>';
    recvDesc.textContent = 'All sources exhausted — station unavailable';
    addLog('STATION MAY BE OFFLINE OR GEO-RESTRICTED', 'warn');
  }
}

function playStation(st, card) {
  errorStrip.classList.remove('show');
  if (currentStation?.call === st.call && streamPlayer?.active) { stopAll(); return; }
  stopNowPlaying();
  stopSources();
  allOff();
  stopLibraryProgress();
  currentStation = st;
  refreshLibraryPlaying();
  card?.classList.add('active');
  recvStat.innerHTML   = st.call + '<span class="recv-cursor"></span>';
  recvDesc.textContent = st.desc.toUpperCase();
  freqOut.textContent  = st.freq;
  sigOut.textContent   = 'ACQUIRING';
  modeOut.textContent  = 'CONNECTING';
  philWrap.classList.remove('playing');
  animateVU(false); animateMeters(false);
  npwArtist.textContent = st.name.toUpperCase();
  npwTitle.textContent  = 'ACQUIRING SIGNAL';
  npwAlbum.textContent  = '';
  showArt(null);
  addLog('ACQUIRING: ' + st.call + ' — ' + st.name.substring(0, 25).toUpperCase(), 'hi');
  addLog(st.streams.length + ' SOURCE(S) AVAILABLE — INITIATING LOCK');
  speakAnnouncement(st);
  streamPlayer = newStreamPlayer(st);
  streamPlayer.start();
  startNowPlaying(st);
}

// ── BULLETIN ─────────────────────────────────
// The bulletin stops whatever is playing (so it can't collide with a
// reconnect), then resumes it: a station from the top, a library track from
// where it was.
bulletinPlayer.addEventListener('log', e => addLog(e.detail.msg, e.detail.cls));
bulletinPlayer.addEventListener('state', e => {
  if (!bulletinPlaying) return;
  if (e.detail.state === 'ended') endBulletin();
  else if (e.detail.state === 'fault') { addLog('BULLETIN UNAVAILABLE — RESUMING', 'err'); endBulletin(); }
});

function resetBulletinUi() {
  $('bulletinBtn').classList.remove('active');
  $('bulletinMeta').textContent = 'TOP OF HOUR · AUTO BROADCAST';
  philWrap.classList.remove('playing');
  animateVU(false); animateMeters(false);
}

function stopBulletin() {
  bulletinPlaying = false;
  preBulletin = null;
  bulletinPlayer.stop();
  resetBulletinUi();
  sigOut.textContent   = 'NONE';
  modeOut.textContent  = 'STANDBY';
  recvStat.innerHTML   = 'NO SIGNAL<span class="recv-cursor"></span>';
  recvDesc.textContent = 'Awaiting station selection';
  freqOut.textContent  = '-- -- -- --';
  errorStrip.classList.remove('show');
  clearNpw();
  addLog('BULLETIN TERMINATED', 'warn');
}

function playBulletin(auto) {
  if (!isLibrary() && streamPlayer?.playing) {
    preBulletin = { kind: 'station', station: currentStation, card: document.querySelector(`[data-call="${currentStation.call}"]`) };
  } else if (isLibrary() && filePlayer.active && queue.current) {
    preBulletin = { kind: 'library', at: filePlayer.currentTime };
  } else {
    preBulletin = null;
  }

  stopAll(true);
  bulletinPlaying = true;
  updateResume();
  $('bulletinBtn').classList.add('active');
  $('bulletinMeta').textContent = auto ? 'AUTO BROADCAST — TOP OF HOUR' : 'MANUAL INTERCEPT';
  recvStat.innerHTML   = 'BULLETIN<span class="recv-cursor"></span>';
  recvDesc.textContent = 'DISCOVERY RADIO NEWS BULLETIN';
  freqOut.textContent  = 'BULLETIN';
  sigOut.textContent   = 'RECEIVING';
  modeOut.textContent  = 'BULLETIN';
  philWrap.classList.add('playing');
  animateVU(true); animateMeters(true);
  npwArtist.textContent = 'DISCOVERY RADIO';
  npwTitle.textContent  = 'NEWS BULLETIN';
  npwAlbum.textContent  = '';
  showArt(null);
  addLog('BULLETIN INTERCEPT — DISCOVERY RADIO NEWS', 'hi');
  bulletinPlayer.play('/api/bulletin');
}

function endBulletin() {
  bulletinPlaying = false;
  bulletinPlayer.stop();
  updateResume();
  resetBulletinUi();
  const resume = preBulletin;
  preBulletin = null;
  if (!resume) { stopAll(true); return; }
  if (resume.kind === 'station') {
    addLog('RESUMING: ' + resume.station.call, 'ok');
    playStation(resume.station, resume.card);
  } else if (resume.kind === 'library') {
    addLog('RESUMING ARCHIVE PLAYBACK', 'ok');
    playQueue({ startAt: resume.at });
  } else {
    stopAll(true);
  }
}

function stopAll(quiet = false) {
  stopSources();
  updateSkipBtn();
  philWrap.classList.remove('playing');
  sigOut.textContent   = 'NONE';
  modeOut.textContent  = 'STANDBY';
  recvStat.innerHTML   = 'NO SIGNAL<span class="recv-cursor"></span>';
  recvDesc.textContent = 'Awaiting station selection';
  freqOut.textContent  = '-- -- -- --';
  errorStrip.classList.remove('show');
  allOff(); animateVU(false); animateMeters(false);
  clearNpw();
  stopNowPlaying();
  stopLibraryProgress();
  refreshLibraryPlaying();
  if (!quiet) addLog('TRANSMISSION TERMINATED BY OPERATOR', 'warn');
}

// ── RENDER STATIONS ──────────────────────────
let rowNum = 1;
function buildItem(st) {
  const li = document.createElement('li');
  li.className      = 'station-item' + (st.featured ? ' featured' : '');
  li.dataset.call   = st.call;
  li.dataset.tags   = st.tags.join(',');
  li.dataset.text   = (st.call + st.name + st.loc + st.tags.join(' ')).toLowerCase();
  const srcLabel    = st.streams.length > 1 ? st.streams.length + ' SRC' : '1 SRC';
  li.innerHTML = `
    <div class="row-num">${String(rowNum++).padStart(2, '0')}</div>
    <div class="station-body">
      <div class="station-call"><span class="tx-dot"></span>${st.call}</div>
      <div class="station-name">${st.name.toUpperCase()}</div>
      <div class="station-tags">${st.tags.join(' · ').toUpperCase()}</div>
      ${st.featured ? '<div class="featured-badge">★ LOCAL</div>' : ''}
    </div>
    <div class="station-right">
      <div class="station-freq">${st.freq}</div>
      <div class="station-loc">${st.loc}</div>
      <div class="station-loc" style="color:var(--white-faint);font-size:0.4rem;letter-spacing:.2em;">${srcLabel}</div>
    </div>
  `;
  li.addEventListener('click', () => playStation(st, li));
  return li;
}

// ── SEARCH & FILTER ──────────────────────────
let activeFilter = 'all';
document.querySelectorAll('.filter-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.filter-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    activeFilter = btn.dataset.filter;
    applyFilters();
  });
});
document.getElementById('searchInput').addEventListener('input', applyFilters);

function applyFilters() {
  const q = document.getElementById('searchInput').value.toLowerCase();
  document.querySelectorAll('.station-item').forEach(el => {
    const ok = (!q || el.dataset.text.includes(q)) &&
               (activeFilter === 'all' || el.dataset.tags.includes(activeFilter));
    el.style.display = ok ? '' : 'none';
  });
}

// ── CLOCKS ───────────────────────────────────
const missionStart = Date.now() - 42 * 24 * 60 * 60 * 1000; // 42 days into mission

function tick() {
  const now = new Date();
  const hh  = String(now.getUTCHours()).padStart(2, '0');
  const mm  = String(now.getUTCMinutes()).padStart(2, '0');
  const ss  = String(now.getUTCSeconds()).padStart(2, '0');
  document.getElementById('utcClock').textContent = hh + ':' + mm + ':' + ss;

  const elapsed = Math.floor((Date.now() - missionStart) / 1000);
  const metD = String(Math.floor(elapsed / 86400)).padStart(3, '0');
  const metH = String(Math.floor((elapsed % 86400) / 3600)).padStart(2, '0');
  const metM = String(Math.floor((elapsed % 3600) / 60)).padStart(2, '0');
  const metS = String(elapsed % 60).padStart(2, '0');
  document.getElementById('metClock').textContent = metD + ':' + metH + ':' + metM + ':' + metS;
}
tick();
setInterval(tick, 1000);

// ── STATION EDITOR ───────────────────────────
function loadUserStations() {
  try {
    const saved = localStorage.getItem('phil_stations');
    if (saved) {
      const parsed = JSON.parse(saved);
      if (parsed.us)   STATIONS.us   = parsed.us;
      if (parsed.intl) STATIONS.intl = parsed.intl;
    }
  } catch (e) {}
}

function saveUserStations() {
  try {
    localStorage.setItem('phil_stations', JSON.stringify({ us: STATIONS.us, intl: STATIONS.intl }));
  } catch (e) {}
}

function rebuildMainList() {
  ['us', 'intl'].forEach(key => {
    document.getElementById(key === 'us' ? 'usGrid' : 'intlGrid').innerHTML = '';
  });
  rowNum = 1;
  ['us', 'intl'].forEach(key => {
    const grid    = document.getElementById(key === 'us' ? 'usGrid' : 'intlGrid');
    const countEl = document.getElementById(key === 'us' ? 'usCount' : 'intlCount');
    STATIONS[key].forEach(st => grid.appendChild(buildItem(st)));
    if (countEl) countEl.textContent = String(STATIONS[key].length).padStart(2, '0') + ' SOURCES';
  });
}

let editingRegion = null, editingIndex = null;
let dragSrcEl = null;

const overlay      = document.getElementById('editorOverlay');
const editorList   = document.getElementById('editorList');
const formWrap     = document.getElementById('editorFormWrap');
const formTitle    = document.getElementById('editorFormTitle');
const editorStatus = document.getElementById('editorStatus');
const fRegion      = document.getElementById('fRegion');
const fCall        = document.getElementById('fCall');
const fName        = document.getElementById('fName');
const fLoc         = document.getElementById('fLoc');
const fFreq        = document.getElementById('fFreq');
const fDesc        = document.getElementById('fDesc');
const fTags        = document.getElementById('fTags');
const fStreams      = document.getElementById('fStreams');

document.getElementById('editDbBtn').addEventListener('click', () => {
  overlay.classList.add('open');
  renderEditorList();
  clearForm();
});
document.getElementById('editorClose').addEventListener('click', () => {
  overlay.classList.remove('open');
});
overlay.addEventListener('click', e => {
  if (e.target === overlay) overlay.classList.remove('open');
});
document.getElementById('editorAddBtn').addEventListener('click', () => {
  editingRegion = null; editingIndex = null;
  clearForm();
  formTitle.textContent = 'NEW STATION';
  document.querySelectorAll('.editor-list-item').forEach(el => el.classList.remove('selected'));
});
document.getElementById('editorSaveBtn').addEventListener('click', saveStation);
document.getElementById('editorCancelBtn').addEventListener('click', () => {
  clearForm();
  editingRegion = null; editingIndex = null;
  document.querySelectorAll('.editor-list-item').forEach(el => el.classList.remove('selected'));
});

function clearForm() {
  fRegion.value  = 'us';
  fCall.value    = '';
  fName.value    = '';
  fLoc.value     = '';
  fFreq.value    = '';
  fDesc.value    = '';
  fTags.value    = '';
  fStreams.value  = '';
  editorStatus.textContent = '';
  editorStatus.className   = 'editor-status';
  formTitle.textContent    = 'NEW STATION';
}

function renderEditorList() {
  editorList.innerHTML = '';
  ['us', 'intl'].forEach(region => {
    STATIONS[region].forEach((st, idx) => {
      const li = document.createElement('li');
      li.className = 'editor-list-item';
      li.draggable = true;
      li.dataset.region = region;
      li.dataset.idx    = idx;
      li.innerHTML = `
        <div class="eli-drag" title="Drag to reorder">⠿</div>
        <div style="flex:1;min-width:0;">
          <div class="eli-call">${st.call}</div>
          <div class="eli-loc">${st.loc}</div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="eli-badge">${region.toUpperCase()}</span>
          <button class="eli-delete" title="Remove station" data-region="${region}" data-idx="${idx}">✕</button>
        </div>
      `;
      li.addEventListener('click', e => {
        if (e.target.classList.contains('eli-delete') || e.target.classList.contains('eli-drag')) return;
        document.querySelectorAll('.editor-list-item').forEach(el => el.classList.remove('selected'));
        li.classList.add('selected');
        loadStationIntoForm(region, idx);
      });
      li.querySelector('.eli-delete').addEventListener('click', e => {
        e.stopPropagation();
        deleteStation(region, idx);
      });

      li.addEventListener('dragstart', e => {
        dragSrcEl = li;
        e.dataTransfer.effectAllowed = 'move';
        setTimeout(() => li.classList.add('dragging'), 0);
      });
      li.addEventListener('dragend', () => {
        li.classList.remove('dragging');
        document.querySelectorAll('.editor-list-item').forEach(el => el.classList.remove('drag-over'));
        dragSrcEl = null;
      });
      li.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
      li.addEventListener('dragenter', e => {
        e.preventDefault();
        if (dragSrcEl && li !== dragSrcEl) li.classList.add('drag-over');
      });
      li.addEventListener('dragleave', () => li.classList.remove('drag-over'));
      li.addEventListener('drop', e => {
        e.preventDefault();
        e.stopPropagation();
        li.classList.remove('drag-over');
        if (!dragSrcEl || dragSrcEl === li) return;
        const items = [...editorList.querySelectorAll('.editor-list-item')];
        const srcPos = items.indexOf(dragSrcEl);
        const tgtPos = items.indexOf(li);
        reorderStations(srcPos, tgtPos);
      });

      editorList.appendChild(li);
    });
  });
}

function reorderStations(srcPos, tgtPos) {
  const flat = [];
  ['us', 'intl'].forEach(region => {
    STATIONS[region].forEach(st => flat.push({ st, region }));
  });
  const [moved] = flat.splice(srcPos, 1);
  flat.splice(tgtPos, 0, moved);
  STATIONS.us   = flat.filter(x => x.region === 'us').map(x => x.st);
  STATIONS.intl = flat.filter(x => x.region === 'intl').map(x => x.st);
  saveUserStations();
  rebuildMainList();
  renderEditorList();
}

function loadStationIntoForm(region, idx) {
  const st = STATIONS[region][idx];
  editingRegion  = region;
  editingIndex   = idx;
  fRegion.value  = region;
  fCall.value    = st.call;
  fName.value    = st.name;
  fLoc.value     = st.loc;
  fFreq.value    = st.freq;
  fDesc.value    = st.desc;
  fTags.value    = st.tags.join(',');
  fStreams.value  = st.streams.join('\n');
  formTitle.textContent    = 'EDITING: ' + st.call;
  editorStatus.textContent = '';
  editorStatus.className   = 'editor-status';
}

function saveStation() {
  const call    = fCall.value.trim().toUpperCase();
  const name    = fName.value.trim();
  const loc     = fLoc.value.trim().toUpperCase();
  const freq    = fFreq.value.trim();
  const desc    = fDesc.value.trim();
  const tags    = fTags.value.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
  const streams = fStreams.value.split('\n').map(s => s.trim()).filter(Boolean);
  const region  = fRegion.value;

  if (!call || !name || !streams.length) {
    editorStatus.textContent = '⚠ CALL SIGN, NAME AND AT LEAST ONE STREAM URL REQUIRED';
    editorStatus.className   = 'editor-status err';
    return;
  }

  const station = { call, name, loc, freq, desc, tags, streams };

  if (editingRegion !== null && editingIndex !== null) {
    STATIONS[editingRegion][editingIndex] = station;
    if (editingRegion !== region) {
      STATIONS[editingRegion].splice(editingIndex, 1);
      STATIONS[region].push(station);
    }
  } else {
    STATIONS[region].push(station);
  }

  saveUserStations();
  rebuildMainList();
  renderEditorList();
  clearForm();
  editingRegion = null; editingIndex = null;
  editorStatus.textContent = '✓ STATION SAVED AND INDEXED';
  editorStatus.className   = 'editor-status ok';
  addLog('DB UPDATE: ' + call + ' ADDED/MODIFIED', 'ok');
}

function deleteStation(region, idx) {
  const st = STATIONS[region][idx];
  if (!confirm('Remove ' + st.call + ' from the database?')) return;
  STATIONS[region].splice(idx, 1);
  saveUserStations();
  rebuildMainList();
  renderEditorList();
  clearForm();
  addLog('DB UPDATE: ' + st.call + ' REMOVED', 'warn');
}

// ── CHATTERBOX VOX ───────────────────────────
let voxEnabled = false;
let replicateToken = localStorage.getItem('replicate_token') || '';

const voxBtn = document.getElementById('voxBtn');

voxBtn.addEventListener('click', e => {
  if (e.shiftKey) {
    replicateToken = '';
    localStorage.removeItem('replicate_token');
    voxEnabled = false;
    voxBtn.classList.remove('active');
    addLog('VOX: TOKEN CLEARED', 'warn');
    return;
  }
  if (!replicateToken) {
    const tok = prompt('CHATTERBOX VOX\n\nEnter your Replicate API token\n(stored locally, never transmitted except to api.replicate.com):');
    if (!tok || !tok.trim()) return;
    replicateToken = tok.trim();
    localStorage.setItem('replicate_token', replicateToken);
  }
  voxEnabled = !voxEnabled;
  voxBtn.classList.toggle('active', voxEnabled);
  addLog('VOX SYSTEM ' + (voxEnabled ? 'ONLINE' : 'OFFLINE'), voxEnabled ? 'ok' : 'warn');
});

async function speakAnnouncement(st) {
  if (!voxEnabled || !replicateToken) return;
  const text = `Tuning to ${st.call}. ${st.name}. Broadcasting from ${st.loc}.`;
  addLog('VOX: SYNTHESIZING...', 'hi');
  try {
    const res = await fetch('https://api.replicate.com/v1/models/resemble-ai/chatterbox/predictions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${replicateToken}`,
        'Content-Type': 'application/json',
        Prefer: 'wait=60'
      },
      body: JSON.stringify({ input: { text, exaggeration: 0.35, cfg_weight: 0.5 } })
    });
    if (!res.ok) {
      addLog('VOX: API ERROR ' + res.status, 'warn');
      return;
    }
    let pred = await res.json();

    // Poll if not complete yet (Prefer: wait timed out)
    while (pred.status !== 'succeeded' && pred.status !== 'failed') {
      await new Promise(r => setTimeout(r, 1500));
      const poll = await fetch(`https://api.replicate.com/v1/predictions/${pred.id}`, {
        headers: { Authorization: `Bearer ${replicateToken}` }
      });
      pred = await poll.json();
    }

    if (pred.status === 'failed') { addLog('VOX: GENERATION FAILED', 'warn'); return; }

    const audioUrl = Array.isArray(pred.output) ? pred.output[0] : pred.output;
    if (!audioUrl) { addLog('VOX: NO OUTPUT', 'warn'); return; }

    const ann = new Audio(audioUrl);
    ann.volume = Math.pow(currentVolume, 2);
    ann.play().catch(() => {});
    addLog('VOX: ANNOUNCEMENT TRANSMITTED', 'ok');
  } catch (e) {
    addLog('VOX: FAULT — ' + String(e.message).substring(0, 30), 'warn');
  }
}

// ── INIT ─────────────────────────────────────
loadUserStations();
rebuildMainList();

addLog('AUDIO RECEPTION SUBSYSTEM ONLINE', 'ok');
addLog('PHIL 9000 INTERFACE ACTIVE', 'ok');
addLog('CORS-FREE PLAYBACK ENGINE ACTIVE', 'ok');
addLog((STATIONS.us.length + STATIONS.intl.length) + ' BROADCAST SOURCES INDEXED');
addLog('AWAITING OPERATOR SELECTION');

document.getElementById('bulletinBtn').addEventListener('click', () => {
  if (bulletinPlaying) stopBulletin();
  else playBulletin(false);
});

// Auto-interrupt at the top of each hour
setInterval(() => {
  const now = new Date();
  if (now.getMinutes() === 0 && now.getHours() !== lastBulletinHour) {
    lastBulletinHour = now.getHours();
    if (!bulletinPlaying) autoBulletin();
  }
}, 5000);

// The server only has a bulletin from 7am to 11pm (it 404s an out-of-date
// one), so ask first and leave whatever is playing alone when there is none.
async function autoBulletin() {
  try {
    const res = await fetch('/api/bulletin', { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) { addLog('NO BULLETIN THIS HOUR', 'warn'); return; }
  } catch {
    addLog('NO BULLETIN THIS HOUR', 'warn');
    return;
  }
  if (!bulletinPlaying) playBulletin(true);
}

// ── LIBRARY MODE ─────────────────────────────
// The music library comes from Navidrome through /api/music, which needs a
// household or admin login. Each view has an address under #library:
//   #library (albums A–Z by artist)   #library/recent   #library/artists
//   #library/artist/<id>   #library/album/<id>   #library/search/<words>   #library/queue
// Browsing never changes what's playing: a song starts only from a play
// button (a row's ▶, ▶ PLAY, SHUFFLE) or a double-click on its row.
// Playback: one Queue; the library FilePlayer plays queue.current and buffers
// the next track in the last 20 s so it starts without a gap. The queue and
// the position are saved in localStorage and offered as RESUME next time.
const QUEUE_KEY = 'discovery_library_queue';
const savedQueue = (() => { try { return JSON.parse(localStorage.getItem(QUEUE_KEY)) || {}; } catch { return {}; } })();
const queue = Queue.from(savedQueue);
let resumeAt = savedQueue.at || 0;          // where RESUME starts the current song (seconds)
let libLocked = false;                      // Navidrome told this song is playing
let libLoggedLock = false;                  // first 'playing' of this load logged
let libSub = null;                          // the #library/... route on screen
let libRenderId = 0;                        // newest render wins
const libLists = new Map();                 // song lists the screen's buttons act on
const libBody = $('libBody'), libSearch = $('libSearch');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const enc = encodeURIComponent;

function saveQueue() {
  if (isLibrary() && filePlayer.active) {
    resumeAt = Math.floor(filePlayer.currentTime);
    if (isEpisode(queue.current)) noteEpisode(queue.current, resumeAt);
  }
  try { localStorage.setItem(QUEUE_KEY, JSON.stringify({ ...queue.toJSON(), at: resumeAt })); } catch { /* full or blocked */ }
  $('libQueueCount').textContent = queue.length || '';
  updateResume();
}

function updateResume() {
  const song = queue.current;
  const show = !!song && !(isLibrary() && (filePlayer.active || bulletinPlaying));
  $('libResume').hidden = !show;
  if (show) $('libResumeText').textContent = `${song.title} — ${song.artist || ''}${resumeAt ? ' · ' + fmtTime(resumeAt) : ''}`;
}

// Highlight the song that is playing, wherever it appears on screen (library or shows).
function refreshLibraryPlaying() {
  const id = isLibrary() && filePlayer.active ? queue.current?.id : null;
  const paused = filePlayer.state === 'paused';
  document.querySelectorAll('#libBody .lib2-track[data-song], #showsBody .lib2-track[data-song]').forEach(el => {
    el.classList.toggle('playing', !!id && el.dataset.song === id);
    el.classList.toggle('paused', !!id && el.dataset.song === id && paused);
  });
  libBody.querySelectorAll('.lib2-track[data-qi]').forEach(el => el.classList.toggle('current', +el.dataset.qi === queue.index));
  updateResume();
}

// ── playback ──
function playQueue({ startAt = 0 } = {}) {
  const song = queue.current;
  if (!song) return;
  resumeAt = startAt;
  const url = music.streamUrl(song.id);
  errorStrip.classList.remove('show');
  stopNowPlaying();
  if (streamPlayer) { streamPlayer.stop(); streamPlayer = null; }
  allOff();
  currentStation = { call: 'LIBRARY', name: song.artist || '', loc: song.album || 'LIBRARY', freq: 'FILE',
    desc: song.title, tags: [], streams: [url] };
  updateSkipBtn();

  recvStat.innerHTML   = esc(song.title.toUpperCase()) + '<span class="recv-cursor"></span>';
  freqOut.textContent  = 'FILE';
  sigOut.textContent   = 'LOADING';
  modeOut.textContent  = 'BUFFERING';
  philWrap.classList.remove('playing');
  animateVU(false); animateMeters(false);
  updateNpw(song.artist, song.title, song.album, music.coverUrl(song.coverArt, 300));
  addLog('ACCESSING ARCHIVE: ' + (song.artist || '').substring(0, 22).toUpperCase(), 'hi');
  addLog(`TRACK ${queue.index + 1}/${queue.length}: ` + song.title.substring(0, 26).toUpperCase());

  libLoggedLock = false;
  libLocked = startAt > 0;    // a resumed song was already announced to Navidrome
  filePlayer.play(url, { startAt });
  startLibraryProgress();
  saveQueue();
  refreshLibraryPlaying();
}

// Counts a play in Navidrome once most of a song was heard.
function scrobbleIfHeard(force = false) {
  const song = queue.current;
  if (!song || !isLibrary()) return;
  const t = filePlayer.currentTime, d = filePlayer.duration || song.duration || 0;
  if (force || (d && t >= Math.min(d / 2, 240))) music.scrobble(song.id, true);
}

function playQueueNext() {
  if (!queue.hasNext) return false;
  queue.next();
  playQueue();
  return true;
}

function libraryComplete(msg) {
  philWrap.classList.remove('playing');
  sigOut.textContent  = 'COMPLETE';
  modeOut.textContent = 'STANDBY';
  animateVU(false);
  animateMeters(false);
  addLog(msg, 'ok');
}

filePlayer.addEventListener('log', e => addLog(e.detail.msg, e.detail.cls));
filePlayer.addEventListener('state', e => {
  if (!isLibrary()) return;
  const { state } = e.detail;
  if (state === 'playing') {
    philWrap.classList.add('playing');
    sigOut.textContent  = 'LOCKED';
    modeOut.textContent = 'RECEIVING';
    errorStrip.classList.remove('show');
    animateVU(true);
    animateMeters(true);
    if (!libLocked) {
      libLocked = true;
      if (queue.current) music.scrobble(queue.current.id, false);   // "now playing"
    }
    if (!libLoggedLock) { libLoggedLock = true; addLog('ARCHIVE PLAYBACK LOCKED', 'ok'); }
  } else if (state === 'paused') {
    philWrap.classList.remove('playing');
    modeOut.textContent = 'PAUSED';
    animateVU(false);
    animateMeters(false);
    saveQueue();
  } else if (state === 'ended') {
    scrobbleIfHeard(true);
    if (isEpisode(queue.current)) { noteEpisode(queue.current, 0, true); refreshShows(); }
    if (!playQueueNext()) {
      filePlayer.stop();
      stopLibraryProgress();
      resumeAt = 0;
      saveQueue();
      libraryComplete('QUEUE COMPLETE');
    }
  } else if (state === 'fault') {
    onAllFailed(currentStation);
  }
  updateTransportBtn();
  refreshLibraryPlaying();
});

// ── views ──
const cover = (id, size = 300) => id
  ? `<img src="${esc(music.coverUrl(id, size))}" alt="" loading="lazy">`
  : '<span class="lib2-noart">♪</span>';
// A missing cover becomes the placeholder note.
libBody.addEventListener('error', e => {
  if (e.target.tagName !== 'IMG') return;
  const ph = document.createElement('span');
  ph.className = 'lib2-noart';
  ph.textContent = '♪';
  e.target.replaceWith(ph);
}, true);

const albumTile = a => `
  <a class="lib2-tile" href="#library/album/${enc(a.id)}">
    <div class="lib2-cover">${cover(a.coverArt)}</div>
    <div class="lib2-tile-title">${esc(a.name)}</div>
    <div class="lib2-tile-sub">${esc(a.artist)}${a.year ? ' · ' + a.year : ''}</div>
  </a>`;

const totalTime = songs => {
  const s = songs.reduce((n, x) => n + (x.duration || 0), 0);
  return s >= 3600 ? `${Math.floor(s / 3600)} HR ${Math.round(s % 3600 / 60)} MIN` : `${Math.max(1, Math.round(s / 60))} MIN`;
};

// listKey names a song list registered in libLists; showAlbum/showArtist add links.
function trackRows(songs, listKey, { showArtist = false, showAlbum = false, numbers = 'track' } = {}) {
  return songs.map((t, i) => {
    const sub = [
      showArtist || showAlbum ? (t.artistId ? `<a href="#library/artist/${enc(t.artistId)}">${esc(t.artist)}</a>` : esc(t.artist)) : '',
      showAlbum && t.album ? (t.albumId ? `<a href="#library/album/${enc(t.albumId)}">${esc(t.album)}</a>` : esc(t.album)) : '',
    ].filter(Boolean).join(' · ');
    const num = numbers === 'track' ? (t.track || i + 1) : i + 1;
    return `
    <div class="lib2-track" data-song="${esc(t.id)}" data-dbl="play" data-list="${listKey}" data-i="${i}">
      <span class="lib2-track-num"><span>${num}</span><button class="lib2-play" data-act="play" data-list="${listKey}" data-i="${i}" title="Play" aria-label="Play"></button></span>
      <span class="lib2-track-main"><div class="lib2-track-title">${esc(t.title)}</div>${sub ? `<div class="lib2-track-sub">${sub}</div>` : ''}</span>
      <span class="lib2-track-dur">${fmtTime(t.duration)}</span>
      <button class="lib2-icon" data-act="add-one" data-list="${listKey}" data-i="${i}" title="Add to queue">＋</button>
    </div>`;
  }).join('');
}

const listButtons = key => `
  <div class="lib2-actions">
    <button class="lib2-btn primary" data-act="play" data-list="${key}" data-i="0">▶ PLAY</button>
    <button class="lib2-btn" data-act="shuffle" data-list="${key}">⤮ SHUFFLE</button>
    <button class="lib2-btn" data-act="next" data-list="${key}">↳ PLAY NEXT</button>
    <button class="lib2-btn" data-act="add" data-list="${key}">＋ QUEUE</button>
  </div>`;

const ALBUM_PAGE = 60;
async function viewAlbums(type, title) {
  const albums = await music.albums({ type, size: ALBUM_PAGE });
  if (!albums.length) return `<div class="lib2-msg">THE ARCHIVE IS EMPTY</div>`;
  return `
    <div class="lib2-h"><span class="lib2-h-title">${title}</span></div>
    <div class="lib2-grid" id="libGrid">${albums.map(albumTile).join('')}</div>
    ${albums.length === ALBUM_PAGE ? `<button class="lib2-btn lib2-more" data-act="more" data-type="${type}" data-offset="${ALBUM_PAGE}">LOAD MORE</button>` : ''}`;
}

async function viewArtists() {
  const artists = await music.artists();
  const groups = new Map();
  for (const a of artists) {
    const ch = (a.name || '#').replace(/^the\s+/i, '')[0]?.toUpperCase() || '#';
    const letter = /[A-Z]/.test(ch) ? ch : '#';
    if (!groups.has(letter)) groups.set(letter, []);
    groups.get(letter).push(a);
  }
  const letters = [...groups.keys()].sort();
  return `
    <div class="lib2-h"><span class="lib2-h-title">Artists</span><span class="lib2-h-meta">${artists.length}</span></div>
    <div class="lib2-letters">${letters.map(l => `<a href="#" data-act="letter" data-letter="${l}">${l}</a>`).join('')}</div>
    ${letters.map(l => `
      <div class="lib2-letter" id="libLetter-${l === '#' ? 'num' : l}">${l}</div>
      <div class="lib2-artists">${groups.get(l).map(a => `
        <a class="lib2-artist" href="#library/artist/${enc(a.id)}"><span>${esc(a.name)}</span><span>${a.albumCount ?? ''}</span></a>`).join('')}
      </div>`).join('')}`;
}

// ‹ BACK on artist and album pages: the page before when there is one in this
// visit, otherwise up a level (album → its artist, artist → Artists).
const backButton = (up, upName) => `<button class="lib2-back" data-act="back" data-up="${esc(up)}">‹ ${libPage?.depth ? 'BACK' : esc(upName)}</button>`;

async function viewArtist(id) {
  const artist = await music.artist(id);
  const albums = (artist.album || []).slice().sort((a, b) => (a.year || 9999) - (b.year || 9999) || a.name.localeCompare(b.name));
  return `
    ${backButton('#library/artists', 'ARTISTS')}
    <div class="lib2-h"><span class="lib2-h-title">${esc(artist.name)}</span><span class="lib2-h-meta">${albums.length} ALBUM${albums.length === 1 ? '' : 'S'}</span></div>
    <div class="lib2-grid">${albums.map(albumTile).join('')}</div>`;
}

async function viewAlbum(id) {
  const album = await music.album(id);
  const songs = album.song || [];
  libLists.set('album', songs);
  const discs = new Set(songs.map(s => s.discNumber || 1));
  let rows;
  if (discs.size > 1) {
    rows = [...discs].sort((a, b) => a - b).map(d => {
      const idx = songs.map((s, i) => [s, i]).filter(([s]) => (s.discNumber || 1) === d);
      return `<div class="lib2-disc">DISC ${d}</div><div class="lib2-tracks">${idx.map(([s, i]) =>
        trackRows([s], 'album', { showArtist: s.artist !== album.artist }).replace(/data-i="0"/g, `data-i="${i}"`)).join('')}</div>`;
    }).join('');
  } else {
    rows = `<div class="lib2-tracks">${songs.map((s, i) =>
      trackRows([s], 'album', { showArtist: s.artist !== album.artist }).replace(/data-i="0"/g, `data-i="${i}"`)).join('')}</div>`;
  }
  const meta = [album.year, album.genre, `${songs.length} TRACK${songs.length === 1 ? '' : 'S'}`, totalTime(songs)].filter(Boolean).join(' · ');
  return `
    ${album.artistId ? backButton(`#library/artist/${enc(album.artistId)}`, album.artist || 'ARTIST') : backButton('#library', 'ALBUMS')}
    <div class="lib2-album-head">
      <div class="lib2-cover">${cover(album.coverArt, 600)}</div>
      <div class="lib2-album-info">
        <div class="lib2-kicker">ALBUM</div>
        <div class="lib2-album-title">${esc(album.name)}</div>
        ${album.artistId ? `<a class="lib2-album-artist" href="#library/artist/${enc(album.artistId)}">${esc(album.artist)}</a>` : `<div class="lib2-album-artist">${esc(album.artist)}</div>`}
        <div class="lib2-album-meta">${esc(meta)}</div>
        ${listButtons('album')}
      </div>
    </div>
    ${rows}`;
}

async function viewSearch(q) {
  if (q.trim().length < 2) return `<div class="lib2-msg">TYPE AT LEAST TWO LETTERS</div>`;
  const r = await music.search(q);
  libLists.set('search', r.songs);
  if (!r.artists.length && !r.albums.length && !r.songs.length) return `<div class="lib2-msg">NO MATCHES FOR “${esc(q)}”</div>`;
  return `
    ${r.artists.length ? `<div class="lib2-h"><span class="lib2-h-title">Artists</span></div>
      <div class="lib2-artists">${r.artists.map(a => `<a class="lib2-artist" href="#library/artist/${enc(a.id)}"><span>${esc(a.name)}</span><span>${a.albumCount ?? ''}</span></a>`).join('')}</div>` : ''}
    ${r.albums.length ? `<div class="lib2-section"><div class="lib2-h"><span class="lib2-h-title">Albums</span></div>
      <div class="lib2-grid">${r.albums.map(albumTile).join('')}</div></div>` : ''}
    ${r.songs.length ? `<div class="lib2-section"><div class="lib2-h"><span class="lib2-h-title">Tracks</span><span class="lib2-h-meta">${r.songs.length}</span></div>
      <div class="lib2-tracks">${trackRows(r.songs, 'search', { showAlbum: true, numbers: 'index' })}</div></div>` : ''}`;
}

function viewQueue() {
  if (!queue.length) return `<div class="lib2-msg">THE QUEUE IS EMPTY — PLAY OR ＋ AN ALBUM OR TRACK</div>`;
  const rows = queue.songs.map((t, i) => `
    <div class="lib2-track${i === queue.index ? ' current' : ''}" data-qi="${i}" data-song="${esc(t.id)}" data-dbl="jump" data-i="${i}">
      <span class="lib2-track-num"><span>${i + 1}</span><button class="lib2-play" data-act="jump" data-i="${i}" title="Play" aria-label="Play"></button></span>
      <span class="lib2-track-main"><div class="lib2-track-title">${esc(t.title)}</div><div class="lib2-track-sub">${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</div></span>
      <span class="lib2-track-dur">${fmtTime(t.duration)}</span>
      <button class="lib2-icon" data-act="remove" data-i="${i}" title="Remove">✕</button>
    </div>`).join('');
  return `
    <div class="lib2-h"><span class="lib2-h-title">Queue</span><span class="lib2-h-meta">${queue.length} TRACKS · ${totalTime(queue.songs)}</span></div>
    <div class="lib2-actions" style="margin:0 0 1rem"><button class="lib2-btn" data-act="clear">CLEAR QUEUE</button></div>
    <div class="lib2-tracks">${rows}</div>`;
}

function loginView() {
  return `
    <div class="lib2-login">
      <div class="lib2-login-title">THE ARCHIVE NEEDS A LOGIN</div>
      <form data-form="login">
        <input type="password" autocomplete="current-password" placeholder="PASSWORD" aria-label="Password">
        <button class="lib2-btn primary">UNLOCK</button>
      </form>
      <div class="lib2-login-msg"></div>
    </div>`;
}

function libView(sub) {
  const [view, ...rest] = sub.split('/');
  const arg = (() => { try { return decodeURIComponent(rest.join('/')); } catch { return rest.join('/'); } })();
  const tab = { '': 'albums', recent: 'recent', artists: 'artists', artist: 'artists', queue: 'queue' }[view] || '';
  document.querySelectorAll('[data-lib-tab]').forEach(a => a.classList.toggle('active', a.dataset.libTab === tab));
  if (document.activeElement !== libSearch) libSearch.value = view === 'search' ? arg : '';
  return [view, arg];
}

// The window scrolls, not the library. A new page starts with the library's
// top in view; a page come back to returns to where it was.
const libTop = () => Math.max(0, $('libraryPanel').getBoundingClientRect().top + window.scrollY);
function libScrollTo(y) {
  if (y == null) { if (window.scrollY > libTop()) window.scrollTo(0, libTop()); }
  else window.scrollTo(0, y);
}

// sub: what follows '#library/' in the address ('' for the album grid).
// scroll: where to put the window once it's drawn (default: the library's top).
// A redraw of the page on screen (queue changes, retry, login) stays put.
async function libRoute(sub = libSub ?? '', { scroll } = {}) {
  const redraw = sub === libSub && scroll == null;
  libSub = sub;
  if (libPage) libPage.ready = false;
  const [view, arg] = libView(sub);
  const builders = {
    '': () => viewAlbums('alphabeticalByArtist', 'Albums'),
    recent: () => viewAlbums('newest', 'Recently added'),
    artists: viewArtists,
    artist: () => viewArtist(arg),
    album: () => viewAlbum(arg),
    search: () => viewSearch(arg),
    queue: viewQueue,
  };
  const build = builders[view] || builders[''];
  const id = ++libRenderId;
  if (view !== 'queue') libBody.innerHTML = '<div class="lib2-msg">ACCESSING ARCHIVE…</div>';
  try {
    const html = await build();
    if (id !== libRenderId) return;
    libBody.innerHTML = html;
    if (libPage) libPage.ready = view !== 'queue';   // the queue changes: always redrawn
    if (!redraw && (view !== 'search' || scroll != null)) libScrollTo(scroll);
  } catch (e) {
    if (id !== libRenderId) return;
    if (e.needsLogin) { libBody.innerHTML = loginView(); libBody.querySelector('input')?.focus(); return; }
    const msg = e.status === 503 ? 'LIBRARY NOT CONNECTED ON THE SERVER' : e.status === 404 ? 'NOT FOUND' : 'ARCHIVE UNAVAILABLE';
    libBody.innerHTML = `<div class="lib2-msg err">${msg}<br><button class="lib2-btn" data-act="retry">RETRY</button></div>`;
    addLog('LIBRARY: ' + (e.message || e).toString().substring(0, 40).toUpperCase(), 'err');
  }
  refreshLibraryPlaying();
}

// ── back and forward ──
// Each library page's history entry gets a key (history.state.lib). Leaving a
// page keeps what was on screen (HTML, song lists, scroll) under that key, so
// Back, Forward or ‹ BACK show it as it was, LOAD MORE albums included.
// depth counts the library pages before it in this visit.
const LIB_KEEP = 30;
const libPages = new Map();   // key -> { html, lists, scroll, sub }
let libPage = null;           // { key, depth, ready } for the page on screen

function keepLibPage() {
  if (!libPage) return;
  libPages.delete(libPage.key);
  libPages.set(libPage.key, { html: libPage.ready ? libBody.innerHTML : null, lists: new Map(libLists), scroll: window.scrollY, sub: libSub });
  while (libPages.size > LIB_KEEP) libPages.delete(libPages.keys().next().value);
}

function enterLibPage(sub) {
  const from = libPage;
  keepLibPage();
  let entry = history.state?.lib;
  if (!entry?.key) {
    entry = { key: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, depth: from ? from.depth + 1 : 0 };
    history.replaceState({ ...history.state, lib: entry }, '');
  }
  libPage = { key: entry.key, depth: entry.depth, ready: false };
  const kept = libPages.get(entry.key);
  if (kept?.html != null && kept.sub === sub) {
    libRenderId++;   // drop a page still loading
    libSub = sub;
    libView(sub);
    libLists.clear();
    kept.lists.forEach((v, k) => libLists.set(k, v));
    libBody.innerHTML = kept.html;
    libPage.ready = true;
    libScrollTo(kept.scroll);
    refreshLibraryPlaying();
  } else {
    libRoute(sub, { scroll: kept?.sub === sub ? kept.scroll : undefined });
  }
}

function leaveLibrary() {
  keepLibPage();
  libPage = null;
}

// ── actions (one listener for every button and row in the library) ──
libBody.addEventListener('click', async e => {
  const el = e.target.closest('[data-act]');
  if (!el || e.target.closest('a[href^="#library/"]')) return;
  libAction(el.dataset.act, el, e);
});

// Double-click a song's row to play it (a single click does nothing, so
// browsing can't stop the song that's on).
libBody.addEventListener('dblclick', e => {
  const row = e.target.closest('.lib2-track[data-dbl]');
  if (!row || e.target.closest('button, a')) return;
  window.getSelection()?.removeAllRanges();
  libAction(row.dataset.dbl, row, e);
});

async function libAction(act, el, e) {
  const { list, i } = el.dataset;
  const songs = libLists.get(list) || [];
  const n = +i || 0;
  // The second click of a double-click on a play button would pause what it just started.
  if (e.type === 'click' && e.detail > 1 && ['play', 'jump', 'shuffle'].includes(act)) return;
  switch (act) {
    case 'back':
      if (libPage?.depth) history.back(); else location.hash = el.dataset.up;
      break;
    case 'play':
      if (isLibrary() && filePlayer.active && queue.current?.id === songs[n]?.id && el.closest('.lib2-track')) { filePlayer.toggle(); return; }
      scrobbleIfHeard();
      queue.set(songs, n); playQueue(); break;
    case 'shuffle': scrobbleIfHeard(); queue.set(shuffled(songs), 0); playQueue(); break;
    case 'add': queue.add(songs); saveQueue(); addLog(`QUEUED ${songs.length} TRACKS`, 'ok'); break;
    case 'next': queue.playNext(songs); saveQueue(); addLog(`${songs.length} TRACKS UP NEXT`, 'ok'); break;
    case 'add-one': e.stopPropagation(); queue.add([songs[n]]); saveQueue(); addLog('QUEUED: ' + (songs[n]?.title || '').substring(0, 28).toUpperCase(), 'ok'); break;
    case 'jump':
      if (n === queue.index && isLibrary() && filePlayer.active) { filePlayer.toggle(); return; }
      scrobbleIfHeard(); queue.jump(n); playQueue(); libRoute(); break;
    case 'remove': {
      e.stopPropagation();
      const wasCurrent = n === queue.index && isLibrary() && filePlayer.active;
      queue.remove(n);
      if (wasCurrent) { if (queue.current) playQueue(); else stopAll(true); }
      saveQueue(); libRoute(); break;
    }
    case 'clear':
      if (isLibrary() && filePlayer.active) stopAll(true);
      queue.clear(); resumeAt = 0; saveQueue(); libRoute(); break;
    case 'more': {
      el.disabled = true;
      const offset = +el.dataset.offset;
      try {
        const more = await music.albums({ type: el.dataset.type, size: ALBUM_PAGE, offset });
        $('libGrid')?.insertAdjacentHTML('beforeend', more.map(albumTile).join(''));
        if (more.length < ALBUM_PAGE) el.remove(); else { el.dataset.offset = offset + ALBUM_PAGE; el.disabled = false; }
      } catch { el.disabled = false; }
      break;
    }
    case 'letter':
      e.preventDefault();
      $(`libLetter-${el.dataset.letter === '#' ? 'num' : el.dataset.letter}`)?.scrollIntoView({ behavior: 'smooth' });
      break;
    case 'retry': libRoute(); break;
  }
}

$('libResume').addEventListener('click', e => {
  if (e.target.closest('[data-act="resume"]') && queue.current) playQueue({ startAt: resumeAt });
});

// The login form in the library or shows panel; after it, redraw that panel.
for (const [body, redraw] of [[libBody, () => libRoute()], [$('showsBody'), () => renderShows()]]) {
  body.addEventListener('submit', async e => {
    const form = e.target.closest('[data-form="login"]');
    if (!form) return;
    e.preventDefault();
    const input = form.querySelector('input'), msg = body.querySelector('.lib2-login-msg');
    msg.textContent = 'VERIFYING…';
    const { ok, status } = await api.login(input.value).catch(() => ({ ok: false, status: 0 }));
    if (!ok) { msg.textContent = status === 429 ? 'TOO MANY ATTEMPTS — TRY LATER' : 'ACCESS DENIED'; input.select(); return; }
    addLog('OPERATOR AUTHENTICATED', 'ok');
    redraw();
  });
}

// Search as you type; the address follows (#library/search/<words>) without
// piling up history entries.
let searchTimer = null;
libSearch.addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    const q = libSearch.value.trim();
    const target = q ? '#library/search/' + enc(q) : '#library';
    if (location.hash.startsWith('#library/search/')) { history.replaceState(history.state, '', target); libRoute(target.replace(/^#library\/?/, '')); }
    else location.hash = target;
  }, 300);
});

$('libQueueCount').textContent = queue.length || '';
updateResume();

// ── LIBRARY PROGRESS BAR ──────────────────────
const libProgressRow   = $('libProgressRow');
const libProgressTrack = $('libProgressTrack');
const libProgressFill  = $('libProgressFill');
const libElapsed       = $('libElapsed');
const libDuration      = $('libDuration');

function fmtTime(s) {
  if (s == null || !isFinite(s) || s < 0) return '—';
  const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), sec = Math.floor(s % 60);
  const mmss = String(sec).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${mmss}` : `${m}:${mmss}`;
}

function startLibraryProgress() {
  libProgressRow.style.display = '';
  libProgressFill.style.width  = '0%';
  libElapsed.textContent       = '0:00';
  libDuration.textContent      = '—';
}

function stopLibraryProgress() {
  libProgressRow.style.display = 'none';
  libProgressFill.style.width  = '0%';
  libElapsed.textContent       = '0:00';
  libDuration.textContent      = '—';
}

let lastQueueSave = 0;
setInterval(() => {
  if (!isLibrary() || !filePlayer.active) return;
  const cur = filePlayer.currentTime, dur = filePlayer.duration;
  libElapsed.textContent = fmtTime(cur);
  libDuration.textContent = fmtTime(dur);
  libProgressFill.style.width = (isFinite(dur) && dur > 0) ? (cur / dur * 100) + '%' : '0%';
  // Buffer the next song near the end so it starts without a gap.
  if (isFinite(dur) && dur - cur < 20 && queue.upNext) filePlayer.preload(music.streamUrl(queue.upNext.id));
  if (isEpisode(queue.current)) tickEpisodeRow(queue.current.id, cur, dur);
  if (Date.now() - lastQueueSave > 5000) { lastQueueSave = Date.now(); saveQueue(); }
}, 500);

libProgressTrack.addEventListener('click', e => {
  if (!isLibrary() || !filePlayer.active) return;
  const dur = filePlayer.duration;
  if (!isFinite(dur) || dur <= 0) return;
  const rect = libProgressTrack.getBoundingClientRect();
  filePlayer.seek(((e.clientX - rect.left) / rect.width) * dur);
});

const libPlayPauseBtn = $('libPlayPauseBtn');
const libPrevBtn      = $('libPrevBtn');
const libNextBtn      = $('libNextBtn');

function updateTransportBtn() {
  if (!isLibrary()) return;
  libPlayPauseBtn.textContent = filePlayer.state === 'paused' ? '▶' : '⏸';
}

libPlayPauseBtn.addEventListener('click', () => {
  if (isLibrary() && filePlayer.active) filePlayer.toggle();
});

libPrevBtn.addEventListener('click', () => {
  if (!isLibrary() || !queue.current) return;
  if (filePlayer.currentTime > 3 || !queue.hasPrev) { filePlayer.seek(0); return; }
  queue.prev();
  playQueue();
});

libNextBtn.addEventListener('click', () => {
  if (!isLibrary() || !queue.hasNext) return;
  scrobbleIfHeard();
  playQueueNext();
});

// ── WJC3 MODE ────────────────────────────────
// What's on WJC3, whether or not you're listening: polls AzuraCast while the
// mode is on screen. TUNE IN plays the WJC3 station like the station list does.
const WJC3_DEFAULT = {
  call: 'WJC3', name: 'WJC3 Radio', loc: 'LOCAL', tags: ['jazz'], freq: 'LOCAL', desc: 'Local Library Stream',
  nowPlayingUrl: 'https://radio.ravijankar.com/api/nowplaying/jc3_radio',
  streams: ['https://radio.ravijankar.com/listen/jc3_radio/radio.mp3'],
};
// The station list's entry if there is one (it may have been edited), else the default.
const wjc3Station = () => [...STATIONS.us, ...STATIONS.intl].find(s => s.call === 'WJC3') || WJC3_DEFAULT;
const wjc3Active = () => currentStation?.call === 'WJC3' && !!streamPlayer?.active;

const wjc3El = {
  status: $('wjc3Status'), listeners: $('wjc3Listeners'), art: $('wjc3Art'), artPh: $('wjc3ArtPlaceholder'),
  title: $('wjc3Title'), artist: $('wjc3Artist'), album: $('wjc3Album'),
  elapsed: $('wjc3Elapsed'), duration: $('wjc3Duration'), fill: $('wjc3Fill'),
  tune: $('wjc3Tune'), skip: $('wjc3Skip'), history: $('wjc3History'),
};
let wjc3Song = { elapsed: 0, duration: 0, at: 0 };
const escHtml = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

const wjc3Poller = createPoller({
  everyMs: 10000,
  fetchNow: async () => {
    const r = await fetch(homeUrl(wjc3Station().nowPlayingUrl || WJC3_DEFAULT.nowPlayingUrl), { cache: 'no-store' });
    if (!r.ok) throw new Error('now playing ' + r.status);
    return r.json();
  },
  onData: renderWjc3,
  onError: () => { wjc3El.status.textContent = 'NO DATA'; wjc3El.status.className = ''; },
});

function renderWjc3(d) {
  const online = d?.is_online !== false;
  wjc3El.listeners.textContent = d?.listeners?.current ?? '—';
  const np = d?.now_playing, song = np?.song;
  wjc3El.title.textContent = online ? (song?.title || '—') : 'STATION OFFLINE';
  wjc3El.artist.textContent = online ? (song?.artist || '—') : '—';
  wjc3El.album.textContent = online ? (song?.album || '') : '';
  const art = online && song?.art;
  wjc3El.art.hidden = !art;
  wjc3El.artPh.hidden = !!art;
  if (art && wjc3El.art.src !== art) { wjc3El.art.onerror = () => { wjc3El.art.hidden = true; wjc3El.artPh.hidden = false; }; wjc3El.art.src = art; }
  wjc3Song = { elapsed: np?.elapsed || 0, duration: online ? (np?.duration || 0) : 0, at: Date.now() };
  wjc3El.duration.textContent = wjc3Song.duration ? fmtTime(wjc3Song.duration) : '—';
  tickWjc3();
  wjc3El.history.innerHTML = (d?.song_history || []).slice(0, 8).map(h => `
    <li>
      <span class="h-time">${new Date(h.played_at * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
      ${h.song?.art ? `<img class="h-art" src="${escHtml(h.song.art)}" alt="" loading="lazy">` : ''}
      <span class="h-text"><span class="h-title">${escHtml(h.song?.title)}</span> — ${escHtml(h.song?.artist)}</span>
    </li>`).join('');
  wjc3El.status.dataset.online = online ? '1' : '';
  refreshWjc3Controls();
}

function tickWjc3() {
  if (!wjc3Song.duration) { wjc3El.fill.style.width = '0%'; wjc3El.elapsed.textContent = '—'; return; }
  const t = Math.min(wjc3Song.duration, wjc3Song.elapsed + (Date.now() - wjc3Song.at) / 1000);
  wjc3El.fill.style.width = (t / wjc3Song.duration * 100) + '%';
  wjc3El.elapsed.textContent = fmtTime(t);
}
setInterval(() => { if (!$('wjc3Panel').hidden) tickWjc3(); }, 1000);

function refreshWjc3Controls() {
  const active = wjc3Active();
  const locked = active && streamPlayer.playing;
  wjc3El.tune.textContent = active ? '■ DISENGAGE' : '▶ TUNE IN';
  wjc3El.tune.classList.toggle('engaged', active);
  wjc3El.skip.disabled = !locked;
  const online = wjc3El.status.dataset.online;
  const [text, cls] = locked ? ['RECEIVING', 'on-air']
    : active ? ['ACQUIRING', '']
    : online === '1' ? ['ON AIR', 'on-air']
    : online === '' ? ['OFF AIR', 'off-air'] : ['—', ''];
  wjc3El.status.textContent = text;
  wjc3El.status.className = cls;
}

wjc3El.tune.addEventListener('click', () => {
  if (wjc3Active()) { stopAll(); return; }
  const st = wjc3Station();
  playStation(st, document.querySelector(`[data-call="${st.call}"]`));
});
wjc3El.skip.addEventListener('click', skip);

// ── SHOWS MODE ───────────────────────────────
// Saved radio broadcasts: radio-tracklist's fetch_shows.py downloads episodes
// into Library/Radio Shows/<show>/ and tags each show as one album, genre
// "Radio Show", so Navidrome lists them. Each show lists its episodes newest
// first. An episode plays through the library's FilePlayer like a song (one
// episode becomes the queue), so the bulletin, RESUME, the Dock menu and the
// progress bar all work; where each episode was left is kept per episode in
// localStorage (discovery_show_progress), so PLAY picks up there.
const SHOW_KEY = 'discovery_show_progress';
const SHOW_LATEST = 6;                      // episodes shown before ALL EPISODES
const showsBody = $('showsBody');
const showProgress = (() => { try { return JSON.parse(localStorage.getItem(SHOW_KEY)) || {}; } catch { return {}; } })();
const showsExpanded = new Set();            // shows with every episode open
const showLists = new Map();                // album id -> { album, episodes } on screen
let showsRenderId = 0;

function isEpisode(song) { return song?.genre === RADIO_SHOW_GENRE; }

// at: seconds in; heard: listened to the end (or marked so). Near the end counts as heard.
function noteEpisode(song, at, heard) {
  const d = song.duration || 0;
  const done = heard ?? (d > 0 && at >= d - 60);
  if (!done && at < 10) delete showProgress[song.id];
  else showProgress[song.id] = done ? { done: true } : { at };
  try { localStorage.setItem(SHOW_KEY, JSON.stringify(showProgress)); } catch { /* full or blocked */ }
}

// Titles are the air date and hour ("2026-12-09 · 9 AM"); older ones the file name ("20261209090000-…").
function episodeWhen(t) {
  const m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(t.title || '');
  if (!m) return { key: t.title || '', label: t.title || '' };
  const date = new Date(+m[1], +m[2] - 1, +m[3]);
  const hour = / · (.+)$/.exec(t.title)?.[1];
  const label = date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) + (hour ? ' · ' + hour : '');
  return { key: m[1] + m[2] + m[3] + (t.title || ''), label };
}

function episodeState(t) {
  const p = showProgress[t.id];
  if (p?.done) return { text: 'HEARD', pct: 100, cls: 'heard' };
  if (p?.at && t.duration) return { text: `${fmtTime(t.duration - p.at)} LEFT`, pct: p.at / t.duration * 100, cls: 'started' };
  return { text: fmtTime(t.duration), pct: 0, cls: '' };
}

function episodeRow(t, showId, i) {
  const st = episodeState(t);
  return `
    <div class="lib2-track show-ep ${st.cls}" data-song="${esc(t.id)}" data-show="${esc(showId)}" data-i="${i}">
      <span class="lib2-track-num"><span>${st.cls === 'heard' ? '✓' : '·'}</span><button class="lib2-play" data-act="play" data-show="${esc(showId)}" data-i="${i}" title="Play" aria-label="Play"></button></span>
      <span class="lib2-track-main">
        <div class="lib2-track-title">${esc(episodeWhen(t).label)}</div>
        <div class="show-ep-bar"><div class="show-ep-fill" style="width:${st.pct}%"></div></div>
      </span>
      <span class="lib2-track-dur" data-ep-left>${st.text}</span>
      <button class="lib2-icon" data-act="heard" data-show="${esc(showId)}" data-i="${i}" title="${st.cls === 'heard' ? 'Mark as not heard' : 'Mark as heard'}">${st.cls === 'heard' ? '↺' : '✓'}</button>
    </div>`;
}

function showSection(album, episodes) {
  const open = showsExpanded.has(album.id);
  const shown = open ? episodes : episodes.slice(0, SHOW_LATEST);
  const unheard = episodes.filter(t => !showProgress[t.id]?.done).length;
  return `
    <section class="show" data-show-id="${esc(album.id)}">
      <div class="show-head">
        <div class="lib2-cover">${cover(album.coverArt, 300)}</div>
        <div class="show-info">
          <div class="lib2-kicker">${esc(album.artist || 'RADIO')}</div>
          <div class="show-title">${esc(album.name)}</div>
          <div class="lib2-album-meta">${episodes.length} EPISODE${episodes.length === 1 ? '' : 'S'}${unheard ? ` · ${unheard} NOT HEARD` : ''}</div>
        </div>
      </div>
      <div class="lib2-tracks">${shown.map((t, i) => episodeRow(t, album.id, i)).join('')}</div>
      ${episodes.length > SHOW_LATEST ? `<button class="lib2-btn show-more" data-act="expand" data-show="${esc(album.id)}">${open ? 'LATEST ONLY' : `ALL ${episodes.length} EPISODES`}</button>` : ''}
    </section>`;
}

async function renderShows() {
  const id = ++showsRenderId;
  if (!showsBody.children.length) showsBody.innerHTML = '<div class="lib2-msg">ACCESSING ARCHIVE…</div>';
  try {
    const albums = await music.albums({ type: 'byGenre', genre: RADIO_SHOW_GENRE, size: 200 });
    const shows = await Promise.all(albums.map(a => music.album(a.id)));
    if (id !== showsRenderId) return;
    showLists.clear();
    const sections = shows
      .map(album => {
        const episodes = (album.song || []).slice().sort((a, b) => episodeWhen(b).key.localeCompare(episodeWhen(a).key));
        showLists.set(album.id, { album, episodes });
        return { album, episodes, latest: episodeWhen(episodes[0] || {}).key };
      })
      .sort((a, b) => b.latest.localeCompare(a.latest));   // the show with the newest episode first
    showsBody.innerHTML = sections.length
      ? sections.map(x => showSection(x.album, x.episodes)).join('')
      : '<div class="lib2-msg">NO SAVED BROADCASTS YET</div>';
  } catch (e) {
    if (id !== showsRenderId) return;
    if (e.needsLogin) { showsBody.innerHTML = loginView(); showsBody.querySelector('input')?.focus(); return; }
    const msg = e.status === 503 ? 'LIBRARY NOT CONNECTED ON THE SERVER' : 'ARCHIVE UNAVAILABLE';
    showsBody.innerHTML = `<div class="lib2-msg err">${msg}<br><button class="lib2-btn" data-act="retry">RETRY</button></div>`;
    addLog('SHOWS: ' + (e.message || e).toString().substring(0, 40).toUpperCase(), 'err');
  }
  refreshLibraryPlaying();
}

// Redraw from what's already loaded (after a heard mark or an episode ending).
function refreshShows() {
  showsBody.querySelectorAll('section.show').forEach(sec => {
    const show = showLists.get(sec.dataset.showId);
    if (show) sec.outerHTML = showSection(show.album, show.episodes);
  });
  refreshLibraryPlaying();
}

// The playing episode's row follows along.
function tickEpisodeRow(songId, cur, dur) {
  const row = showsBody.querySelector(`.show-ep[data-song="${CSS.escape(songId)}"]`);
  if (!row || !isFinite(dur) || dur <= 0) return;
  row.querySelector('.show-ep-fill').style.width = (cur / dur * 100) + '%';
  row.querySelector('[data-ep-left]').textContent = `${fmtTime(dur - cur)} LEFT`;
}

function playEpisode(t) {
  scrobbleIfHeard();
  const p = showProgress[t.id];
  queue.set([t], 0);
  addLog('BROADCAST: ' + (t.album || '').substring(0, 28).toUpperCase(), 'hi');
  playQueue({ startAt: p && !p.done ? p.at : 0 });
}

showsBody.addEventListener('click', e => {
  const el = e.target.closest('[data-act]');
  if (!el) return;
  const t = showLists.get(el.dataset.show)?.episodes[+el.dataset.i];
  // The second click of a double-click would pause what the first started.
  if (el.dataset.act === 'play' && e.detail > 1) return;
  switch (el.dataset.act) {
    case 'play':
      if (!t) return;
      if (isLibrary() && filePlayer.active && queue.current?.id === t.id) { filePlayer.toggle(); return; }
      playEpisode(t);
      break;
    case 'heard':
      if (!t) return;
      if (isLibrary() && filePlayer.active && queue.current?.id === t.id) return;   // it's playing
      noteEpisode(t, 0, !showProgress[t.id]?.done);
      refreshShows();
      break;
    case 'expand': {
      const id = el.dataset.show;
      if (showsExpanded.has(id)) showsExpanded.delete(id); else showsExpanded.add(id);
      refreshShows();
      break;
    }
    case 'retry': renderShows(); break;
  }
});

// Double-click an episode's row to play it.
showsBody.addEventListener('dblclick', e => {
  const row = e.target.closest('.show-ep');
  if (!row || e.target.closest('button')) return;
  window.getSelection()?.removeAllRanges();
  const t = showLists.get(row.dataset.show)?.episodes[+row.dataset.i];
  if (t && !(isLibrary() && filePlayer.active && queue.current?.id === t.id)) playEpisode(t);
});
showsBody.addEventListener('error', e => {
  if (e.target.tagName !== 'IMG') return;
  const ph = document.createElement('span');
  ph.className = 'lib2-noart';
  ph.textContent = '♪';
  e.target.replaceWith(ph);
}, true);

// ── MODES ────────────────────────────────────
// #stations (default), #wjc3, #library, #shows. The address keeps the mode
// across reloads and works with back/forward; playback carries on across modes.
const MODES = ['stations', 'wjc3', 'library', 'shows'];

function showMode(hash) {
  let [mode, ...rest] = hash.split('/');
  if (!MODES.includes(mode)) mode = 'stations';
  document.querySelectorAll('[data-mode-panel]').forEach(p => { p.hidden = p.dataset.modePanel !== mode; });
  document.querySelectorAll('.mode-btn[data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  if (mode === 'library') enterLibPage(rest.join('/')); else leaveLibrary();
  if (mode === 'wjc3') wjc3Poller.start(); else wjc3Poller.stop();
  if (mode === 'shows') renderShows();
}

const modeFromHash = () => location.hash.replace(/^#/, '');
window.addEventListener('hashchange', () => showMode(modeFromHash()));
showMode(modeFromHash());

