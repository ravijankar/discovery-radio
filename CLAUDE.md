# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this project is

A 2001: A Space Odyssey–themed internet radio player. The web app is a static PWA (no build step, no framework, no dependencies) served at `https://discovery.ravijankar.com`. WJC3, the household's own station, is the player's WJC3 mode (`#wjc3`); the separate WJC3 player and its invite-link landing page were retired in v2 Phase 2 step 5, and `wjc3.home` / `wjc3.ravijankar.com` now redirect to `#wjc3` (Caddy). One macOS wrapper, `Discovery Radio.app`, loads the player in a WKWebView (v2 Phase 2 step 6 retired the separate `WJC3 Radio.app`).

## Deploying

The web app is static files — deploy by pushing to the server or Pi. There is no build step for the web layer.

**Update pi5 (one step):**
```bash
./deploy.sh                 # stamp versions, run checks, push, pull on pi5, verify both sites
./deploy.sh --dry-run       # checks only; shows what would be pushed
node tools/test.mjs         # checks on their own
```
Caddy on pi5 serves `/var/www/discovery-radio` (`discovery.home`) as static files, so no reload is needed; `deploy.sh` also checks that `wjc3.home` still redirects to `#wjc3`. `deploy.sh` refuses to run with uncommitted changes, off `main`, or behind GitHub.

**First-time install elsewhere:** `bash install-pi.sh` (auto-detects nginx/apache2/caddy/lighttpd).

**macOS apps** (requires macOS with Xcode command-line tools):
```bash
bash macos/build.sh         # outputs Discovery Radio.app to ~/Applications (OUT_DIR=... to build elsewhere)
```
First launch: right-click → Open to bypass Gatekeeper.

## Architecture

Everything runs in the browser. There is no backend.

| File | Role |
|------|------|
| `index.html` | App shell and layout — PHIL 9000 aesthetic with masthead, clocks, station list, control panel |
| `stations.js` | `STATIONS` global object — all station metadata and stream URLs |
| `app.js` | Main player, an ES module on `shared/`: station list and editor, library and shows modes, bulletin, VOX, clocks |
| `style.css` | Full dark-terminal visual theme |
| `sw.js` | Service worker — caches app shell (cache name stamped by `tools/stamp.mjs`), passes through audio streams |
| `manifest.json` | PWA manifest for installability |
| `macos/DiscoveryRadio.swift` | The macOS app: one WKWebView on `https://discovery.ravijankar.com` (`StartURL` default overrides it), View menu for the modes (Cmd-1/2/3/4) |
| `shared/` | Native ES modules shared by the players (v2 Phase 1): `player-core.js` (live-stream engine), `file-player.js` (library tracks and the bulletin: pause, seek, ended), `now-playing.js` (poller), `api.js` (access server client), `music.js` (library client for `/api/music` + the play `Queue`), `ui/knob.js`, `ui/meters.js`, `ui/log.js`; plus `screens.js` (classic script; `{ compact: true }` is the large-print layout the admin page uses). The admin page (access server) imports `api.js`, `now-playing.js` and `screens.js` too, from `/shared/` on the access server, which serves this deployed folder: keep them working without the import map |
| `tests/` | `node:test` unit tests for the shared modules (fake `<audio>`, mocked timers) |
| `deploy.sh`, `tools/` | One-step deploy to pi5; `stamp.mjs` (cache-busting), `test.mjs` (all checks, including the unit tests) |
| `macos/build.sh` | Compiles the Swift app and generates `AppIcon.icns` from `favicon.svg` |

## Key implementation details

**Stream engine**: `StreamPlayer` from `player-core.js` does connecting, retries (each source retried after 2 s and 5 s before the next), the stall watchdog and reconnects (3 in a row, refilled after 60 s of steady play; a stall while new audio keeps buffering means the computer's audio output is stuck, so it stops with `fault` / `reason: 'output'`, diagnostics outcome `output`, and the UI says to check the speakers or interface instead of reconnecting), and posts one diagnostics record per attempt to `/api/diagnostics` (no query strings, so no tokens). WJC3's SKIP needs a household or admin login: a 401 opens the inline login strip, and logging in retries the skip.

**Modes** (v2 Phase 2): the main player has four modes, each a panel in the left column: `#stations` (default), `#wjc3`, `#library`, `#shows`. The address keeps the mode across reloads and back/forward; playback carries on when you switch. WJC3 mode polls AzuraCast's now-playing every 10 s while on screen (status, listeners, art, progress, recently played) and its TUNE IN plays the station list's WJC3 entry (or a built-in default if it was removed).

**Library mode** reads Navidrome through the access server's `/api/music/*` proxy (household or admin login; a 401 shows a login form in the panel). Views are addresses under `#library`: albums (default), `/recent`, `/artists`, `/artist/<id>`, `/album/<id>`, `/search/<words>`, `/queue`. One `Queue` (from `shared/music.js`) drives the library `FilePlayer`; in a song's last 20 s the next one is buffered with `filePlayer.preload()` so it starts without a gap. The queue and position are saved in `localStorage` (`discovery_library_queue`) and offered as RESUME. Plays are reported to Navidrome (`scrobble`) once half a song (or 4 min) was heard. Browsing never changes what's playing: a single click on a song row does nothing; the row's ▶ (in place of the number on hover, always on touch screens), a double-click on the row, or ▶ PLAY / SHUFFLE start a song. Artist and album pages have ‹ BACK (`history.back()` after another library page in this visit, otherwise up a level: album → artist → Artists). Each library page's history entry carries a key in `history.state.lib`; leaving a page keeps its HTML, song lists and the window's scroll (the window scrolls, not the panel) under that key (last 30), so Back and Forward show it as it was, LOAD MORE albums included. The queue is always redrawn.

**Shows mode** (`#shows`): saved radio broadcasts. radio-tracklist's `fetch_shows.py` saves episodes to `Library/Radio Shows/<show>/` and tags each show as one album with genre `Radio Show` (`RADIO_SHOW_GENRE` in `shared/music.js`), so the mode reads Navidrome's `getAlbumList2?type=byGenre` and each show's `getAlbum` through `/api/music` (same login as Library). Shows are ordered by their newest episode, episodes newest first by the air date in the title (6 per show, then ALL EPISODES). An episode plays through the library `FilePlayer` as a one-song queue, so the bulletin, RESUME, the Dock menu and the progress bar work unchanged (it does replace the library queue). Where each episode was left is kept in `localStorage` (`discovery_show_progress`: `{ at }` or `{ done: true }`, written with the queue every 5 s), so ▶ picks up there; the end, or the last minute, marks it heard, and the row's ✓ / ↺ marks it by hand. Times of an hour or more read `h:mm:ss`.

**Main player** (`app.js`) is also a module on `shared/` (v2 Phase 2): each station gets a `StreamPlayer` (so every station gets the retries, watchdog, reconnects and diagnostics), library tracks play through one `FilePlayer`, the bulletin through another. The bulletin stops the current source and then resumes it: a station from the top, a library track at the same position. The top-of-hour one first sends `HEAD /api/bulletin` and skips the hour if that isn't OK (the server 404s a bulletin from an earlier part of the day; the bulletin cron runs at :57 from 6:57am to 10:57pm, so from midnight to 7am there is none, by design, and the player skips those hours); the manual button plays without asking. `STATIONS` comes from `stations.js`, still a classic script loaded first.

**Audio elements**: never set `crossOrigin` — it triggers a CORS preflight and breaks streams that don't send `Access-Control-Allow-Origin: *`.

**WJC3 at home**: on a `.home` page, `homeUrl()` (`shared/home-url.js`) swaps `https://radio.ravijankar.com/` for `http://azuracast.home/` when playing or polling, so the audio stays on the LAN instead of going through Cloudflare. Saved and edited stations keep the public address. The public (https) page can't use it: browsers block plain http audio there.

**HLS handling**: `StreamPlayer` skips `.m3u8` sources on browsers without native HLS (Chrome, Firefox) and moves to the next source without retrying.

**Station persistence**: User edits via the station editor modal are saved to `localStorage` under the key `phil_stations` and loaded on startup before `rebuildMainList()` is called. The built-in `stations.js` data is only used as the default when no saved data exists.

**Cache busting**: never edit `?v=` stamps, the import map, or the service worker's `CACHE` name by hand. `node tools/stamp.mjs` sets every local script and stylesheet in `index.html` to `?v=<content hash>`, rewrites any `<script type="importmap" data-stamp>` to map each `shared/` module to its stamped URL (so modules imported by modules are versioned too), and `sw.js`'s `CACHE` to a hash of the stamped `index.html`, so the cache-first service worker drops the old shell whenever anything changes. `deploy.sh` runs it; `tools/test.mjs` fails if the stamps are stale.

**macOS app**: uses the persistent `WKWebsiteDataStore.default()` (`~/Library/WebKit/com.ravijankar.discoveryradio`), so the login cookie (admin 30 days, household 180), edited stations and the library queue survive a restart. Fresh code comes from the `?v=` stamps and the service worker, not from disabling the cache; the page itself loads with `reloadRevalidatingCacheData`. At quit it saves the address (`LastURL` default, same site only) and reopens that mode. View > Stations / WJC3 / Library / Shows (Cmd-1/2/3/4) set `location.hash`; History > Back / Forward (Cmd-[ / Cmd-], or a two-finger swipe) move through the player's history entries (modes and library pages); links to other sites open in the default browser; the Dock icon's menu has Play / Pause / Stop (it works the knob through `window.discoveryPlayback` in `app.js`: Stop for a station or the bulletin, Pause for a library song, greyed out before anything has been picked; the app reads `state()` once a second to label it) and Mute / Unmute, also View > Mute (Cmd-Shift-M) (a `WKUserScript` remembers every audio element that plays and sets `muted` on them, since WKWebView has no public mute; the Dock tile shows a MUTE badge, the setting carries over a reload and resets at relaunch); the Edit menu makes copy and paste work in the forms. **WJC3 mini player** (Window > Mini Player, Cmd-Shift-P, or the Dock menu): a borderless non-activating `NSPanel` at `.floating` level with `.canJoinAllSpaces` and `.fullScreenAuxiliary`, so it stays on top on every desktop and over full-screen apps. It plays through the main page (`discoveryPlayback.toggleWjc3()`, `skip()`, which returns `'login'` when the login form opened; `wjc3()` for the button), so there is one audio engine, and polls AzuraCast's now-playing itself every 10 s while shown (the `.home` LAN name when the start address is on `.home`). Drag to move (it remembers where), right-click for Open / Close, double-click the art to open the main window. While it's up, closing the main window only hides it; `MiniPlayer` and `MainHidden` defaults reopen both as they were at quit. Change the start address with `defaults write com.ravijankar.discoveryradio StartURL http://discovery.home`.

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
