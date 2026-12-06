// Animated meters. They are decorative: the levels are random, not measured.

// VU meter: `bars` bars in each container.
//   const vu = createVU([vuL, vuR]); vu.run(true);
export function createVU(containers, { bars = 16, everyMs = 85, level = defaultLevel } = {}) {
  const groups = containers.map(c => Array.from({ length: bars }, () => {
    const b = document.createElement('div');
    b.className = 'vu-bar';
    c.appendChild(b);
    return b;
  }));
  let timer = null;
  return {
    run(on) {
      clearInterval(timer);
      timer = null;
      if (!on) {
        groups.flat().forEach(b => { b.style.height = '3px'; b.className = 'vu-bar'; });
        return;
      }
      timer = setInterval(() => groups.forEach(group => group.forEach((b, i) => {
        const h = Math.random() * 22 + 3;
        b.style.height = h + 'px';
        b.className = 'vu-bar ' + level(i, group.length, h);
      })), everyMs);
    },
  };
}

function defaultLevel(i, n, h) {
  const pct = h / 28;
  return pct > 0.85 ? 'l4' : pct > 0.6 ? 'l3' : 'l1';
}

// Bar meters: each { bar, value, range: [min, max], idle } wanders inside its range while on.
//   const m = createBarMeters([{ bar: mSig, value: mSigVal, range: [75, 95] }]); m.run(true);
export function createBarMeters(meters, { everyMs = 1200 } = {}) {
  let timer = null;
  const show = (m, pct) => {
    m.bar.style.width = pct + '%';
    m.value.textContent = Math.round(pct) + '%';
  };
  return {
    run(on) {
      clearInterval(timer);
      timer = null;
      meters.forEach(m => show(m, m.idle ?? 0));
      if (!on) return;
      timer = setInterval(() => meters.forEach(m => {
        const [lo, hi] = m.range;
        show(m, lo + Math.random() * (hi - lo));
      }), everyMs);
    },
  };
}
