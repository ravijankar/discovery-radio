// ═══════════════════════════════════════════
//  music — the library, from Navidrome through the access server
// ═══════════════════════════════════════════
//
// Every call goes to /api/music/<endpoint> (same origin), which adds the
// Navidrome credentials server-side and needs a household or admin login.
// A 401 throws MusicError with needsLogin = true.
//
// const albums = await music.albums({ type: 'newest', size: 60 });
// const album  = await music.album(id);           // { ..., song: [...] }
// audio.src    = music.streamUrl(song.id);
// img.src      = music.coverUrl(album.coverArt, 300);
//
// Queue is the play queue: a list of songs and the index of the current one.
// It knows nothing about playback, so the page drives it and saves toJSON().

export class MusicError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
    this.needsLogin = status === 401;
  }
}

const qs = params => {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.append(k, v);
  const s = u.toString();
  return s ? '?' + s : '';
};

export function createMusic({ base = '/api/music', fetchImpl = (...a) => fetch(...a) } = {}) {
  async function call(endpoint, params = {}) {
    const r = await fetchImpl(`${base}/${endpoint}${qs(params)}`, { credentials: 'same-origin' });
    let body = null;
    try { body = await r.json(); } catch { /* not JSON */ }
    if (!r.ok) throw new MusicError(body?.error || `music ${endpoint} ${r.status}`, r.status);
    return body;
  }
  return {
    call,
    ping: () => call('ping'),
    artists: async () => (await call('getArtists')).artists?.index?.flatMap(i => i.artist || []) || [],
    artist: async id => (await call('getArtist', { id })).artist,
    album: async id => (await call('getAlbum', { id })).album,
    /** type: alphabeticalByName | alphabeticalByArtist | newest | recent | frequent | random | starred | byGenre (with genre) */
    albums: async ({ type = 'alphabeticalByArtist', size = 60, offset = 0, genre } = {}) =>
      (await call('getAlbumList2', { type, size, offset, genre })).albumList2?.album || [],
    search: async (query, { artists = 8, albums = 24, songs = 40 } = {}) => {
      const r = (await call('search3', { query, artistCount: artists, albumCount: albums, songCount: songs })).searchResult3 || {};
      return { artists: r.artist || [], albums: r.album || [], songs: r.song || [] };
    },
    scrobble: (id, submission = true) => call('scrobble', { id, submission }).catch(() => null),
    streamUrl: id => `${base}/stream${qs({ id })}`,
    coverUrl: (id, size = 300) => id ? `${base}/getCoverArt${qs({ id, size })}` : null,
  };
}

export const music = createMusic();

// Only what the player and the saved queue need from a Subsonic song
// (genre tells a saved radio show episode, genre RADIO_SHOW_GENRE, from a song).
const SONG_FIELDS = ['id', 'title', 'artist', 'artistId', 'album', 'albumId', 'coverArt', 'duration', 'track', 'discNumber', 'year', 'genre'];
export const RADIO_SHOW_GENRE = 'Radio Show';   // set by radio-tracklist's fetch_shows.py
export const slimSong = s => Object.fromEntries(SONG_FIELDS.filter(k => s?.[k] !== undefined).map(k => [k, s[k]]));

export class Queue {
  constructor(songs = [], index = -1) {
    this.songs = songs.map(slimSong);
    this.index = songs.length ? Math.min(Math.max(index, 0), songs.length - 1) : -1;
  }
  get current() { return this.songs[this.index] || null; }
  get length() { return this.songs.length; }
  get hasNext() { return this.index + 1 < this.songs.length; }
  get hasPrev() { return this.index > 0; }
  get upNext() { return this.songs[this.index + 1] || null; }

  /** Replace the queue and make songs[start] current. */
  set(songs, start = 0) {
    this.songs = songs.map(slimSong);
    this.index = this.songs.length ? Math.min(Math.max(start, 0), this.songs.length - 1) : -1;
    return this.current;
  }
  /** Add to the end; an empty queue starts at the first added song. */
  add(songs) {
    this.songs.push(...songs.map(slimSong));
    if (this.index < 0 && this.songs.length) this.index = 0;
  }
  /** Insert right after the current song. */
  playNext(songs) {
    this.songs.splice(this.index + 1, 0, ...songs.map(slimSong));
    if (this.index < 0 && this.songs.length) this.index = 0;
  }
  next() { if (!this.hasNext) return null; this.index++; return this.current; }
  prev() { if (!this.hasPrev) return null; this.index--; return this.current; }
  jump(i) { if (i < 0 || i >= this.songs.length) return null; this.index = i; return this.current; }
  /** Remove songs[i]; removing the current song makes the following one current. */
  remove(i) {
    if (i < 0 || i >= this.songs.length) return;
    this.songs.splice(i, 1);
    if (i < this.index) this.index--;
    if (this.index >= this.songs.length) this.index = this.songs.length - 1;
  }
  clear() { this.songs = []; this.index = -1; }

  toJSON() { return { songs: this.songs, index: this.index }; }
  static from(data) {
    if (!data || !Array.isArray(data.songs)) return new Queue();
    return new Queue(data.songs.filter(s => s && s.id), data.index ?? 0);
  }
}

/** Fisher–Yates; returns a new array. */
export function shuffled(list, random = Math.random) {
  const a = list.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
