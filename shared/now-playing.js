// One now-playing poller for every source.
//   const np = createPoller({ fetchNow: async () => data, onData: data => ..., everyMs: 5000 });
//   np.start(); np.pollNow(); np.stop();
// Pauses while the tab is hidden (polls once on return), and backs off after
// failures, doubling up to maxBackoffMs, until a poll succeeds again.
export function createPoller({ fetchNow, onData, onError = () => {}, everyMs = 5000, maxBackoffMs = 60000, doc = globalThis.document }) {
  let timer = null, running = false, failures = 0, inFlight = false;

  const delay = () => Math.min(everyMs * 2 ** failures, Math.max(everyMs, maxBackoffMs));
  const schedule = () => {
    clearTimeout(timer);
    timer = null;
    if (running && !doc?.hidden) timer = setTimeout(poll, delay());
  };

  async function poll() {
    if (!running || inFlight) return;
    inFlight = true;
    try {
      const data = await fetchNow();
      failures = 0;
      if (running) onData(data);
    } catch (e) {
      failures = Math.min(failures + 1, 16);
      if (running) onError(e);
    } finally {
      inFlight = false;
      schedule();
    }
  }

  const onVisibility = () => { if (!running) return; if (doc.hidden) schedule(); else poll(); };
  doc?.addEventListener('visibilitychange', onVisibility);

  return {
    start() { running = true; failures = 0; poll(); },
    stop() { running = false; clearTimeout(timer); timer = null; },
    pollNow() { if (running) poll(); },
    get failures() { return failures; },
  };
}
