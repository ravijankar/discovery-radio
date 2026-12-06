// ═══════════════════════════════════════════
//  DISCOVERY I — AUDIO RECEPTION SYSTEM
//  app.js — Runtime Logic
//  Playback, knob, meters, log and now-playing come from ./shared (v2 Phase 2).
// ═══════════════════════════════════════════
import { StreamPlayer } from './shared/player-core.js';
import { FilePlayer } from './shared/file-player.js';
import { createPoller } from './shared/now-playing.js';
import { api } from './shared/api.js';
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

async function skip() {
  skipBtn.disabled = true;
  const r = await api.skip().catch(() => ({ ok: false, status: 0 }));
  skipBtn.disabled = false;
  if (r.status === 401) {
    flashSkip('LOGIN NEEDED', 'var(--amber)');
    openLogin();
    return;
  }
  flashSkip(r.ok ? 'SKIPPED' : 'FAILED', r.ok ? 'var(--green)' : 'var(--amber)');
  if (r.ok) setTimeout(() => { nowPlaying.pollNow(); wjc3Poller.pollNow(); }, 2500);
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
    const r = await fetch(st.nowPlayingUrl, { cache: 'no-store' });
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
    if (currentLibraryContext) playLibraryTrack(currentLibraryContext);
  } else {
    playStation(currentStation, document.querySelector(`[data-call="${currentStation.call}"]`));
  }
});

function allOff() {
  document.querySelectorAll('.station-item').forEach(el => el.classList.remove('active'));
}

function stopSources() {
  if (streamPlayer) { streamPlayer.stop(); streamPlayer = null; }
  filePlayer.stop();
}

function newStreamPlayer(st) {
  const p = new StreamPlayer({ streams: st.streams, player: 'discovery', report: api.postDiagnostic });
  p.setVolume(currentVolume);
  p.addEventListener('log', e => { if (p === streamPlayer) addLog(e.detail.msg, e.detail.cls); });
  p.addEventListener('state', e => { if (p === streamPlayer) onStationState(st, e.detail.state); });
  return p;
}

function onStationState(st, state) {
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
    onAllFailed(st);
  }
  updateSkipBtn();
}

function onAllFailed(st) {
  stopSources();
  philWrap.classList.remove('playing');
  sigOut.textContent  = 'NONE';
  modeOut.textContent = 'FAULT';
  freqOut.textContent = '-- -- -- --';
  errorStrip.classList.add('show');
  allOff(); animateVU(false); animateMeters(false);
  clearNpw();
  stopNowPlaying();
  updateSkipBtn();
  if (st.call === 'LIBRARY') {
    recvStat.innerHTML   = 'LOAD ERROR<span class="recv-cursor"></span>';
    recvDesc.textContent = 'Track unavailable — check server';
    addLog('LIBRARY TRACK FAILED TO LOAD', 'err');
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
  clearLibraryActive();
  stopLibraryProgress();
  currentStation = st;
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
  } else if (isLibrary() && filePlayer.active && currentLibraryContext) {
    preBulletin = { kind: 'library', ctx: currentLibraryContext, at: filePlayer.currentTime };
  } else {
    preBulletin = null;
  }

  stopAll(true);
  bulletinPlaying = true;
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
  resetBulletinUi();
  const resume = preBulletin;
  preBulletin = null;
  if (!resume) { stopAll(true); return; }
  if (resume.kind === 'station') {
    addLog('RESUMING: ' + resume.station.call, 'ok');
    playStation(resume.station, resume.card);
  } else if (resume.kind === 'library') {
    addLog('RESUMING ARCHIVE PLAYBACK', 'ok');
    playLibraryTrack(resume.ctx, { startAt: resume.at });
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
  clearLibraryActive();
  stopLibraryProgress();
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
    if (!bulletinPlaying) playBulletin(true);
  }
}, 5000);

// ── LIBRARY MODE ─────────────────────────────
let libraryData           = null;
let activeLibraryItem     = null;
let currentLibraryContext = null;
let selectedLibraryArtist = null;

function clearLibraryActive() {
  if (activeLibraryItem) { activeLibraryItem.classList.remove('active'); activeLibraryItem = null; }
  currentLibraryContext = null;
}

function formatTrackName(filename) {
  return filename
    .replace(/\.[^.]+$/, '')
    .replace(/_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, '')
    .replace(/^\d{1,3}[\s\-_.]+/, '')
    .trim();
}

async function loadLibrary() {
  const artistCol = document.getElementById('libArtistsCol');
  const detailCol = document.getElementById('libDetailCol');
  artistCol.innerHTML = '<div class="lib-status">SCANNING MEDIA ARCHIVE...</div>';
  detailCol.innerHTML = '';
  try {
    const r = await fetch('/api/library');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    libraryData = await r.json();
    renderLibrary(libraryData);
    addLog('ARCHIVE INDEXED: ' + libraryData.length + ' ARTISTS', 'ok');
  } catch (e) {
    artistCol.innerHTML = '<div class="lib-status lib-err">ARCHIVE UNAVAILABLE</div>';
    addLog('LIBRARY FETCH FAILED: ' + e.message, 'err');
  }
}

function renderLibrary(artists) {
  const artistCol = document.getElementById('libArtistsCol');
  const detailCol = document.getElementById('libDetailCol');
  const query = (document.getElementById('libSearchInput')?.value || '').toLowerCase();

  const filtered = query
    ? artists.filter(a =>
        a.name.toLowerCase().includes(query) ||
        a.albums.some(al =>
          al.name.toLowerCase().includes(query) ||
          al.tracks.some(t => formatTrackName(t).toLowerCase().includes(query))
        )
      )
    : artists;

  document.getElementById('libArtistCount').textContent = filtered.length + ' ARTISTS';

  artistCol.innerHTML = '';
  if (!filtered.length) {
    artistCol.innerHTML = '<div class="lib-status">NO MATCHES</div>';
    detailCol.innerHTML = '<div class="lib-status">NO MATCHES</div>';
    return;
  }

  filtered.forEach(artist => {
    const row = document.createElement('div');
    row.className = 'lib-artist-row' + (selectedLibraryArtist === artist.name ? ' selected' : '');
    const totalTracks = artist.albums.reduce((n, a) => n + a.tracks.length, 0);
    row.innerHTML =
      `<div class="lib-artist-row-name">${artist.name}</div>` +
      `<div class="lib-artist-row-meta">${artist.albums.length} ALB · ${totalTracks} TRK</div>`;
    row.addEventListener('click', () => selectLibraryArtist(artist, query));
    artistCol.appendChild(row);
  });

  // Re-render detail if artist still in filtered set
  if (selectedLibraryArtist) {
    const still = filtered.find(a => a.name === selectedLibraryArtist);
    if (still) renderArtistDetail(still, query);
    else {
      selectedLibraryArtist = null;
      detailCol.innerHTML = '<div class="lib-status">SELECT AN ARTIST</div>';
    }
  } else if (filtered.length === 1) {
    selectLibraryArtist(filtered[0], query);
  }
}

function selectLibraryArtist(artist, query) {
  selectedLibraryArtist = artist.name;
  document.querySelectorAll('.lib-artist-row').forEach(r => {
    const name = r.querySelector('.lib-artist-row-name')?.textContent;
    r.classList.toggle('selected', name === artist.name);
  });
  renderArtistDetail(artist, query || '');
}

function renderArtistDetail(artist, query) {
  const detailCol = document.getElementById('libDetailCol');
  detailCol.innerHTML = '';
  clearLibraryActive();

  let albums = artist.albums;
  if (query && !artist.name.toLowerCase().includes(query)) {
    albums = albums.map(al => {
      if (al.name.toLowerCase().includes(query)) return al;
      const tracks = al.tracks.filter(t => formatTrackName(t).toLowerCase().includes(query));
      return tracks.length ? { ...al, tracks } : null;
    }).filter(Boolean);
  }

  const autoExpand = !!query;

  albums.forEach(album => {
    const section = document.createElement('div');
    section.className = 'lib-album-section';

    const elements = buildAlbumTrackItems(artist.name, album.name, album.tracks);

    const hdr = document.createElement('div');
    hdr.className = 'lib-album-header';

    const expandIcon = document.createElement('span');
    expandIcon.className = 'lib-expand-icon';
    expandIcon.textContent = autoExpand ? '▼' : '▶';

    const nameEl = document.createElement('span');
    nameEl.className = 'lib-album-name';
    nameEl.textContent = album.name || artist.name;

    const metaEl = document.createElement('span');
    metaEl.className = 'lib-album-meta';
    metaEl.textContent = album.tracks.length + ' TRK';

    const playBtn = document.createElement('button');
    playBtn.className = 'lib-play-album-btn';
    playBtn.textContent = '▶ ALL';
    playBtn.addEventListener('click', e => {
      e.stopPropagation();
      playLibraryTrack({ artist: artist.name, album: album.name, tracks: album.tracks, trackIdx: 0, elements });
    });

    hdr.appendChild(expandIcon);
    hdr.appendChild(nameEl);
    hdr.appendChild(metaEl);
    hdr.appendChild(playBtn);

    const trackList = document.createElement('div');
    trackList.style.display = autoExpand ? 'block' : 'none';
    elements.forEach(el => trackList.appendChild(el));

    hdr.addEventListener('click', () => {
      const open = trackList.style.display !== 'none';
      trackList.style.display = open ? 'none' : 'block';
      expandIcon.textContent = open ? '▶' : '▼';
    });

    section.appendChild(hdr);
    section.appendChild(trackList);
    detailCol.appendChild(section);
  });
}

function buildAlbumTrackItems(artist, album, tracks) {
  const elements = [];
  tracks.forEach((track, i) => {
    const el = document.createElement('div');
    el.className = 'lib-track';
    el.innerHTML =
      `<span class="lib-track-num">${String(i + 1).padStart(2, '0')}</span>` +
      `<span class="lib-track-name">${formatTrackName(track).toUpperCase()}</span>`;
    el.addEventListener('click', () =>
      playLibraryTrack({ artist, album, tracks, trackIdx: i, elements }));
    elements.push(el);
  });
  return elements;
}

function libraryComplete(msg) {
  philWrap.classList.remove('playing');
  sigOut.textContent  = 'COMPLETE';
  modeOut.textContent = 'STANDBY';
  animateVU(false);
  animateMeters(false);
  addLog(msg, 'ok');
}

function advanceLibraryTrack() {
  if (!currentLibraryContext) { libraryComplete('TRACK COMPLETE'); return; }
  const { artist, album, tracks, trackIdx, elements } = currentLibraryContext;
  const nextIdx = trackIdx + 1;
  if (nextIdx >= tracks.length) {
    filePlayer.stop();
    clearLibraryActive();
    stopLibraryProgress();
    libraryComplete('ALBUM COMPLETE');
    return;
  }
  addLog('ADVANCING: TRACK ' + (nextIdx + 1) + ' OF ' + tracks.length);
  playLibraryTrack({ artist, album, tracks, trackIdx: nextIdx, elements });
}

let libLocked = false;   // first 'playing' of the current track has been logged

function playLibraryTrack({ artist, album, tracks, trackIdx, elements }, { startAt = 0 } = {}) {
  const filename = tracks[trackIdx];
  const el       = elements[trackIdx];

  if (isLibrary() && activeLibraryItem === el && el && filePlayer.active) { stopAll(); return; }

  clearLibraryActive();
  activeLibraryItem = el;
  if (el) el.classList.add('active');
  currentLibraryContext = { artist, album, tracks, trackIdx, elements };

  const parts     = [artist, album, filename].filter(Boolean).map(encodeURIComponent);
  const streamUrl = '/api/library/stream/' + parts.join('/');

  errorStrip.classList.remove('show');
  stopNowPlaying();
  if (streamPlayer) { streamPlayer.stop(); streamPlayer = null; }
  allOff();
  currentStation = {
    call: 'LIBRARY', name: artist, loc: album || 'LOCAL LIBRARY', freq: 'FILE',
    desc: formatTrackName(filename), tags: [], streams: [streamUrl],
  };
  updateSkipBtn();

  recvStat.innerHTML   = formatTrackName(filename).toUpperCase() + '<span class="recv-cursor"></span>';
  recvDesc.textContent = artist.toUpperCase() + (album ? ' — ' + album.toUpperCase() : '');
  freqOut.textContent  = 'FILE';
  sigOut.textContent   = 'LOADING';
  modeOut.textContent  = 'BUFFERING';
  philWrap.classList.remove('playing');
  animateVU(false);
  animateMeters(false);

  npwArtist.textContent = artist.toUpperCase();
  npwTitle.textContent  = formatTrackName(filename).toUpperCase();
  npwAlbum.textContent  = (album || '').toUpperCase();
  showArt(null);

  addLog('ACCESSING ARCHIVE: ' + artist.substring(0, 22).toUpperCase(), 'hi');
  addLog('TRACK: ' + formatTrackName(filename).substring(0, 28).toUpperCase());

  libLocked = false;
  filePlayer.play(streamUrl, { startAt });
  startLibraryProgress();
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
    if (!libLocked) { libLocked = true; addLog('ARCHIVE PLAYBACK LOCKED', 'ok'); }
  } else if (state === 'paused') {
    philWrap.classList.remove('playing');
    modeOut.textContent = 'PAUSED';
    animateVU(false);
    animateMeters(false);
  } else if (state === 'ended') {
    advanceLibraryTrack();
  } else if (state === 'fault') {
    onAllFailed(currentStation);
  }
  updateTransportBtn();
});

// ── LIBRARY PROGRESS BAR ──────────────────────
const libProgressRow   = $('libProgressRow');
const libProgressTrack = $('libProgressTrack');
const libProgressFill  = $('libProgressFill');
const libElapsed       = $('libElapsed');
const libDuration      = $('libDuration');

function fmtTime(s) {
  if (!isFinite(s) || s < 0) return '—';
  const m = Math.floor(s / 60), sec = Math.floor(s % 60);
  return m + ':' + String(sec).padStart(2, '0');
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

setInterval(() => {
  if (!isLibrary() || !filePlayer.active) return;
  const cur = filePlayer.currentTime, dur = filePlayer.duration;
  libElapsed.textContent = fmtTime(cur);
  libDuration.textContent = fmtTime(dur);
  libProgressFill.style.width = (isFinite(dur) && dur > 0) ? (cur / dur * 100) + '%' : '0%';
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
  if (!currentLibraryContext) return;
  if (filePlayer.currentTime > 3) { filePlayer.seek(0); return; }
  const { artist, album, tracks, trackIdx, elements } = currentLibraryContext;
  if (trackIdx > 0) playLibraryTrack({ artist, album, tracks, trackIdx: trackIdx - 1, elements });
});

libNextBtn.addEventListener('click', () => {
  if (currentLibraryContext) advanceLibraryTrack();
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
    const r = await fetch(wjc3Station().nowPlayingUrl || WJC3_DEFAULT.nowPlayingUrl, { cache: 'no-store' });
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

// ── MODES ────────────────────────────────────
// #stations (default), #wjc3, #library. The address keeps the mode across
// reloads and works with back/forward; playback carries on across modes.
const MODES = ['stations', 'wjc3', 'library'];

function showMode(mode) {
  if (!MODES.includes(mode)) mode = 'stations';
  document.querySelectorAll('[data-mode-panel]').forEach(p => { p.hidden = p.dataset.modePanel !== mode; });
  document.querySelectorAll('.mode-btn[data-mode]').forEach(b => b.classList.toggle('active', b.dataset.mode === mode));
  if (mode === 'library' && !libraryData) loadLibrary();
  if (mode === 'wjc3') wjc3Poller.start(); else wjc3Poller.stop();
}

const modeFromHash = () => location.hash.replace(/^#/, '');
window.addEventListener('hashchange', () => showMode(modeFromHash()));
showMode(modeFromHash());

document.getElementById('libSearchInput').addEventListener('input', () => {
  if (libraryData) renderLibrary(libraryData);
});
