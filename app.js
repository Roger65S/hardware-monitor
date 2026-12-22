const $ = (id) => document.getElementById(id);
const GB = 1024 ** 3;
const KEEP = 15 * 60;
const DELAY = 1100; // draw slightly behind now, so the newest reading slides in instead of jumping
const calm = matchMedia('(prefers-reduced-motion: reduce)');

let info = null;
let readings = [];
let range = 60;
let hover = null; // { x: 0..1 } while the pointer is over a graph
let held = null; // a moment the user clicked, in ms
let sortBy = 'cpu';
let trouble = '';
let past = null; // saved history being shown, or null for live
let ink = { accent: '#4fe3cf', second: '#f5f8f7' };

// ---- Wording and numbers ----------------------------------------------------
const whole = (n) => (n == null ? '–' : Math.round(n).toLocaleString('en-US'));
const ghz = (mhz) => (mhz == null ? '–' : (mhz / 1000).toFixed(2) + ' GHz');
const gb = (b, d = 1) => (b / GB).toFixed(d);
const size = (b) => (b >= 1000 * GB ? (b / GB / 1024).toFixed(2) + ' TB' : b >= 10 * GB ? Math.round(b / GB) + ' GB' : b >= GB ? gb(b) + ' GB' : Math.round(b / 1048576) + ' MB');
const diskRate = (b) => (b == null ? ['–', ''] : b >= 1e9 ? [(b / 1e9).toFixed(2), 'GB/s'] : b >= 1e7 ? [Math.round(b / 1e6), 'MB/s'] : b >= 1e5 ? [(b / 1e6).toFixed(1), 'MB/s'] : [Math.round(b / 1e3), 'KB/s']);
const netRate = (b) => { const bits = (b ?? 0) * 8; return b == null ? ['–', ''] : bits >= 1e9 ? [(bits / 1e9).toFixed(2), 'Gbps'] : bits >= 1e7 ? [Math.round(bits / 1e6), 'Mbps'] : bits >= 1e5 ? [(bits / 1e6).toFixed(1), 'Mbps'] : [Math.round(bits / 1e3), 'Kbps']; };
const clockTime = (t) => (past ? new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : new Date(t).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', second: '2-digit' }));
function uptime(s) {
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const part = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
  return d ? `${part(d, 'day')} ${part(h, 'hour')}` : h ? `${part(h, 'hour')} ${part(m, 'minute')}` : part(m, 'minute');
}
const put = (id, text) => { const el = $(id); if (el.textContent !== text) el.textContent = text; };

// Windows' own background programs have no readable name, so give them one.
const PLAIN = {
  svchost: 'Windows services', msmpeng: 'Microsoft Defender', dwm: 'Windows display', csrss: 'Windows core',
  system: 'Windows', 'memory compression': 'Compressed memory', wudfhost: 'Windows drivers', registry: 'Windows registry',
  lsass: 'Windows sign-in', wmiprvse: 'Windows management', secure: 'Windows secure system', 'secure system': 'Windows secure system',
  audiodg: 'Windows audio', nissrv: 'Microsoft Defender network', searchindexer: 'Windows search',
};
const appName = (a) => PLAIN[a.id.toLowerCase()] ?? (a.id === 'node' ? 'Node.js' : a.name);

// ---- Temperatures in °C or °F -------------------------------------------------
let fahrenheit = false;
const heat = (c) => (c == null ? null : fahrenheit ? c * 1.8 + 32 : c);
const unit = () => (fahrenheit ? '°F' : '°C');
const degrees = (c) => `${whole(heat(c))} ${unit()}`;

// ---- Graphs -----------------------------------------------------------------
const LOAD = { min: 0, max: 100, ticks: [0, 50, 100], unit: '%' };
const CHARTS = {
  cpu: { ...LOAD, name: 'Processor load', lines: [(r) => r.cpu] },
  cpuW: { floor: 50, unit: ' W', name: 'Processor power', lines: [(r) => r.cpuW] },
  gpu: { ...LOAD, name: 'Graphics card load', lines: [(r) => r.gpu?.load] },
  gpuW: { floor: 100, unit: ' W', name: 'Graphics card power', lines: [(r) => r.gpu?.w] },
  temps: { span: 30, unit: '°', name: 'Temperatures', lines: [(r) => heat(r.gpu?.c), (r) => heat(r.diskC)] },
  mem: { min: 0, name: 'Memory in use', unit: ' GB', scale: GB, total: (r) => r.memTotal, lines: [(r) => r.mem] },
  disk: { floor: 10, unit: ' MB/s', scale: 1e6, name: 'Drive reads and writes', lines: [(r) => r.read, (r) => r.write] },
  net: { floor: 1, unit: ' Mbps', scale: 125000, name: 'Download and upload', lines: [(r) => r.down, (r) => r.up] },
};

function niceStep(raw) {
  const p = 10 ** Math.floor(Math.log10(raw));
  const f = raw / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * p;
}

function scaleFor(c, shown) {
  if (c.ticks) return c;
  const k = c.scale ?? 1;
  let lo = Infinity, hi = -Infinity;
  for (const r of shown) for (const f of c.lines) { const v = f(r); if (v != null) { lo = Math.min(lo, v / k); hi = Math.max(hi, v / k); } }
  if (hi === -Infinity) { lo = 0; hi = 1; }
  if (c.span) { // temperatures: zoom to where they are, never tighter than a set span
    let min = Math.floor((lo - 4) / 10) * 10, max = Math.ceil((hi + 4) / 10) * 10;
    const span = fahrenheit ? 50 : c.span;
    while (max - min < span) { max += 10; if (max - min < span) min -= 10; }
    const step = max - min > 80 ? 40 : max - min > 30 ? 20 : 10;
    const ticks = []; for (let v = Math.ceil(min / step) * step; v <= max; v += step) ticks.push(v);
    return { min, max, ticks };
  }
  const total = c.total && shown.length ? c.total(shown[shown.length - 1]) / k : 0;
  if (total) { const step = niceStep(total / 2.2); return { min: 0, max: total, ticks: [0, step, step * 2].filter((v) => v <= total) }; }
  const step = niceStep(Math.max(hi * 1.08, c.floor ?? 1) / 2);
  return { min: 0, max: step * 2, ticks: [0, step, step * 2] };
}

const plots = [...document.querySelectorAll('[data-chart]')].map((box) => {
  const canvas = document.createElement('canvas');
  box.append(canvas);
  const chart = CHARTS[box.dataset.chart];
  const plot = { box, canvas, chart, pen: canvas.getContext('2d'), w: 0, h: 0, top: null };
  new ResizeObserver(() => {
    const dpr = devicePixelRatio || 1;
    plot.w = box.clientWidth; plot.h = box.clientHeight;
    canvas.width = Math.round(plot.w * dpr); canvas.height = Math.round(plot.h * dpr);
    plot.pen.setTransform(dpr, 0, 0, dpr, 0, 0);
    draw(plot);
  }).observe(box);

  // Pointing at a graph moves every panel to that moment. Clicking holds it there.
  const at = (e) => { const r = box.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left - LEFT) / (r.width - LEFT - RIGHT))); };
  box.addEventListener('pointermove', (e) => { if (held == null) { hover = at(e); show(); } });
  box.addEventListener('pointerleave', () => { if (hover != null) { hover = null; show(); } });
  box.addEventListener('click', (e) => { if (held != null) { release(); hover = at(e); } else { held = timeAt(at(e)); hover = null; } show(); });
  box.tabIndex = 0;
  box.setAttribute('role', 'slider');
  box.setAttribute('aria-label', `${chart.name} over time. Use the arrow keys to look back.`);
  box.setAttribute('aria-valuemin', '0');
  box.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: -1, ArrowRight: 1, PageDown: -10, PageUp: 10 }[e.key] * (past ? past.step / 1000 : 1);
    if (step) {
      e.preventDefault();
      const next = (held ?? now()) + step * 1000;
      held = next >= now() ? null : Math.max(next, viewStart());
      hover = null; show();
    }
  });
  return plot;
});
addEventListener('keydown', (e) => { if (e.key === 'Escape' && held != null) { release(); show(); } });

const LEFT = 0, RIGHT = 8;
const now = () => (past ? past.to : Date.now() - DELAY);
const viewStart = () => (past ? past.from : now() - range * 1000);
const timeAt = (x) => now() - (1 - x) * (now() - viewStart());
const rows = () => (past ? past.points : readings);
const release = () => { held = null; };

// The reading nearest to a moment, or nothing if that moment has none.
function readingAt(t) {
  const readings = rows();
  let lo = 0, hi = readings.length - 1;
  if (hi < 0) return null;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (readings[mid].t < t) lo = mid + 1; else hi = mid; }
  const before = readings[lo - 1], after = readings[lo];
  const best = before && Math.abs(before.t - t) < Math.abs(after.t - t) ? before : after;
  return Math.abs(best.t - t) <= (past ? past.step : 2500) ? best : null;
}

function draw(plot) {
  const { pen, w, h, chart } = plot;
  if (!w || !h) return;
  const readings = rows(), end = now(), start = viewStart();
  let first = readings.findIndex((r) => r.t >= start);
  if (first < 0) first = readings.length;
  const shown = readings.slice(Math.max(0, first - 1));
  const target = scaleFor(chart, shown);
  // Ease the scale when a peak arrives or leaves.
  plot.top = plot.top == null || range > 60 || calm.matches ? target.max : plot.top + (target.max - plot.top) * 0.14;
  if (Math.abs(plot.top - target.max) < target.max * 0.004) plot.top = target.max;
  const k = chart.scale ?? 1;
  const padTop = 7, padBottom = past && h >= 58 ? 19 : 5;
  const X = (t) => LEFT + ((t - start) / (end - start)) * (w - LEFT - RIGHT);
  const Y = (v) => h - padBottom - ((v - target.min) / (plot.top - target.min)) * (h - padTop - padBottom);

  pen.clearRect(0, 0, w, h);
  pen.lineWidth = 1;
  pen.strokeStyle = 'rgb(255 255 255 / .15)';
  for (const v of target.ticks) { const y = Math.round(Y(v)) + 0.5; if (y < 0) continue; pen.beginPath(); pen.moveTo(LEFT, y); pen.lineTo(w - RIGHT, y); pen.stroke(); }

  if (past) {
    pen.font = '12px Bahnschrift, "Segoe UI", sans-serif';
    for (const [t, text] of timeTicks(start, end, w)) {
      const x = Math.round(X(t)) + 0.5;
      pen.beginPath(); pen.moveTo(x, 0); pen.lineTo(x, h - padBottom); pen.stroke();
      const half = pen.measureText(text).width / 2;
      if (padBottom > 5 && x - half > 0 && x + half < w) { pen.fillStyle = 'rgb(245 248 247 / .84)'; pen.fillText(text, x - half, h - 5); }
    }
  }

  const mark = held ?? (hover != null ? timeAt(hover) : null);
  const colors = [ink.accent, ink.second];
  pen.save();
  pen.beginPath(); pen.rect(LEFT, 0, w - LEFT, h); pen.clip();
  chart.lines.forEach((read, n) => {
    // Split into runs, so a gap (such as sleep) stays a gap.
    const runs = [];
    let run = null, last = null;
    for (const r of shown) {
      const v = read(r);
      if (v == null) { run = null; continue; }
      const top = past && chart.lines.length === 1 ? read(r.peak) : null;
      if (!run || r.t - last > (past ? past.step * 1.5 : 3500)) runs.push(run = []);
      run.push([r.t, v / k, top == null ? null : top / k]); last = r.t;
    }
    pen.lineJoin = pen.lineCap = 'round';
    for (const points of runs) {
      // Stop exactly at the right edge, part-way to the newest reading.
      const cut = points.findIndex((p) => p[0] > end);
      let line = cut < 0 ? points : points.slice(0, cut);
      if (cut > 0) { const [a, b] = [points[cut - 1], points[cut]]; const f = (end - a[0]) / (b[0] - a[0]); line = [...line, [end, a[1] + (b[1] - a[1]) * f]]; }
      if (!line.length) continue;
      // Averages hide short spikes, so saved history also shades up to each peak.
      if (line[0][2] != null) {
        pen.beginPath();
        line.forEach((p, i) => (i ? pen.lineTo(X(p[0]), Y(p[2])) : pen.moveTo(X(p[0]), Y(p[2]))));
        [...line].reverse().forEach((p) => pen.lineTo(X(p[0]), Y(p[1])));
        pen.closePath(); pen.fillStyle = ink.peak; pen.fill();
      }
      pen.beginPath();
      line.forEach((p, i) => (i ? pen.lineTo(X(p[0]), Y(p[1])) : pen.moveTo(X(p[0]), Y(p[1]))));
      pen.strokeStyle = colors[n]; pen.lineWidth = 2; pen.stroke();
      if (chart.lines.length === 1) {
        pen.lineTo(X(line[line.length - 1][0]), h - padBottom); pen.lineTo(X(line[0][0]), h - padBottom); pen.closePath();
        const wash = pen.createLinearGradient(0, padTop, 0, h);
        wash.addColorStop(0, ink.wash); wash.addColorStop(1, ink.washEnd);
        pen.fillStyle = wash; pen.fill();
      }
      if (points === runs[runs.length - 1] && mark == null && !past) dot(pen, X(line[line.length - 1][0]), Y(line[line.length - 1][1]), colors[n]);
    }
    if (mark != null) {
      const r = readingAt(mark);
      if (n === 0) { pen.fillStyle = 'rgb(255 255 255 / .75)'; pen.fillRect(Math.round(X(r?.t ?? mark)), 0, 1, h); }
      const v = r && read(r);
      if (v != null) dot(pen, X(r.t), Y(v / k), colors[n]);
    }
  });
  pen.restore();

  // Labels sit on top of the lines, with a dark edge so they stay readable.
  pen.font = '12px Bahnschrift, "Segoe UI", sans-serif';
  pen.lineJoin = 'round';
  const top = target.ticks[target.ticks.length - 1];
  const labels = h < 84 ? [top] : target.ticks.filter((v) => v !== target.min || chart.span);
  for (const v of labels) {
    const y = Y(v);
    if (y < -2 || y > h - 4) continue;
    const text = (v % 1 ? v.toFixed(1) : v.toLocaleString('en-US')) + (v === top ? chart.unit : chart.unit.trim().length === 1 && chart.unit !== ' W' ? chart.unit : '');
    pen.strokeStyle = 'rgb(3 18 20 / .7)'; pen.lineWidth = 4; pen.strokeText(text, LEFT + 1, y + 14);
    pen.fillStyle = 'rgb(245 248 247 / .84)'; pen.fillText(text, LEFT + 1, y + 14);
  }
}
// Evenly spaced clock times or dates, lined up with local midnight.
function timeTicks(from, to, w) {
  const M = 60_000, H = 60 * M, D = 24 * H;
  const step = [5 * M, 10 * M, 15 * M, 30 * M, H, 2 * H, 3 * H, 6 * H, 12 * H, D, 2 * D, 5 * D, 10 * D].find((s) => (to - from) / s <= w / 74) ?? 10 * D;
  const first = new Date(from); first.setHours(0, 0, 0, 0);
  const ticks = [];
  for (let t = first.getTime(); t < to; t += step) {
    if (t <= from) continue;
    const d = new Date(t), midnight = d.getHours() === 0 && d.getMinutes() === 0;
    ticks.push([t, step >= D || midnight ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) : d.toLocaleTimeString('en-US', step < H ? { hour: 'numeric', minute: '2-digit' } : { hour: 'numeric' })]);
  }
  return ticks;
}
function dot(pen, x, y, color) {
  pen.beginPath(); pen.arc(x, y, 6, 0, 7); pen.fillStyle = 'rgb(3 18 20 / .75)'; pen.fill();
  pen.beginPath(); pen.arc(x, y, 4, 0, 7); pen.fillStyle = color; pen.fill();
}

// Redraw only as often as the graphs visibly move: 30 a second on the
// one-minute view, a few a second on the longer ones, none when hidden.
let lastDraw = 0;
function frame(t) {
  const fps = calm.matches || past ? 1 : range === 60 ? 30 : 4;
  if (t - lastDraw >= 1000 / fps - 4) { lastDraw = t; plots.forEach(draw); }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---- Panels -----------------------------------------------------------------
let tubes = [], filled = false;
function setUp() {
  put('pc', info.pc);
  put('cpu-name', info.cpu);
  put('disk-name', info.disk);
  put('mem-name', info.ramMts ? `${info.ramSticks} sticks at ${info.ramMts.toLocaleString('en-US')} MT/s` : '');
  const most = Math.max(...info.coreType), least = Math.min(...info.coreType);
  const groups = most === least
    ? [['', 'Cores', info.coreType.map((_, i) => i)]]
    : [['performance', 'performance cores', info.coreType.flatMap((c, i) => (c === most ? i : []))],
      ['efficiency', 'efficiency cores', info.coreType.flatMap((c, i) => (c === most ? [] : i))]];
  tubes = []; filled = false;
  $('tubes').replaceChildren(...groups.map(([kind, name, cores]) => {
    const group = document.createElement('div');
    group.className = kind;
    const heading = document.createElement('h3');
    heading.textContent = `${cores.length} ${name}, GHz`;
    const list = document.createElement('ul');
    for (const core of cores) {
      const item = document.createElement('li'), tube = document.createElement('span'), fill = document.createElement('i'), speed = document.createElement('span');
      tube.className = 'tube'; tube.append(fill); item.append(tube, speed); list.append(item);
      tubes.push({ core, item, fill, speed });
    }
    group.append(heading, list);
    return group;
  }));
}

function keyRows(id, rows) {
  const list = $(id);
  while (list.children.length < rows.length) {
    const li = document.createElement('li');
    li.innerHTML = '<span></span><b><i></i><small></small></b><em></em>';
    list.append(li);
  }
  rows.forEach(([name, value, unit, note, hot], i) => {
    const li = list.children[i];
    li.style.setProperty('--key', i ? ink.second : ink.accent);
    const [label, number, small, em] = [li.children[0], li.querySelector('i'), li.querySelector('small'), li.querySelector('em')];
    number.style.fontStyle = 'normal';
    label.textContent = name; number.textContent = value; small.textContent = unit; em.textContent = note; em.className = hot ? 'hot' : '';
  });
}

const peak = (shown, f) => shown.reduce((m, r) => Math.max(m, f(r.peak ?? r) ?? -1), -1);

// Full detail (cores, apps, connections) for one point of saved history.
const moments = new Map();
let wanted = 0;
function moment(point) {
  const key = point.b + '/' + past.step;
  if (!moments.has(key)) {
    clearTimeout(wanted);
    const step = past.step;
    wanted = setTimeout(async () => {
      try {
        const found = await (await fetch(`/moment?from=${point.b}&step=${step}`)).json();
        if (moments.size > 400) moments.clear();
        if (found) { moments.set(key, found); show(); }
      } catch { }
    }, 40);
  }
  return moments.get(key);
}

function show() {
  const mark = held ?? (hover != null ? timeAt(hover) : null);
  const point = mark == null ? null : readingAt(mark);
  let r = mark == null ? (past ? past.whole : readings[readings.length - 1]) : point;
  if (past && point) r = { ...(moment(point) ?? past.whole), ...point, gpu: { ...past.whole.gpu, ...moment(point)?.gpu, ...point.gpu } };
  $('when').hidden = !past;
  $('live').hidden = held == null && !past;
  if (!r) {
    if (past && !past.points.length) put('summary', `Nothing recorded in this stretch. ${past.oldest ? `History starts ${clockTime(past.oldest)}.` : 'History starts in about a minute.'}`);
    else if (mark != null) put('summary', `No readings at ${clockTime(mark)}`);
    return;
  }
  // Fill the tubes at once on opening and while looking back; glide the rest of the time.
  document.body.classList.toggle('scrub', mark != null || !filled);
  filled = tubes.length > 0;
  const shown = rows().filter((x) => x.t >= viewStart());
  const g = r.gpu;

  put('cpu', whole(r.cpu)); put('cpu-ghz', ghz(r.cpuMhz)); put('cpu-w', r.cpuW == null ? '–' : whole(r.cpuW) + ' W');
  put('cpu-peak', whole(peak(shown, (x) => x.cpu)) + '%');
  for (const { core, item, fill, speed } of tubes) {
    const load = r.cores[core] ?? 0, text = r.coreMhz[core] == null ? '–' : (r.coreMhz[core] / 1000).toFixed(1);
    fill.style.transform = `translateY(${100 - load}%)`;
    if (speed.textContent !== text) speed.textContent = text;
    item.title = `Core ${core + 1}: ${load}% busy at ${ghz(r.coreMhz[core])}`;
  }

  put('gpu-name', g?.name ?? 'No reading');
  put('gpu', whole(g?.load)); put('gpu-mhz', g ? whole(g.mhz) + ' MHz' : '–'); put('gpu-memmhz', g ? whole(g.memMhz) + ' MHz' : '–');
  put('gpu-w', g?.w == null ? '–' : `${whole(g.w)} of ${whole(g.wMax)} W`);
  put('gpu-fan', g?.fan == null ? '–' : g.fan === 0 ? 'Stopped' : g.fan + '%');
  put('vram', g ? `${(g.mem / 1024).toFixed(1)} of ${(g.memTotal / 1024).toFixed(0)} GB` : '–');
  $('vram-bar').style.width = g ? (g.mem / g.memTotal) * 100 + '%' : 0;

  const gpuHot = g?.c >= 84, driveHot = r.diskC != null && r.diskC >= (r.diskWarnC ?? 75) - 3;
  const temps = [];
  if (info) temps.push(['Graphics card', whole(heat(g?.c)), unit(), gpuHot ? '▲ Hot' : g ? `${whole(heat(peak(shown, (x) => x.gpu?.c)))}° peak` : '', gpuHot]);
  if (r.diskC != null) temps.push(['Drive', whole(heat(r.diskC)), unit(), driveHot ? '▲ Hot' : `${whole(heat(peak(shown, (x) => x.diskC)))}° peak`, driveHot]);
  keyRows('temps', temps);

  put('mem', gb(r.mem)); put('mem-of', `of ${gb(r.memTotal)} GB`);
  put('mem-free', gb(r.memTotal - r.mem) + ' GB'); put('mem-cache', gb(r.memCache) + ' GB');
  put('mem-commit', `${gb(r.commit, 0)} of ${gb(r.commitLimit, 0)} GB`);

  const busy = r.diskBusy == null ? '' : `${whole(r.diskBusy)}% busy`;
  keyRows('disk-keys', [['Reading', ...diskRate(r.read), ''], ['Writing', ...diskRate(r.write), busy]]);
  showVolumes(r.volumes);

  put('net-name', r.net ? r.net.name : 'Not connected');
  $('net-name').title = r.net?.device ?? '';
  keyRows('net-keys', [['Download', ...netRate(r.down), ''], ['Upload', ...netRate(r.up), '']]);
  put('net-link', r.net ? netRate(r.net.link / 8).join(' ') : '–');
  put('net-peak', netRate(Math.max(0, peak(shown, (x) => x.down))).join(' '));

  showApps(r);
  showMost(r, mark != null || !!past);
  showMap(r.flows ?? []);

  const hot = [gpuHot && 'graphics card', driveHot && 'drive'].filter(Boolean);
  const summary = $('summary');
  summary.classList.toggle('hot', (hot.length > 0 && !past) || !!trouble);
  if (trouble) put('summary', trouble);
  else if (held != null) put('summary', `Holding at ${clockTime(r.t)}`);
  else if (mark != null) put('summary', `Showing ${clockTime(r.t)}. Click to hold it there.`);
  else if (past) put('summary', `Averages from ${clockTime(Math.max(past.from, past.points[0].b))} to ${clockTime(past.to)}`);
  else if (hot.length) put('summary', `▲ The ${hot.join(' and ')} ${hot.length > 1 ? 'are' : 'is'} running hot`);
  else put('summary', `Running normally, on for ${uptime(r.uptime)}`);

  for (const { box, chart } of plots) {
    const k = chart.scale ?? 1;
    const words = chart.lines.map((f) => { const v = f(r); return v == null ? 'no reading' : `${Math.round((v / k) * 10) / 10}${chart.unit}`; }).join(' and ');
    box.setAttribute('aria-valuemax', String(range));
    box.setAttribute('aria-valuenow', String(Math.round(mark == null ? range : Math.max(0, (mark - viewStart()) / 1000))));
    box.setAttribute('aria-valuetext', `${clockTime(r.t)}: ${words}`);
  }
}

function showVolumes(volumes) {
  const holder = $('volumes');
  if (holder.children.length !== volumes.length) {
    holder.replaceChildren(...volumes.map(() => {
      const d = document.createElement('div');
      d.className = 'meter';
      d.innerHTML = '<p><span></span><b></b></p><div class="bar"><i></i></div>';
      return d;
    }));
  }
  volumes.forEach((v, i) => {
    const d = holder.children[i];
    d.querySelector('span').textContent = v.name;
    d.querySelector('b').textContent = size(v.used).split(' ')[1] === size(v.total).split(' ')[1] ? `${size(v.used).split(' ')[0]} of ${size(v.total)}` : `${size(v.used)} of ${size(v.total)}`;
    d.querySelector('.bar i').style.width = (v.used / v.total) * 100 + '%';
  });
}

// Show as many apps as the panel has room for.
let appRows = 8;
new ResizeObserver(([box]) => {
  const rows = Math.max(5, Math.min(12, Math.floor((box.contentRect.height - 32) / 37)));
  if (rows !== appRows) { appRows = rows; show(); }
}).observe($('apps-box'));

function showApps(r) {
  put('apps-count', `${whole(r.processes)} processes running`);
  const body = $('apps');
  const list = [...r.apps].sort((a, b) => b[sortBy] - a[sortBy] || b.mem - a.mem).slice(0, appRows);
  while (body.children.length < list.length) {
    const tr = document.createElement('tr');
    tr.innerHTML = '<td><span></span><small></small></td><td></td><td></td><td></td>';
    for (const td of [...tr.children].slice(1)) { const v = document.createElement('span'), bar = document.createElement('i'); bar.className = 'share'; td.append(v, bar); }
    body.append(tr);
  }
  while (body.children.length > list.length) body.lastChild.remove();
  list.forEach((a, i) => {
    const cells = body.children[i].children;
    const name = appName(a);
    cells[0].children[0].textContent = name;
    cells[0].children[1].textContent = a.count > 1 ? `×${a.count}` : '';
    cells[0].title = a.count > 1 ? `${name} (${a.id}), ${a.count} processes` : `${name} (${a.id})`;
    [['cpu', a.cpu, a.cpu.toFixed(1) + '%'], ['mem', (a.mem / r.memTotal) * 100, size(a.mem)], ['gpu', a.gpu, a.gpu.toFixed(1) + '%']].forEach(([, share, text], n) => {
      cells[n + 1].children[0].textContent = text;
      cells[n + 1].children[1].style.setProperty('--w', Math.min(100, share) + '%');
    });
  });
}

// ---- Who is using what -------------------------------------------------------
function mini(id, rows) {
  const list = $(id);
  while (list.children.length < rows.length) { const li = document.createElement('li'); li.append(document.createElement('span'), document.createElement('b')); list.append(li); }
  while (list.children.length > rows.length) list.lastChild.remove();
  rows.forEach(([name, value, title], i) => { const li = list.children[i]; li.children[0].textContent = name; li.children[1].textContent = value; li.title = title ?? name; });
}
let files = [], looking = false, latest = null;
const top = (apps, key, n) => [...apps].sort((a, b) => b[key] - a[key]).slice(0, n);
const shortPath = (p) => p.replace(/^[A-Z]:\\Users\\[^\\]+/i, 'Your files').split('\\').join(' › ');
function showMost(r, back) {
  latest = r; looking = back;
  mini('cpu-top', top(r.apps, 'cpu', 4).map((a) => [appName(a), a.cpu.toFixed(1) + '%']));
  mini('mem-top', top(r.apps, 'mem', 3).map((a) => [appName(a), size(a.mem)]));
  showFiles();
}
function showFiles() {
  mini('file-top', looking ? [['File names are only shown live', '']] : files.length ? files.slice(0, 3).map((f) => [f.name, f.app ? appName({ id: f.id, name: f.app }) : '', shortPath(f.folder) + ' › ' + f.name]) : [['Nothing right now', '']]);
  if (!$('writes').open || !latest) return;
  put('files-note', looking ? 'File names are only shown live and are never saved.' : (files.length ? '' : 'No files have changed in the last few seconds. ') + 'A file shows up here when an app saves and closes it. Files an app keeps open all the time, such as databases, can be missing, but their data still counts in the list of apps below. File names are never saved.');
  const row = (cells) => { const tr = document.createElement('tr'); for (const [text, small] of cells) { const td = document.createElement('td'); td.textContent = text; if (small) { const s = document.createElement('small'); s.textContent = small; td.append(s); } tr.append(td); } return tr; };
  $('files').replaceChildren(...(looking ? [] : files).map((f) => row([[f.name, (f.app ? appName({ id: f.id, name: f.app }) + ' has it open. ' : '') + shortPath(f.folder)], [f.size < 1048576 ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : size(f.size)], [whole(f.changes)]])));
  const rate = (v) => diskRate(v ?? 0).join(' ');
  $('movers').replaceChildren(...[...latest.apps].sort((a, b) => (b.read ?? 0) + (b.write ?? 0) - (a.read ?? 0) - (a.write ?? 0)).slice(0, 10).map((a) => row([[appName(a)], [rate(a.read)], [rate(a.write)]])));
}
// ---- Records: highs, lows, averages and crashes ------------------------------
const dayTime = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const length = (minutes) => (minutes < 60 ? `${Math.round(minutes)} min` : minutes < 2880 ? `${Math.floor(minutes / 60)} h ${Math.round(minutes % 60)} min` : `${Math.round(minutes / 1440)} days`);
const bytes = (b) => (b >= 1e12 ? (b / 1e12).toFixed(2) + ' TB' : b >= 1e9 ? (b / 1e9).toFixed(1) + ' GB' : Math.round(b / 1e6) + ' MB');
const MEASURES = [
  ['cpu', 'Processor load', (v) => Math.round(v) + '%'], ['cpuW', 'Processor power', (v) => Math.round(v) + ' W'],
  ['mem', 'Memory in use', (v) => gb(v) + ' GB'],
  ['gpu', 'Graphics card load', (v) => Math.round(v) + '%'], ['gpuC', 'Graphics card temperature', degrees],
  ['diskC', 'Drive temperature', degrees],
  ['read', 'Drive reading', (v) => diskRate(v).join(' ')], ['write', 'Drive writing', (v) => diskRate(v).join(' ')],
  ['down', 'Download', (v) => netRate(v).join(' ')], ['up', 'Upload', (v) => netRate(v).join(' ')],
];
const mark = (key) => ({ cpu: 'Processor at 80%', mem: 'Memory at 85%', gpu: 'Graphics card at 80%', gpuC: 'Graphics card at ' + degrees(80), diskC: 'Drive at ' + degrees(70) })[key];
const CRASH = { crash: 'stopped working', hang: 'stopped responding', off: 'turned off without shutting down', bluescreen: 'blue screen', graphics: 'had an error' };

// A table row. Each cell is text, or { time, small } for a moment that can be opened.
function tableRow(cells) {
  const tr = document.createElement('tr');
  for (const cell of cells) {
    const td = document.createElement('td');
    if (cell?.time) {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'jump'; b.textContent = dayTime(cell.time);
      b.addEventListener('click', () => { $('records').close(); goTo(cell.time); });
      td.append(b);
      if (cell.small) { const s = document.createElement('small'); s.textContent = cell.small; td.append(s); }
    } else td.textContent = cell ?? '–';
    tr.append(td);
  }
  return tr;
}
function goTo(t) {
  held = t + 30_000; range = 3600;
  document.querySelector('[name=range][value="3600"]').checked = true;
  look(t + 1_800_000);
}

let recordsAsked = 0;
async function showRecords() {
  const days = Number(document.querySelector('[name=since]:checked').value), mine = ++recordsAsked;
  const from = days ? Date.now() - days * 86_400_000 : new Date().setHours(0, 0, 0, 0);
  put('records-note', 'Adding it up…');
  const crashesComing = fetch('/crashes').then((r) => (r.ok ? r.json() : null)).catch(() => null);
  let r;
  try { r = await (await fetch('/records?from=' + Math.round(from))).json(); } catch { put('records-note', 'The monitor didn’t answer. Close this and open Records again to retry.'); return; }
  if (mine !== recordsAsked) return;
  put('records-note', !r.minutes ? 'Nothing has been recorded in this time yet. The first records appear after a minute.'
    : `From ${length(r.minutes)} of recording${r.oldest > from ? ', which began ' + dayTime(r.oldest) : ''}.`);
  const by = (app) => (app ? 'Mostly ' + appName(app) : '');
  $('best').replaceChildren(...MEASURES.filter(([k]) => r.best[k]).map(([k, label, say]) => { const b = r.best[k]; return tableRow([label, say(b.high.v), { time: b.high.t, small: by(b.high.app) }, say(b.mean), say(b.low.v)]); }));
  $('stretches').replaceChildren(...r.stretches.filter((s) => r.best[s.key]).map((s) => (s.longest
    ? tableRow([mark(s.key), length(s.longest.minutes), { time: s.longest.t, small: by(s.longest.app) }, length(s.minutes)]) : tableRow([mark(s.key), 'Never', '–', '–']))));
  const busiest = r.cores.indexOf(Math.max(...r.cores));
  put('core-note', r.cores.length ? `Busiest core: number ${busiest + 1}, at ${Math.round(r.cores[busiest])}% on average. Quietest: ${Math.round(Math.min(...r.cores))}%.` : '');
  $('totals').replaceChildren(...[['Downloaded', 'down'], ['Uploaded', 'up'], ['Read from the drive', 'read'], ['Written to the drive', 'write']].filter(([, k]) => r.best[k]).map(([label, k]) => {
    const box = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
    dt.textContent = label; dd.textContent = bytes(r.best[k].total); box.append(dt, dd); return box;
  }));
  const most = [...new Set([...top(r.apps, 'cpu', 6), ...top(r.apps, 'mem', 5), ...top(r.apps, 'gpu', 2)])].sort((a, b) => b.cpu - a.cpu);
  $('used').replaceChildren(...most.map((a) => tableRow([appName(a), a.cpu.toFixed(1) + '%', size(a.mem), a.gpu.toFixed(1) + '%', length(a.n / 60)])));

  put('crash-note', 'Reading Windows’ log…'); $('crashes').replaceChildren();
  const c = await crashesComing;
  if (mine !== recordsAsked) return;
  if (!c) { put('crash-note', 'Windows’ log didn’t answer. Close this and open Records again to retry.'); return; }
  const groups = new Map(), known = new Map([...r.apps, ...(latest?.apps ?? [])].map((a) => [a.id.toLowerCase(), a.name]));
  for (const x of c.crashes) if (x.t >= from) { const key = x.kind + x.id.toLowerCase(), g = groups.get(key); if (g) g.times++; else groups.set(key, { ...x, times: 1 }); }
  const before = (b) => (b ? `Processor ${Math.round(b.cpu)}%, memory ${Math.round((b.mem / b.memTotal) * 100)}%` : '–');
  $('crashes').replaceChildren(...[...groups.values()].sort((a, b) => b.t - a.t).map((g) => tableRow([`${appName({ id: g.id, name: known.get(g.id.toLowerCase()) ?? g.name })} ${CRASH[g.kind]}`, whole(g.times), g.before ? { time: g.before.t } : dayTime(g.t), before(g.before)])));
  put('crash-note', (groups.size ? 'A dash means the monitor wasn’t recording at that moment. ' : 'Nothing crashed. ') + `From Windows’ own log, which goes back to ${new Date(c.since).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}.`);
}
$('records-open').addEventListener('click', () => { $('records').showModal(); showRecords(); });
$('records-close').addEventListener('click', () => $('records').close());
for (const input of document.querySelectorAll('[name=since]')) input.addEventListener('change', showRecords);

// ---- Specs: what is inside this PC ------------------------------------------
let specs = null;
async function loadSpecs() {
  if (specs) return;
  put('specs-note', 'Reading your hardware. This takes a few seconds.');
  while (!info) await new Promise((r) => setTimeout(r, 200));
  try {
    const res = await fetch('/specs');
    if (!res.ok) throw new Error(res.status);
    specs = (await res.json()).sections;
  } catch {
    put('specs-note', 'Windows didn’t answer. Close this and open Specs again to retry.');
    return;
  }
  const kinds = info?.coreType, best = kinds && Math.max(...kinds), fast = kinds?.filter((k) => k === best).length;
  const cores = specs[0].rows.find((r) => r[0] === 'Cores');
  if (cores && kinds && fast < kinds.length) cores[1] += ` (${fast} performance, ${kinds.length - fast} efficiency)`;
  $('specs-list').replaceChildren(...specs.map((s) => {
    const section = document.createElement('section'), title = document.createElement('h3'), name = document.createElement('p'), list = document.createElement('dl');
    title.textContent = s.title; name.textContent = s.name;
    for (const [label, value] of s.rows) {
      const row = document.createElement('div'), dt = document.createElement('dt'), dd = document.createElement('dd');
      dt.textContent = label; dd.textContent = value ?? 'Not reported';
      if (value == null) dd.className = 'none';
      row.append(dt, dd); list.append(row);
    }
    section.append(title, name, list);
    return section;
  }));
  put('specs-note', 'Read from Windows, without serial numbers. Processor temperature is the one thing Windows doesn’t report.');
  $('specs-copy').hidden = false;
}
$('specs-open').addEventListener('click', () => { $('specs').showModal(); loadSpecs(); });
$('specs-close').addEventListener('click', () => $('specs').close());
$('specs-copy').addEventListener('click', async () => {
  const text = specs.map((s) => `${s.title}: ${s.name}\n` + s.rows.map(([l, v]) => `  ${l}: ${v ?? 'Not reported'}`).join('\n')).join('\n\n');
  let done = true;
  try { await navigator.clipboard.writeText(text); } catch { done = false; }
  $('specs-copy').textContent = done ? 'Copied' : 'Couldn’t copy';
  setTimeout(() => { $('specs-copy').textContent = 'Copy as text'; }, 2000);
});

// ---- Stress test --------------------------------------------------------------
const PART = {
  cpu: ['Processor', 'Runs every core flat out and checks each answer. Windows doesn’t report processor temperature, so watch the speed: a big drop usually means heat, and the test stops if it falls below 60%.'],
  gpu: ['Graphics card', 'Runs the graphics card and its memory flat out and checks each answer. The screen may feel slower until it ends. It stops at {hot}.'],
  mem: ['Memory', 'Fills the free memory with patterns and reads them back to find mistakes. It leaves 4 GB for your other apps.'],
  disk: ['Drive', 'Writes one 2 GB test file, then keeps reading it back to check it. The file is removed at the end.'],
};
const ENDED = {
  done: 'Finished', stopped: 'Stopped by you', closed: 'Stopped because the window closed', 'hot-gpu': 'Stopped because the graphics card got too hot', 'hot-drive': 'Stopped because the drive got too hot',
  slowed: 'Stopped because the processor slowed down a lot, which usually means heat', memory: 'Stopped because your other apps needed the memory', readings: 'Stopped because the readings stopped', problem: 'Couldn’t finish',
};
const minutes = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
let test = null, gpuWorker = null;
function endGpu() { gpuWorker?.terminate(); gpuWorker = null; }
function testFacts(t) {
  const facts = [], kept = t.startSpeed && t.lateSpeed ? Math.round((t.lateSpeed / t.startSpeed) * 100) : null;
  if (t.running && t.speed) facts.push(ghz(t.speed));
  if (kept != null) facts.push(kept >= 98 ? 'speed is steady' : `speed is at ${kept}% of where it started`);
  if (t.tempMax != null) facts.push(`${whole(heat(t.tempStart))}° at the start, ${whole(heat(t.tempMax))}° at most`);
  if (t.what === 'mem') facts.push(`testing ${t.amount} GB`);
  if (t.what === 'disk' && t.rate) facts.push(t.running ? `${t.phase} at ${diskRate(t.rate).join(' ')}` : `read at ${diskRate(t.rate).join(' ')}`);
  if (t.writeRate && !t.running) facts.push(`wrote at ${diskRate(t.writeRate).join(' ')}`);
  if (t.why !== 'problem') facts.push(t.errors ? `▲ ${plural(t.errors, 'mistake')} found` : 'no mistakes');
  return facts.join(', ');
}
function showTest(t) {
  const began = !test?.running && t.running;
  test = t;
  if (!t.running) endGpu();
  $('testing').hidden = t.dismissed || (!t.running && Date.now() - t.ended > 600_000);
  $('testing').classList.toggle('hot', !!t.errors || (t.why ?? 'done').startsWith('hot') || t.why === 'slowed');
  put('h-testing', `${PART[t.what][0]} test`);
  put('test-now', t.running ? `${minutes(t.elapsed)} of ${minutes(t.seconds)}: ${testFacts(t)}` : `${ENDED[t.why] ?? 'Ended'} after ${minutes(t.elapsed)}. ${t.note ? t.note : testFacts(t).replace(/^./, (c) => c.toUpperCase())}${/[.]$/.test(t.note ?? '') ? '' : '.'}`);
  $('test-bar').style.width = (t.elapsed / t.seconds) * 100 + '%';
  $('test-stop').textContent = t.running ? 'Stop' : 'Close';
  if (began) $('stress').close();
}
$('test-stop').addEventListener('click', () => { if (test.running) fetch('/test/stop', { method: 'POST' }); else $('testing').hidden = true; });
const chosen = (name) => document.querySelector(`[name=${name}]:checked`).value;
const notePart = () => put('part-note', PART[chosen('part')][1].replace('{hot}', degrees(86)));
for (const input of document.querySelectorAll('[name=part]')) input.addEventListener('change', notePart);
$('stress-open').addEventListener('click', async () => {
  put('stress-problem', ''); notePart(); $('stress').showModal();
  const last = await (await fetch('/tests')).json();
  for (const el of document.querySelectorAll('[data-last]')) {
    const l = last[el.dataset.last];
    el.textContent = !l ? 'Not tested yet' : `${dayTime(l.ended)}: ${l.errors ? plural(l.errors, 'mistake') : l.why === 'done' ? 'passed' : l.why.startsWith('hot') ? 'got too hot' : l.why === 'slowed' ? 'slowed down' : 'not finished'}, ${minutes(l.elapsed)}`;
  }
});
$('stress-close').addEventListener('click', () => $('stress').close());
$('stress').addEventListener('click', (e) => { if (e.target === $('stress')) $('stress').close(); });
$('stress-start').addEventListener('click', async () => {
  put('stress-problem', '');
  const what = chosen('part');
  let answer;
  try { answer = await (await fetch(`/test?what=${what}&seconds=${chosen('long')}`, { method: 'POST' })).json(); } catch { answer = { error: 'The monitor didn’t answer. Try again.' }; }
  if (answer.error) { put('stress-problem', answer.error); return; }
  if (past) $('live').click();
  if (what === 'gpu') {
    endGpu();
    gpuWorker = new Worker('/gpu-stress.js');
    const failed = (why) => { endGpu(); fetch('/test/stop?problem=' + encodeURIComponent(why), { method: 'POST' }); };
    gpuWorker.onmessage = ({ data }) => { if (data.problem) failed(data.problem); else if (data.errors) failed(`The graphics card made ${plural(data.errors, 'mistake')}.`); };
    gpuWorker.onerror = () => failed('The graphics test could not start.');
    gpuWorker.postMessage({});
  }
});

// ---- Overclocking ------------------------------------------------------------------
let tune = null, tuneWorker = null, tuneJob = null, tunerHere = false, tuneTimer = null;
const signed = (n) => (n > 0 ? '+' : '') + n.toLocaleString('en-US');
const KNOBS = { core: (v) => signed(v) + ' MHz', mem: (v) => signed(v) + ' MHz', power: (v) => v + ' W' };
const knobsSay = () => { for (const k in KNOBS) $(`tune-${k}-out`).textContent = KNOBS[k](Number($(`tune-${k}`).value)); };
const setKnobs = (s) => { for (const k in KNOBS) $('tune-' + k).value = s[k]; knobsSay(); };
function endTuneWork() { tuneWorker?.terminate(); tuneWorker = null; tuneJob = null; }
// Each row: name, what the number is, how to say it, and how to say the change.
const change = (n, f, noise) => { const p = (f / n - 1) * 100; return Math.abs(p) < noise ? 'About the same' : `${p > 0 ? '+' : '−'}${Math.abs(p).toFixed(1)}%`; };
const plus = (d, u) => (Math.abs(d) < .5 ? 'The same' : `${d > 0 ? '+' : '−'}${Math.round(Math.abs(d))}${u}`);
const COMPARE = [
  ['d3', '3D rendering', 'frames a second in a test scene', (v) => v.toFixed(0), change],
  ['calc', 'Heavy calculations', 'trillion sums a second', (v) => v.toFixed(1), change],
  ['mem', 'Graphics memory', 'gigabytes moved a second', (v) => whole(v), change],
  ['w', 'Power used', 'on average during the tests', (v) => Math.round(v) + ' W', (n, f) => plus(f - n, ' W')],
  ['c', 'Hottest', 'long games run warmer than this', (v) => degrees(v), (n, f) => plus(heat(f) - heat(n), ' ' + unit())],
];
function showCompare(t, same) {
  const c = t.compare, on = t.mode === 'compare', ready = (t.mode === 'idle' || t.mode === 'trial') && t.now && !same;
  put('compare-note', on ? `${t.note}…` : c ? `${KNOBS.core(c.set.core)} core, ${KNOBS.mem(c.set.mem)} memory and ${c.set.power} W, measured ${dayTime(c.at)}.${c.spread > .03 ? ` Something else was using the card, so these can be off by up to ${Math.ceil(c.spread * 100)}%. Close other apps and compare again for a cleaner result.` : ''}${same ? ' Overclock it to compare again.' : ''}`
    : same ? 'Overclock it first. Then this runs the same tests at both speeds and shows what you gained.' : 'Runs the same tests at normal speed and overclocked, twice each. It takes about a minute.');
  $('compare').hidden = !c;
  const noise = c ? Math.max(1, (c.spread ?? 0) * 50) : 1; // smaller changes than this, in percent, could be chance
  if (c) $('compare-rows').replaceChildren(...COMPARE.filter(([k]) => c.normal[k] != null && c.faster[k] != null).map(([k, label, what, say, differ]) => {
    const tr = tableRow([label, say(c.normal[k]), say(c.faster[k]), differ(c.normal[k], c.faster[k], noise)]), small = document.createElement('small');
    small.textContent = what; tr.cells[0].append(small);
    if (k.length > 1 && c.faster[k] >= c.normal[k] * (1 + noise / 100)) tr.cells[3].className = 'up';
    return tr;
  }));
  $('compare-go').disabled = !ready && !on;
  $('compare-go').textContent = on ? 'Stop' : c ? 'Compare again' : 'Compare';
  $('scene').hidden = !t.job?.bench || !tunerHere;
}
function showTune(t) {
  const before = tune; tune = { ...before, ...t };
  if (t.limits && !before?.limits) { for (const k in KNOBS) [$('tune-' + k).min, $('tune-' + k).max] = t.limits[k]; setKnobs(t.now); }
  else if (t.now && (t.mode === 'idle' && before?.mode !== 'idle' || JSON.stringify(t.now) !== JSON.stringify(before?.now))) setKnobs(t.now);
  const same = t.now && t.normal && ['core', 'mem', 'power'].every((k) => t.now[k] === t.normal[k]), idle = t.mode === 'idle', usable = idle && !!t.limits;
  const now = !t.now ? '' : same ? 'Running at normal speed.' : `Running at ${KNOBS.core(t.now.core)} core, ${KNOBS.mem(t.now.mem)} memory and ${t.now.power} W.`;
  put('tune-now', t.mode === 'auto' || t.mode === 'compare' ? `${t.note}…` : [t.note, t.problem, now, idle && t.crashed ? `Last time, the PC stopped while trying ${KNOBS.core(t.crashed.core)} core and ${KNOBS.mem(t.crashed.mem)} memory, so stay below that.` : ''].filter(Boolean).join(' '));
  $('tune-keep').hidden = t.mode !== 'trial';
  for (const id of ['tune-core', 'tune-mem', 'tune-power', 'tune-apply', 'tune-normal']) $(id).disabled = !usable;
  $('auto-start').disabled = !usable && t.mode !== 'auto';
  $('auto-start').textContent = t.mode === 'auto' ? 'Stop' : 'Start';
  $('auto-log').hidden = !t.log?.length;
  $('auto-log').replaceChildren(...(t.log ?? []).map((line) => { const li = document.createElement('li'); li.textContent = line; return li; }));
  showCompare(tune, same);
  clearInterval(tuneTimer);
  if (t.mode === 'trial') {
    const count = () => put('tune-keep-text', `${t.found ? `Found ${KNOBS.core(t.found.core)} core and ${KNOBS.mem(t.found.mem)} memory, which passed every test. ` : ''}Keep these settings? Going back in ${Math.max(0, Math.ceil((t.until - Date.now()) / 1000))} seconds.`);
    count(); tuneTimer = setInterval(count, 500);
  }
  // The page that started it runs the load.
  if (!t.job) endTuneWork();
  else if (tunerHere && t.job.id !== tuneJob) {
    endTuneWork(); tuneJob = t.job.id;
    const job = t.job.id, tell = (d) => fetch('/tune/beat?' + new URLSearchParams({ job, ...d }), { method: 'POST' }).catch(() => { });
    tuneWorker = new Worker(t.job.bench ? '/gpu-bench.js' : '/gpu-stress.js');
    tuneWorker.onmessage = ({ data }) => tell(data);
    tuneWorker.onerror = () => tell({ problem: 'start' });
    if (t.job.bench) { // a new picture each time, because the last one belonged to the last worker
      const canvas = document.createElement('canvas'); canvas.width = 1280; canvas.height = 720;
      canvas.setAttribute('role', 'img'); canvas.setAttribute('aria-label', 'The 3D test scene');
      $('scene').replaceChildren(canvas);
      const drawn = canvas.transferControlToOffscreen(); tuneWorker.postMessage({ canvas: drawn }, [drawn]);
    } else tuneWorker.postMessage(t.job);
  }
}
async function tuneAsk(what, values) {
  let said;
  try { said = await (await fetch(`/tune/${what}${values ? '?' + new URLSearchParams(values) : ''}`, { method: 'POST' })).json(); } catch { said = { error: 'The monitor didn’t answer. Try again.' }; }
  if (said.error) put('tune-now', said.error);
}
$('tune-open').addEventListener('click', async () => {
  $('tune').showModal(); put('tune-now', 'Asking the graphics card…');
  try { const s = await (await fetch('/tune')).json(); showTune(s); } catch { put('tune-now', 'The monitor didn’t answer. Close this and try again.'); }
});
$('tune-close').addEventListener('click', () => $('tune').close());
$('tune').addEventListener('click', (e) => { if (e.target === $('tune')) $('tune').close(); });
$('tune-form').addEventListener('input', knobsSay);
$('tune-form').addEventListener('submit', (e) => { e.preventDefault(); tuneAsk('apply', { core: $('tune-core').value, mem: $('tune-mem').value, power: $('tune-power').value }); });
$('tune-normal').addEventListener('click', () => tuneAsk('normal'));
$('tune-yes').addEventListener('click', () => tuneAsk('keep'));
$('tune-back').addEventListener('click', () => tuneAsk('back'));
$('compare-go').addEventListener('click', () => { if (tune?.mode === 'compare') tuneAsk('back'); else { tunerHere = true; if (past) $('live').click(); tuneAsk('compare'); } });
$('auto-start').addEventListener('click', () => { if (tune?.mode === 'auto') tuneAsk('back'); else { tunerHere = true; if (past) $('live').click(); tuneAsk('auto'); } });

// ---- Free up memory and Reset ----------------------------------------------------
let tidyMode = 'reset', running = [], stillOpen = [];
const tidyName = (a) => (a.id === 'claude' ? 'Claude' : appName(a));
function about(a) {
  const words = [];
  if (a.failed) words.push('Still open. It may be asking you to save.');
  if (a.stuck) words.push('Not responding. Ending it loses anything unsaved in it.');
  if (a.claude) words.push('Your Claude sessions run in this, and closing it stops them.');
  if (a.script && !a.open) words.push(`Running ${a.script}.`);
  if (a.leftover) words.push('Left behind by something that has closed.');
  if (a.ports.length && !a.claude) words.push(`Something may be using it on port ${a.ports.join(', ')}.`);
  if (a.open && !words.length) words.push(a.windows > 1 ? `${plural(a.windows, 'window')}: ${a.titles.join(', ')}${a.windows > a.titles.length ? '…' : ''}` : a.titles[0]);
  return words.join(' ');
}
const picked = () => running.filter((a) => a.box?.checked);
function countPicked() {
  const n = picked().length;
  $('tidy-go').disabled = !n;
  $('tidy-go').textContent = n ? `Close ${plural(n, 'app')}` : 'Close apps';
}
function tidyRow(a, ticked) {
  const label = document.createElement('label'), box = document.createElement('input'), text = document.createElement('span'), name = document.createElement('b'), note = document.createElement('small'), mem = document.createElement('i');
  label.className = 'row'; box.type = 'checkbox'; box.checked = ticked; a.box = box;
  name.textContent = tidyName(a); note.textContent = about(a); mem.textContent = a.memory > 1048576 ? size(a.memory) : '';
  if (a.stuck || a.failed) note.className = 'hot';
  box.addEventListener('change', countPicked);
  text.append(name, note); label.append(box, text, mem);
  return label;
}
async function listRunning(failed = []) {
  const box = $('tidy-lists');
  if (!running.length) { const p = document.createElement('p'); p.className = 'note'; p.textContent = 'Looking at what’s running…'; box.replaceChildren(p); }
  let said;
  try { said = await (await fetch('/open')).json(); } catch { said = { error: 'The monitor didn’t answer. Close this and try again.' }; }
  if (said.error) { put('tidy-said', said.error); return; }
  running = said.apps.sort((a, b) => b.memory - a.memory);
  for (const a of running) a.failed = a.ids.some((id) => failed.includes(id));
  const group = (title, note, list, tick) => {
    if (!list.length) return [];
    const h = document.createElement('h3'); h.textContent = title;
    const p = document.createElement('p'); p.className = 'note'; p.textContent = note;
    return [h, ...(note ? [p] : []), ...list.map((a) => tidyRow(a, tick(a)))];
  };
  const first = !failed.length;
  if (tidyMode === 'memory') box.replaceChildren(...group('Using the most memory', '', running.slice(0, 15), () => false));
  else {
    box.replaceChildren(
      ...group('Open now', '', running.filter((a) => a.open), (a) => first && !a.claude),
      ...group('Left over', '', running.filter((a) => a.leftover), () => first),
      ...group('Other things in the background', 'These are often syncing files, running a device or doing a job, so they stay unless you tick them.', running.filter((a) => !a.open && !a.leftover), () => false),
    );
  }
  countPicked();
}
async function openTidy(mode) {
  tidyMode = mode; running = []; stillOpen = [];
  put('h-tidy', mode === 'memory' ? 'Free up memory' : 'Reset');
  put('tidy-intro', mode === 'memory'
    ? 'This asks Windows to take back memory that apps are holding but not using. Some of it fills up again as you use them, so closing the biggest ones lasts longer.'
    : 'Closes everything ticked, like a fresh start without restarting. Untick anything you want to keep. Apps with unsaved work will ask you to save first.');
  $('trim-line').hidden = mode !== 'memory'; $('tidy-force').hidden = true;
  put('trim-said', ''); put('tidy-said', '');
  $('tidy').showModal(); countPicked();
  await listRunning();
}
$('free-open').addEventListener('click', () => openTidy('memory'));
$('reset-open').addEventListener('click', () => openTidy('reset'));
$('tidy-close').addEventListener('click', () => $('tidy').close());
$('tidy').addEventListener('click', (e) => { if (e.target === $('tidy')) $('tidy').close(); });
$('trim').addEventListener('click', async () => {
  $('trim').disabled = true; put('trim-said', 'Working…');
  let said;
  try { said = await (await fetch('/trim', { method: 'POST' })).json(); } catch { said = { error: 'The monitor didn’t answer. Try again.' }; }
  if (said.error) { put('trim-said', said.error); $('trim').disabled = false; return; }
  const freed = said.after - said.before, now = `Freed ${size(Math.max(0, freed))}. ${gb(said.after)} GB is free now.`;
  put('trim-said', freed > 50 * 1048576 ? now + ' Checking again in 20 seconds.' : 'There was almost nothing to take back.');
  listRunning();
  if (freed > 50 * 1048576) {
    await new Promise((r) => setTimeout(r, 20_000));
    const r = readings.at(-1), kept = r.memTotal - r.mem - said.before;
    put('trim-said', `Freed ${size(freed)}. After 20 seconds, ${kept > 50 * 1048576 ? size(kept) + ' of it is still free' : 'apps had taken it back'}.`);
  }
  $('trim').disabled = false;
});
async function closePicked(ids, force) {
  $('tidy-go').disabled = true; $('tidy-force').hidden = true;
  put('tidy-said', 'Closing…');
  const before = readings.at(-1), count = picked().length;
  let said;
  try { said = await (await fetch(`/close?ids=${ids.join(',')}${force ? '&force=1' : ''}`, { method: 'POST' })).json(); } catch { said = { error: 'The monitor didn’t answer. Try again.' }; }
  if (said.error) { put('tidy-said', said.error); countPicked(); return; }
  stillOpen = said.still;
  await listRunning(stillOpen);
  const failed = running.filter((a) => a.failed), now = readings.at(-1), freed = before && now ? before.mem - now.mem : 0;
  $('tidy-force').hidden = !failed.length;
  put('tidy-said', (failed.length ? `Still open: ${failed.map(tidyName).join(', ')}. Save there, or force them to close and lose anything unsaved.` : force || count ? `All closed.` : '') + (freed > 100 * 1048576 ? ` ${size(freed)} of memory freed.` : ''));
}
$('tidy-go').addEventListener('click', () => { const ids = picked().flatMap((a) => a.ids); if (ids.length) closePicked(ids, false); });
$('tidy-force').addEventListener('click', () => closePicked(stillOpen, true));

// ---- AI apps --------------------------------------------------------------------
let aiTimer = null;
async function showAi() {
  try {
    const now = await (await fetch('/budget')).json();
    const lead = { go: 'Go ahead with heavy work', light: 'Keep it light', wait: 'Wait' }[now.advice];
    put('ai-advice', `${lead}. ${now.why} Free: ${now.free.processor_percent}% of the processor and ${now.free.memory_gb} GB of memory${now.suggested_workers ? `, enough for ${plural(now.suggested_workers, 'job')} at once` : ''}.`);
    $('ai-reserved').replaceChildren(...(now.reserved.length ? now.reserved : [null]).map((r) => {
      const li = document.createElement('li');
      li.textContent = r ? `${r.name}: ${r.processor_percent}% of the processor and ${r.memory_gb} GB, ${plural(r.minutes_left, 'minute')} left` : 'Nothing right now.';
      return li;
    }));
  } catch { put('ai-advice', 'The first readings aren’t in yet.'); }
}
$('ai-open').addEventListener('click', async () => {
  $('ai').showModal(); showAi(); aiTimer = setInterval(showAi, 3000);
  put('ai-config', JSON.stringify({ mcpServers: { 'hardware-monitor': await (await fetch('/connect')).json() } }, null, 2));
});
$('ai').addEventListener('close', () => clearInterval(aiTimer));
$('ai-close').addEventListener('click', () => $('ai').close());
$('ai').addEventListener('click', (e) => { if (e.target === $('ai')) $('ai').close(); });
$('ai-copy').addEventListener('click', async () => {
  let done = true;
  try { await navigator.clipboard.writeText($('ai-config').textContent); } catch { done = false; }
  $('ai-copy').textContent = done ? 'Copied' : 'Couldn’t copy';
  setTimeout(() => { $('ai-copy').textContent = 'Copy'; }, 2000);
});

// ---- Our own window (window.cs): this header is its title bar ----------------------
const host = window.chrome?.webview;
if (host) {
  document.documentElement.classList.add('own');
  $('window').hidden = $('edge').hidden = false;
  const buttons = [...document.querySelectorAll('[data-window]')];
  for (const b of buttons) b.addEventListener('click', () => host.postMessage(b.dataset.window));
  // They keep working while a box is open over the page.
  document.addEventListener('click', (e) => {
    if (!document.querySelector('dialog[open]')) return;
    const b = buttons.find((x) => { const r = x.getBoundingClientRect(); return e.clientX >= r.left && e.clientX < r.right && e.clientY >= r.top && e.clientY < r.bottom; });
    if (b) { e.stopPropagation(); host.postMessage(b.dataset.window); }
  }, true);
  $('edge').addEventListener('mousedown', () => host.postMessage('top'));
  host.addEventListener('message', ({ data }) => {
    document.documentElement.classList.toggle('maximized', data === 'maximized');
    buttons[1].setAttribute('aria-label', data === 'maximized' ? 'Restore' : 'Maximize');
  });
  host.postMessage('ready');
}

$('writing').addEventListener('click', () => { $('writes').showModal(); showFiles(); });
$('writes-close').addEventListener('click', () => $('writes').close());
$('writes').addEventListener('click', (e) => { if (e.target === $('writes')) $('writes').close(); });

// ---- Where it's going --------------------------------------------------------
const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
const map = $('map');
let mapSize = [0, 0], lastMap = '', lastFlows = [];
new ResizeObserver(([box]) => { mapSize = [box.contentRect.width, box.contentRect.height]; lastMap = ''; showMap(lastFlows); }).observe(map);

function shorten(text, pixels) {
  const most = Math.floor(pixels / 6.9);
  return text.length <= most ? text : text.slice(0, most - 1).trimEnd() + '…';
}

function showMap(flows) {
  lastFlows = flows;
  const [w, h] = mapSize;
  const key = JSON.stringify(flows);
  if (!w || key === lastMap) return;
  lastMap = key;
  const total = flows.reduce((n, f) => n + f.count, 0);
  put('going-count', total ? plural(total, 'open connection') : 'Nothing connected');

  // Keep the busiest names on each side and fold the rest into one line.
  const room = Math.max(3, Math.min(12, Math.floor(h / 23)));
  const side = (name, other) => {
    const sums = new Map();
    for (const f of flows) sums.set(name(f), (sums.get(name(f)) ?? 0) + f.count);
    const order = [...sums].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    if (order.length <= room) return { rows: order, find: (f) => name(f) };
    const kept = new Set(order.slice(0, room - 1).map((o) => o[0]));
    const more = `${order.length - kept.size} more ${other}`;
    return { rows: [...order.slice(0, room - 1), [more, order.slice(room - 1).reduce((n, o) => n + o[1], 0)]], more, find: (f) => (kept.has(name(f)) ? name(f) : more) };
  };
  const apps = side((f) => appName(f), 'apps'), places = side((f) => f.place, 'places');
  const links = new Map();
  for (const f of flows) { const k = apps.find(f) + '\n' + places.find(f); links.set(k, (links.get(k) ?? 0) + f.count); }
  // Put each place near the apps that use it, so the lines cross less.
  const appAt = new Map(apps.rows.map(([n], i) => [n, i]));
  const pull = (p) => { if (p === places.more) return Infinity; let sum = 0, n = 0; for (const [k, c] of links) { const [a, b] = k.split('\n'); if (b === p) { sum += appAt.get(a) * c; n += c; } } return n ? sum / n : 0; };
  const pulls = new Map(places.rows.map(([p]) => [p, pull(p)]));
  places.rows.sort((a, b) => pulls.get(a[0]) - pulls.get(b[0]));

  const NS = 'http://www.w3.org/2000/svg';
  const make = (tag, attributes, text) => { const e = document.createElementNS(NS, tag); for (const k in attributes) e.setAttribute(k, attributes[k]); if (text != null) e.textContent = text; return e; };
  const svg = make('svg', { role: 'img', 'aria-label': 'Apps and the places they are connected to. Use See all for the full list.' });
  const left = Math.min(170, w * 0.32), right = w - Math.min(210, w * 0.38);
  const y = (i, n) => (h / n) * (i + 0.5);
  const placeAt = new Map(places.rows.map(([n], i) => [n, i]));
  const most = Math.max(1, ...links.values());
  for (const [k, count] of links) {
    const [a, p] = k.split('\n');
    const y1 = y(appAt.get(a), apps.rows.length), y2 = y(placeAt.get(p), places.rows.length), mid = (left + right) / 2;
    const line = make('path', { d: `M${left + 8} ${y1}C${mid} ${y1} ${mid} ${y2} ${right - 8} ${y2}`, 'stroke-width': (1.5 + 8 * Math.sqrt(count / most)).toFixed(1) });
    line.dataset.a = a; line.dataset.p = p;
    svg.append(line);
  }
  const names = (rows, isApp) => rows.forEach(([name, count], i) => {
    const at = y(i, rows.length), g = make('g', {});
    g.dataset[isApp ? 'a' : 'p'] = name;
    g.append(make('title', {}, `${name}: ${plural(count, 'open connection')}`));
    g.append(make('circle', { cx: isApp ? left : right, cy: at, r: 3.5 }));
    if (isApp) g.append(make('text', { x: left - 12, y: at + 4.5, 'text-anchor': 'end' }, shorten(name, left - 14)));
    else {
      g.append(make('text', { x: right + 12, y: at + 4.5 }, shorten(name, w - right - 44)));
      g.append(make('text', { x: w - 1, y: at + 4.5, 'text-anchor': 'end', class: 'n' }, count));
    }
    g.append(make('rect', { class: 'hit', x: isApp ? 0 : right - 6, y: at - 11, width: isApp ? left + 6 : w - right + 6, height: 22 }));
    svg.append(g);
  });
  names(apps.rows, true); names(places.rows, false);
  map.replaceChildren(svg);
  if (pointed) focusMap(pointed);
}

// Pointing at a name lights up only its lines.
let pointed = null;
function focusMap(target) {
  pointed = target;
  map.classList.toggle('focus', !!target);
  if (!target) return;
  const [side, name] = target, other = side === 'a' ? 'p' : 'a', touching = new Set();
  for (const line of map.querySelectorAll('path')) { const on = line.dataset[side] === name; line.classList.toggle('on', on); if (on) touching.add(line.dataset[other]); }
  for (const g of map.querySelectorAll('g')) g.classList.toggle('on', g.dataset[side] === name || touching.has(g.dataset[other]));
}
map.addEventListener('pointerover', (e) => { const g = e.target.closest('g'); focusMap(g ? ('a' in g.dataset ? ['a', g.dataset.a] : ['p', g.dataset.p]) : null); });
map.addEventListener('pointerleave', () => focusMap(null));

let connections = [];
const list = $('list');
function showList() {
  if (!list.open) return;
  const source = past || held != null ? lastFlows.map((f) => ({ ...f, ip: 'Not saved' })) : connections;
  const rows = source.map((c) => ({ ...c, app: appName(c) })).sort((a, b) => a.app.localeCompare(b.app) || b.count - a.count || a.place.localeCompare(b.place));
  put('list-count', plural(rows.reduce((n, c) => n + c.count, 0), 'connection'));
  $('rows').replaceChildren(...rows.map((c) => {
    const tr = document.createElement('tr');
    const cells = [c.app, c.place, c.host || c.ip, String(c.count)].map((text) => { const td = document.createElement('td'); td.textContent = text; tr.append(td); return td; });
    if (c.host) { const small = document.createElement('small'); small.textContent = c.ip; cells[2].append(small); }
    return tr;
  }));
}
$('all').addEventListener('click', () => { list.showModal(); showList(); });
$('close').addEventListener('click', () => list.close());
list.addEventListener('click', (e) => { if (e.target === list) list.close(); });

// ---- Controls ---------------------------------------------------------------
const saved = (k, v) => { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch { } return null; };
for (const input of document.querySelectorAll('[name=range]')) {
  if (saved('range') === input.value && Number(input.value) <= 900) { input.checked = true; range = Number(input.value); }
  input.addEventListener('change', () => setRange(Number(input.value)));
}
function setRange(seconds) {
  const middle = held ?? (past && !following ? (past.from + past.to) / 2 : null);
  range = seconds;
  if (seconds <= 900) { saved('range', String(seconds)); past = null; release(); show(); plots.forEach(draw); return; }
  // Zoom around the held moment if there is one, otherwise end at the present.
  look(middle == null ? Date.now() : middle + seconds * 500);
}
function showUnits(f) {
  fahrenheit = f;
  document.querySelector(`[name=unit][value=${f ? 'f' : 'c'}]`).checked = true;
  show(); plots.forEach(draw); notePart();
  if (test) showTest(test);
  if (tune) showTune(tune);
  if ($('records').open) showRecords();
}
for (const input of document.querySelectorAll('[name=unit]')) input.addEventListener('change', () => { showUnits(input.value === 'f'); fetch('/units?f=' + (fahrenheit ? 1 : 0), { method: 'POST' }).catch(() => { }); });
$('live').addEventListener('click', () => {
  if (past) document.querySelector(`[name=range][value="${saved('range') ?? 60}"]`).click();
  release(); show();
});

// ---- Saved history ----------------------------------------------------------
let following = true, asked = 0;
async function look(end) {
  const present = Math.ceil(Date.now() / 60_000) * 60_000;
  const to = Math.min(present, Math.round(end / 60_000) * 60_000), mine = ++asked;
  following = to === present;
  try {
    const found = await (await fetch(`/history?from=${to - range * 1000}&to=${to}`)).json();
    if (mine !== asked || range <= 900) return;
    past = found;
  } catch { return; }
  if (held != null && (held < past.from || held > past.to)) release();
  const shownTime = held ?? to, local = new Date(shownTime - new Date(shownTime).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
  if (document.activeElement !== $('goto')) $('goto').value = local;
  $('later').disabled = following;
  $('earlier').disabled = !past.oldest || past.from <= past.oldest;
  show(); plots.forEach(draw);
}
$('earlier').addEventListener('click', () => { release(); look(past.to - range * 1000); });
$('later').addEventListener('click', () => { release(); look(past.to + range * 1000); });
$('goto').addEventListener('change', () => { const t = new Date($('goto').value).getTime(); if (t) { held = t; look(t + range * 500); } });
setInterval(() => { if (past && following && !document.hidden) look(Date.now()); }, 60_000);

const keep = $('keep');
function showStorage(s) {
  $('recording').checked = s.recording;
  $('strip').checked = s.strip;
  put('keep-facts', s.oldest
    ? `${s.recording ? 'Recording' : 'Recording is off'}. Goes back to ${new Date(s.oldest).toLocaleString('en-US', { month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit' })} and uses ${size(s.bytes)}. Anything older than ${s.days} days is removed.`
    : s.recording ? 'Recording. The first minute will be saved shortly.' : 'Recording is off and nothing is saved.');
}
const storage = async (path, options) => { try { showStorage(await (await fetch(path, options)).json()); } catch { put('keep-facts', 'The history could not be read. Close this window and open Hardware Monitor again.'); } };
const ask = (on) => { $('forget-ask').hidden = !on; $('forget').hidden = on; };
$('saving').addEventListener('click', () => { ask(false); storage('/storage'); keep.showModal(); });
$('keep-close').addEventListener('click', () => keep.close());
keep.addEventListener('click', (e) => { if (e.target === keep) keep.close(); });
$('recording').addEventListener('change', (e) => storage('/recording?on=' + (e.target.checked ? 1 : 0), { method: 'POST' }));
$('strip').addEventListener('change', (e) => storage('/strip?on=' + (e.target.checked ? 1 : 0), { method: 'POST' }));
$('forget').addEventListener('click', () => ask(true));
$('forget-no').addEventListener('click', () => ask(false));
$('forget-yes').addEventListener('click', async () => { await storage('/forget', { method: 'POST' }); ask(false); moments.clear(); if (past) look(Date.now()); });
for (const button of document.querySelectorAll('[data-sort]')) {
  button.addEventListener('click', () => {
    sortBy = button.dataset.sort;
    document.querySelectorAll('th[aria-sort]').forEach((th) => th.removeAttribute('aria-sort'));
    button.closest('th').setAttribute('aria-sort', 'descending');
    show();
  });
}

// ---- Glass and colour, taken from the desktop picture -----------------------
let photo = null, blurredUrl = null;
const glass = $('glass');
glass.value = saved('glass') ?? glass.value;
let frosting = 0;
glass.addEventListener('input', () => { saved('glass', glass.value); cancelAnimationFrame(frosting); frosting = requestAnimationFrame(frost); });

function frost() {
  const f = glass.value / 100, tint = 0.32 + f * 0.34;
  document.documentElement.style.setProperty('--tint', tint.toFixed(3));
  if (!photo) return;
  const w = 960, h = Math.round((w * photo.naturalHeight) / photo.naturalWidth), blur = 2 + f * 26;
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const pen = c.getContext('2d');
  pen.filter = `blur(${blur}px) saturate(1.35) brightness(.82)`;
  // Draw past the edges so the blur does not fade out at the border.
  const m = blur * 2.5;
  pen.drawImage(photo, -m, -m * (h / w), w + m * 2, h + m * 2 * (h / w));
  // Hold back the brightest parts (sand, cloud, snow) so white text stays readable on any picture.
  const cap = Math.min(255, Math.round(74 / (1 - tint)));
  pen.filter = 'none';
  pen.globalCompositeOperation = 'darken';
  pen.fillStyle = `rgb(${cap} ${cap} ${cap})`;
  pen.fillRect(0, 0, w, h);
  c.toBlob((blob) => {
    const url = URL.createObjectURL(blob);
    const ready = new Image();
    ready.onload = () => {
      document.documentElement.style.setProperty('--blurred', `url(${url})`);
      if (blurredUrl) { const old = blurredUrl; setTimeout(() => URL.revokeObjectURL(old), 1000); }
      blurredUrl = url;
    };
    ready.src = url;
  }, 'image/jpeg', 0.9);
}

function hueOf(r, g, b) {
  const lin = (v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  [r, g, b] = [lin(r), lin(g), lin(b)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b), m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b), s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { light: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, chroma: Math.hypot(A, B), hue: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

function setHue(hue) {
  document.documentElement.style.setProperty('--hue', hue.toFixed(0));
  const css = (l, c, a = 1) => `oklch(${l} ${c} ${hue.toFixed(0)} / ${a})`;
  ink = { accent: css(0.84, 0.13), second: '#f5f8f7', wash: css(0.84, 0.13, 0.3), washEnd: css(0.84, 0.13, 0.02), peak: css(0.84, 0.13, 0.26) };
  document.querySelector('meta[name=theme-color]').content = getComputedStyle(document.documentElement).backgroundColor;
}

function pickHue() {
  const c = document.createElement('canvas');
  c.width = 80; c.height = 45;
  const pen = c.getContext('2d', { willReadFrequently: true });
  pen.drawImage(photo, 0, 0, 80, 45);
  const px = pen.getImageData(0, 0, 80, 45).data, bins = new Array(24).fill(0);
  for (let i = 0; i < px.length; i += 4) {
    const o = hueOf(px[i], px[i + 1], px[i + 2]);
    if (o.light > 0.3 && o.light < 0.92 && o.chroma > 0.05) bins[Math.floor(o.hue / 15) % 24] += o.chroma;
  }
  const best = bins.reduce((m, v, i) => (v + (bins[(i + 1) % 24] + bins[(i + 23) % 24]) / 2 > m[0] ? [v + (bins[(i + 1) % 24] + bins[(i + 23) % 24]) / 2, i] : m), [0, -1]);
  if (best[0] > 3) setHue(best[1] * 15 + 7.5);
}

setHue(185);
frost();
const desktop = new Image();
desktop.onload = () => { photo = desktop; $('desk').classList.add('photo'); pickHue(); frost(); show(); };
desktop.src = '/wallpaper';

// ---- Live readings ----------------------------------------------------------
const stream = new EventSource('/stream');
stream.addEventListener('info', (e) => {
  info = JSON.parse(e.data); setUp();
  if (!photo && info.accent) { const n = parseInt(info.accent, 16); setHue(hueOf(n & 255, (n >> 8) & 255, (n >> 16) & 255).hue); }
  show();
});
stream.addEventListener('history', (e) => { readings = JSON.parse(e.data); trouble = ''; show(); });
stream.addEventListener('reading', (e) => {
  readings.push(JSON.parse(e.data));
  if (readings.length > KEEP) readings.shift();
  trouble = '';
  if (!document.hidden && !past) show();
});
stream.addEventListener('connections', (e) => { connections = JSON.parse(e.data); showList(); });
stream.addEventListener('files', (e) => { files = JSON.parse(e.data).files; if (!document.hidden) showFiles(); });
stream.addEventListener('test', (e) => showTest(JSON.parse(e.data)));
stream.addEventListener('units', (e) => showUnits(JSON.parse(e.data)));
stream.addEventListener('tune', (e) => showTune(JSON.parse(e.data)));
stream.addEventListener('trouble', () => { trouble = 'The readings stopped. Trying again in a few seconds.'; show(); });
stream.addEventListener('error', () => {
  endGpu(); endTuneWork();
  trouble = host ? 'The readings stopped. Starting them again…' : 'The readings stopped. Close this window and open Hardware Monitor again.';
  host?.postMessage('lost');
  $('summary').classList.add('hot'); put('summary', trouble); show();
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) show(); });
