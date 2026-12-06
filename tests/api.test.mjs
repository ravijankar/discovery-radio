import { test } from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../shared/api.js';

function fakeFetch(reply) {
  const calls = [];
  globalThis.fetch = async (path, opts) => { calls.push({ path, opts }); return reply; };
  return calls;
}

test('request sends JSON with the session cookie and returns { ok, status, data }', async () => {
  const calls = fakeFetch({ ok: true, status: 200, json: async () => ({ id: 7 }) });
  const r = await api.request('PATCH', '/api/voices/x', { name: 'Cato' });
  assert.deepEqual(r, { ok: true, status: 200, data: { id: 7 } });
  assert.equal(calls[0].path, '/api/voices/x');
  assert.equal(calls[0].opts.method, 'PATCH');
  assert.equal(calls[0].opts.credentials, 'same-origin');
  assert.equal(calls[0].opts.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].opts.body, '{"name":"Cato"}');
});

test('request without a body sends no body, and a non-JSON reply gives data null', async () => {
  const calls = fakeFetch({ ok: false, status: 502, json: async () => { throw new SyntaxError('not json'); } });
  const r = await api.request('DELETE', '/api/invites/3');
  assert.deepEqual(r, { ok: false, status: 502, data: null });
  assert.equal(calls[0].opts.body, undefined);
  assert.equal(calls[0].opts.headers['Content-Type'], undefined);
});
