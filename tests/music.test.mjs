import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMusic, MusicError, Queue, shuffled, slimSong } from '../shared/music.js';

const song = (id, extra = {}) => ({ id, title: `T${id}`, artist: 'A', album: 'Al', albumId: 'al1', duration: 100, suffix: 'flac', bitRate: 900, ...extra });

test('client: builds URLs, unwraps lists, flags 401 as needsLogin', async () => {
  const calls = [];
  const responses = {
    getArtists: { status: 'ok', artists: { index: [{ name: 'A', artist: [{ id: 'a1' }] }, { name: 'B', artist: [{ id: 'b1' }] }] } },
    getAlbumList2: { status: 'ok', albumList2: {} },
  };
  const fetchImpl = async url => {
    calls.push(url);
    const ep = url.split('/').pop().split('?')[0];
    if (ep === 'getAlbum') return { ok: false, status: 401, json: async () => ({ error: 'login required' }) };
    return { ok: true, status: 200, json: async () => responses[ep] };
  };
  const m = createMusic({ fetchImpl });
  assert.deepEqual((await m.artists()).map(a => a.id), ['a1', 'b1']);
  assert.deepEqual(await m.albums({ type: 'newest', size: 10, offset: 20 }), []);
  assert.equal(calls[1], '/api/music/getAlbumList2?type=newest&size=10&offset=20');
  await m.albums({ type: 'byGenre', genre: 'Radio Show', size: 100 });
  assert.equal(calls[2], '/api/music/getAlbumList2?type=byGenre&size=100&offset=0&genre=Radio+Show');
  await assert.rejects(m.album('x'), e => e instanceof MusicError && e.needsLogin && e.message === 'login required');
  assert.equal(m.streamUrl('s 1'), '/api/music/stream?id=s+1');
  assert.equal(m.coverUrl('al-1', 300), '/api/music/getCoverArt?id=al-1&size=300');
  assert.equal(m.coverUrl(undefined), null);
});

test('queue: set, next, prev, jump, and the end', () => {
  const q = new Queue();
  assert.equal(q.current, null);
  assert.equal(q.next(), null);
  q.set([song(1), song(2), song(3)], 1);
  assert.equal(q.current.id, 2);
  assert.equal(q.upNext.id, 3);
  assert.equal(q.next().id, 3);
  assert.equal(q.hasNext, false);
  assert.equal(q.next(), null);
  assert.equal(q.current.id, 3);       // stays on the last song
  assert.equal(q.prev().id, 2);
  assert.equal(q.jump(0).id, 1);
  assert.equal(q.jump(9), null);
});

test('queue: add, playNext, remove keep the current song where it should be', () => {
  const q = new Queue();
  q.add([song(1)]);
  assert.equal(q.current.id, 1);       // an empty queue starts at the first added
  q.add([song(2), song(3)]);
  q.playNext([song(9)]);
  assert.deepEqual(q.songs.map(s => s.id), [1, 9, 2, 3]);
  q.jump(2);                           // song 2
  q.remove(0);
  assert.equal(q.current.id, 2);       // removing before keeps the same song current
  q.remove(q.index);
  assert.equal(q.current.id, 3);       // removing the current makes the next current
  q.remove(q.index);
  assert.equal(q.current.id, 9);       // ...or the previous, at the end
  q.clear();
  assert.equal(q.index, -1);
});

test('queue: saves slim songs and restores them; bad data gives an empty queue', () => {
  const q = new Queue([song(1), song(2)], 1);
  const saved = JSON.parse(JSON.stringify(q));
  assert.equal(saved.songs[0].suffix, undefined);   // slimmed
  assert.deepEqual(Object.keys(slimSong(song(1))).sort(), ['album', 'albumId', 'artist', 'duration', 'id', 'title']);
  const back = Queue.from(saved);
  assert.equal(back.current.id, 2);
  assert.equal(Queue.from(null).length, 0);
  assert.equal(Queue.from({ songs: [null, { title: 'no id' }, song(5)], index: 7 }).current.id, 5);
});

test('shuffled keeps every item and leaves the input alone', () => {
  const input = [1, 2, 3, 4, 5];
  let seed = 0.37;
  const out = shuffled(input, () => (seed = (seed * 9301 + 0.49297) % 1));
  assert.deepEqual([...out].sort(), input);
  assert.deepEqual(input, [1, 2, 3, 4, 5]);
});
