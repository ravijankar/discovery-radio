// On-screen system log: newest last, keeps the last `max` lines.
//   const log = createLog(el, { max: 10 }); log('SIGNAL LOCKED', 'ok');
// Classes default to the WJC3 names; the main player uses 'console-line' / 'console-ts'.
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

export function createLog(el, { max = 10, lineClass = 'log-line', tsClass = 'log-ts', autoscroll = false } = {}) {
  const lines = [];
  return function log(msg, cls = '') {
    lines.push({ ts: new Date().toISOString().substring(11, 19), msg, cls });
    if (lines.length > max) lines.shift();
    el.innerHTML = lines.map(l =>
      `<div class="${lineClass} ${esc(l.cls)}"><span class="${tsClass}">${l.ts}</span><span>${esc(l.msg)}</span></div>`
    ).join('');
    if (autoscroll) el.scrollTop = el.scrollHeight;
  };
}
