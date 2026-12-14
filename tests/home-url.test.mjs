import { test } from 'node:test';
import assert from 'node:assert/strict';
import { homeUrl } from '../shared/home-url.js';

const stream = 'https://radio.ravijankar.com/listen/jc3_radio/radio.mp3';

test('a .home page gets WJC3 directly', () => {
  assert.equal(homeUrl(stream, 'discovery.home'), 'http://azuracast.home/listen/jc3_radio/radio.mp3');
});
test('the public page keeps the public address', () => {
  assert.equal(homeUrl(stream, 'discovery.ravijankar.com'), stream);
});
test('other stations and missing addresses are unchanged', () => {
  assert.equal(homeUrl('https://wwoz-sc.streamguys1.com/wwoz-hi.mp3', 'discovery.home'), 'https://wwoz-sc.streamguys1.com/wwoz-hi.mp3');
  assert.equal(homeUrl(undefined, 'discovery.home'), undefined);
});
