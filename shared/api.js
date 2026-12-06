// One client for the access server. Same-origin '/api/...' works on every host
// the players are served from (discovery.home, wjc3.home, wjc3.ravijankar.com/player)
// and the admin page (admin.ravijankar.com, which serves these modules at /shared/).
async function call(method, path, body) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  const r = await fetch(path, opts);
  let data = null;
  try { data = await r.json(); } catch { /* empty or not JSON */ }
  return { ok: r.ok, status: r.status, data };
}

export const api = {
  /** Any other access server route: { ok, status, data }. Used by the admin page. */
  request: call,
  /** { authenticated, role }: role is null, 'user' or 'admin'. */
  me: () => call('GET', '/api/me'),
  login: password => call('POST', '/api/login', { password }),
  logout: () => call('POST', '/api/logout'),
  /** Skip the WJC3 track. 401 means log in first. */
  skip: () => call('POST', '/api/skip'),
  icyMeta: url => call('GET', '/api/icy-meta?url=' + encodeURIComponent(url)),
  /** Fire and forget; keepalive lets it finish while the page unloads. */
  postDiagnostic(record) {
    fetch('/api/diagnostics', {
      method: 'POST', keepalive: true, credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(record),
    }).catch(() => {});
  },
};
