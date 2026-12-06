// Canvas volume knob, 0–100, with drag, touch, wheel and an optional range input.
//   const knob = createKnob(canvas, { slider, label, initial: 50, onChange: v => ... });
//   knob.set(70); knob.value;
const MIN_ANGLE = 135;   // degrees; the knob sweeps 270° from here
const rad = deg => deg * Math.PI / 180;
const angleFor = vol => MIN_ANGLE + (vol / 100) * 270;

export function drawKnob(canvas, vol, { bodyInset = 12 } = {}) {
  const ctx = canvas.getContext('2d');
  const cx = canvas.width / 2, cy = canvas.height / 2;
  const r = cx - 6;
  const valRad = rad(angleFor(vol));
  ctx.clearRect(0, 0, canvas.width, canvas.height);

  const arc = (to, color) => {
    ctx.beginPath();
    ctx.arc(cx, cy, r, rad(MIN_ANGLE), to, false);
    ctx.strokeStyle = color; ctx.lineWidth = 4; ctx.lineCap = 'round';
    ctx.stroke();
  };
  arc(rad(MIN_ANGLE + 270), '#2a2a2a');                 // track
  arc(valRad, vol > 0 ? '#d4820a' : '#333');            // value

  for (let i = 0; i <= 10; i++) {                       // ticks
    const a = rad(angleFor(i * 10));
    ctx.beginPath();
    ctx.moveTo(cx + Math.cos(a) * (r - 7), cy + Math.sin(a) * (r - 7));
    ctx.lineTo(cx + Math.cos(a) * (r - 2), cy + Math.sin(a) * (r - 2));
    ctx.strokeStyle = i * 10 <= vol ? '#7a4a05' : '#1e1e1e';
    ctx.lineWidth = i % 5 === 0 ? 2 : 1;
    ctx.stroke();
  }

  const bodyR = r - bodyInset;                          // body
  const grad = ctx.createRadialGradient(cx - bodyR * 0.2, cy - bodyR * 0.2, 1, cx, cy, bodyR);
  grad.addColorStop(0, '#222');
  grad.addColorStop(1, '#0a0a0a');
  ctx.beginPath();
  ctx.arc(cx, cy, bodyR, 0, Math.PI * 2);
  ctx.fillStyle = grad; ctx.fill();
  ctx.strokeStyle = '#333'; ctx.lineWidth = 1; ctx.stroke();

  ctx.beginPath();                                      // pointer
  ctx.moveTo(cx + Math.cos(valRad) * bodyR * 0.3, cy + Math.sin(valRad) * bodyR * 0.3);
  ctx.lineTo(cx + Math.cos(valRad) * bodyR * 0.85, cy + Math.sin(valRad) * bodyR * 0.85);
  ctx.strokeStyle = vol > 0 ? '#d4820a' : '#555'; ctx.lineWidth = 2; ctx.lineCap = 'round';
  ctx.stroke();

  ctx.beginPath();                                      // centre
  ctx.arc(cx, cy, 3, 0, Math.PI * 2);
  ctx.fillStyle = '#444'; ctx.fill();
}

export function createKnob(canvas, { slider = null, label = null, initial = 50, bodyInset = 12, onChange = () => {} } = {}) {
  let value = 0;
  const set = v => {
    value = Math.max(0, Math.min(100, Math.round(v)));
    if (slider) slider.value = value;
    if (label) label.textContent = value + '%';
    drawKnob(canvas, value, { bodyInset });
    onChange(value);
  };

  let dragging = false, startY = 0, startVol = 0;
  const begin = y => { dragging = true; startY = y; startVol = value; };
  const move = y => { if (dragging) set(startVol + (startY - y) * 0.6); };
  const end = () => { dragging = false; };

  canvas.addEventListener('mousedown', e => { begin(e.clientY); e.preventDefault(); });
  window.addEventListener('mousemove', e => move(e.clientY));
  window.addEventListener('mouseup', end);
  canvas.addEventListener('touchstart', e => { begin(e.touches[0].clientY); e.preventDefault(); }, { passive: false });
  window.addEventListener('touchmove', e => move(e.touches[0].clientY), { passive: false });
  window.addEventListener('touchend', end);
  canvas.addEventListener('wheel', e => { e.preventDefault(); set(value + Math.sign(e.deltaY) * 3); }, { passive: false });
  slider?.addEventListener('input', () => set(parseInt(slider.value, 10)));

  set(initial);
  return { set, get value() { return value; } };
}
