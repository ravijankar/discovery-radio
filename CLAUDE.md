# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A 2001: A Space Odyssey–themed internet radio player. The web app is a static PWA (no build step, no framework, no dependencies) served at `https://discovery.ravijankar.com`. A second deployment at `https://wjc3.ravijankar.com` wraps just the local WJC3 stream. Two macOS native wrappers (`DiscoveryRadio.app`, `WJC3 Radio.app`) load these URLs in a WKWebView.

## Deploying

The web app is static files — deploy by pushing to the server or Pi. There is no build step for the web layer.

**Update pi5 (one step):**
```bash
./deploy.sh                 # stamp versions, run checks, push, pull on pi5, verify both sites
./deploy.sh --dry-run       # checks only; shows what would be pushed
node tools/test.mjs         # checks on their own
```
Caddy on pi5 serves `/var/www/discovery-radio` (`discovery.home`) and its `wjc3/` folder (`wjc3.home`) as static files, so no reload is needed. `deploy.sh` refuses to run with uncommitted changes, off `main`, or behind GitHub.

**First-time install elsewhere:** `bash install-pi.sh` (auto-detects nginx/apache2/caddy/lighttpd).

**macOS apps** (requires macOS with Xcode command-line tools):
```bash
bash macos/build.sh         # outputs WJC3 Radio.app and Discovery Radio.app to ~/Applications
```
First launch: right-click → Open to bypass Gatekeeper.

## Architecture

Everything runs in the browser. There is no backend.

| File | Role |
|------|------|
| `index.html` | App shell and layout — PHIL 9000 aesthetic with masthead, clocks, station list, control panel |
| `stations.js` | `STATIONS` global object — all station metadata and stream URLs |
| `app.js` | Main player, an ES module on `shared/`: station list and editor, library mode, bulletin, VOX, clocks |
| `style.css` | Full dark-terminal visual theme |
| `sw.js` | Service worker — caches app shell (cache name stamped by `tools/stamp.mjs`), passes through audio streams |
| `manifest.json` | PWA manifest for installability |
| `macos/DiscoveryRadio.swift` | macOS wrapper loading `https://discovery.ravijankar.com` |
| `macos/WJC3Radio.swift` | macOS wrapper loading `https://wjc3.ravijankar.com` (700×920, narrower) |
| `shared/` | Native ES modules shared by the players (v2 Phase 1): `player-core.js` (live-stream engine), `file-player.js` (library tracks and the bulletin: pause, seek, ended), `now-playing.js` (poller), `api.js` (access server client), `music.js` (library client for `/api/music` + the play `Queue`), `ui/knob.js`, `ui/meters.js`, `ui/log.js`; plus `screens.js` (classic script; `{ compact: true }` is the large-print layout the admin page uses). The admin page (access server) imports `api.js`, `now-playing.js` and `screens.js` too, from `/shared/` on the access server, which serves this deployed folder: keep them working without the import map |
| `wjc3/shared` | Symlink to `../shared`: `wjc3.home` and `/player` serve only `wjc3/`, so this is how WJC3 reaches the shared modules. Keep it a relative link |
| `tests/` | `node:test` unit tests for the shared modules (fake `<audio>`, mocked timers) |
| `deploy.sh`, `tools/` | One-step deploy to pi5; `stamp.mjs` (cache-busting), `test.mjs` (all checks, including the unit tests) |
| `macos/build.sh` | Compiles both Swift wrappers and generates `AppIcon.icns` from `favicon.svg` |

## Key implementation details

**WJC3 player** (`wjc3/app.js`) is a module built on `shared/`: `StreamPlayer` from `player-core.js` does connecting, retries (each source retried after 2 s and 5 s before the next), the stall watchdog and reconnects (3 in a row, refilled after 60 s of steady play), and posts one diagnostics record per attempt to `/api/diagnostics` (no query strings, so no tokens). The page only maps player states to the screen. SKIP needs a household or admin login: a 401 opens the inline login strip, and logging in retries the skip. 

**Modes** (v2 Phase 2): the main player has three modes, each a panel in the left column: `#stations` (default), `#wjc3`, `#library`. The address keeps the mode across reloads and back/forward; playback carries on when you switch. WJC3 mode polls AzuraCast's now-playing every 10 s while on screen (status, listeners, art, progress, recently played) and its TUNE IN plays the station list's WJC3 entry (or a built-in default if it was removed).

**Library mode** reads Navidrome through the access server's `/api/music/*` proxy (household or admin login; a 401 shows a login form in the panel). Views are addresses under `#library`: albums (default), `/recent`, `/artists`, `/artist/<id>`, `/album/<id>`, `/search/<words>`, `/queue`. One `Queue` (from `shared/music.js`) drives the library `FilePlayer`; in a song's last 20 s the next one is buffered with `filePlayer.preload()` so it starts without a gap. The queue and position are saved in `localStorage` (`discovery_library_queue`) and offered as RESUME. Plays are reported to Navidrome (`scrobble`) once half a song (or 4 min) was heard.

**Main player** (`app.js`) is also a module on `shared/` (v2 Phase 2): each station gets a `StreamPlayer` (so stations get the same retries, watchdog, reconnects and diagnostics as WJC3), library tracks play through one `FilePlayer`, the bulletin through another. The bulletin stops the current source and then resumes it: a station from the top, a library track at the same position. WJC3's SKIP in the station list uses the same inline login as the WJC3 page. `STATIONS` comes from `stations.js`, still a classic script loaded first.

**Audio elements**: never set `crossOrigin` — it triggers a CORS preflight and breaks streams that don't send `Access-Control-Allow-Origin: *`.

**HLS handling**: `StreamPlayer` skips `.m3u8` sources on browsers without native HLS (Chrome, Firefox) and moves to the next source without retrying.

**Station persistence**: User edits via the station editor modal are saved to `localStorage` under the key `phil_stations` and loaded on startup before `rebuildMainList()` is called. The built-in `stations.js` data is only used as the default when no saved data exists.

**Cache busting**: never edit `?v=` stamps, the import map, or the service worker's `CACHE` name by hand. `node tools/stamp.mjs` sets every local script and stylesheet in `index.html` and `wjc3/index.html` to `?v=<content hash>`, rewrites any `<script type="importmap" data-stamp>` to map each `shared/` module to its stamped URL (so modules imported by modules are versioned too), and `sw.js`'s `CACHE` to a hash of the stamped `index.html`, so the cache-first service worker drops the old shell whenever anything changes. `deploy.sh` runs it; `tools/test.mjs` fails if the stamps are stale.

**WKWebView config**: Both macOS wrappers use `WKWebsiteDataStore.nonPersistent()` (no disk cache) and `reloadIgnoringLocalAndRemoteCacheData` to ensure the app always loads fresh JS from the server.

**Now Playing**: Stations can optionally include a `nowPlayingUrl` pointing to an AzuraCast `/api/nowplaying/` endpoint. The app polls it every 15 seconds while a station is playing and updates the description display.

## Station data format

Each station object in `STATIONS.us` or `STATIONS.intl`:
```js
{
  call: 'WXYZ',           // display identifier
  name: 'Full Name',
  loc: 'CITY, STATE',
  freq: '91.5 FM',        // or 'ONLINE'
  desc: 'Short tagline',
  tags: ['jazz', 'blues'], // used for filter buttons: jazz, classical, world, eclectic
  streams: ['url1', 'url2'],  // tried in order; first working one wins
  featured: true,         // optional — shows ★ LOCAL badge
  nowPlayingUrl: '...'    // optional — AzuraCast API endpoint
}
```
