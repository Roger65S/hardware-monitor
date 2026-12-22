// Hardware Monitor: collects readings from this PC and shows them on a local page.
// Listens on 127.0.0.1 only. Saved history stays on this PC (see history.mjs).
// With recording off, it closes itself shortly after the window is closed.
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn, execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { place } from './places.mjs';
import { History, KEEP_DAYS } from './history.mjs';
import { StressTests } from './tests.mjs';
import { Budget } from './budget.mjs';
import { Tuning } from './tuning.mjs';
import * as build from './build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.argv[2]) || 5220;
// Kept out of OneDrive so the database is not uploaded every minute.
const DATA = process.argv[3] || path.join(os.homedir(), '.hardware-monitor');
const KEEP = 15 * 60; // seconds kept in memory for the live view
const system32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');

const saved = new History(DATA);
const settingsFile = path.join(DATA, 'settings.json');
let recording = true, strip = true, fahrenheit = false;
try { const s = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); recording = s.recording !== false; strip = s.strip !== false; fahrenheit = s.fahrenheit === true; } catch { }
const keepSettings = () => fs.writeFileSync(settingsFile, JSON.stringify({ recording, strip, fahrenheit }));

const clients = new Set();
const history = [];
let info = null;
let flows = [];
let connections = '[]';
let gpu = null;
let gpuAt = 0;
let closing = false;
const children = new Set();

function send(res, event, data) {
  res.write(`event: ${event}\ndata: ${data}\n\n`);
}
function broadcast(event, data) {
  for (const res of clients) send(res, event, data);
}

const tests = new StressTests(DATA, (test) => broadcast('test', JSON.stringify(test)));
const budget = new Budget();
const tuning = new Tuning({ folder: DATA, exe: () => build.tune(DATA), tell: (state) => broadcast('tune', JSON.stringify(state)) });

// Start a helper program and start it again if it stops.
function keepRunning(command, args, onLine, onFail, onStart = () => { }) {
  let last = '';
  const child = spawn(command, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  children.add(child);
  child.stdin.on('error', () => { });
  onStart(child);
  readline.createInterface({ input: child.stdout }).on('line', onLine);
  child.stderr.on('data', (d) => { last = (last + d).slice(-2000); });
  child.on('error', (e) => { last = e.message; });
  child.on('close', () => {
    children.delete(child);
    if (closing) return;
    onFail(last.trim());
    setTimeout(() => { if (!closing) keepRunning(command, args, onLine, onFail, onStart); }, 5000);
  });
}

// ---- Graphics card (NVIDIA's own tool, installed with the driver) ----------
const GPU_FIELDS = {
  name: 'name', load: 'utilization.gpu', mem: 'memory.used', memTotal: 'memory.total',
  c: 'temperature.gpu', w: 'power.draw', wMax: 'power.limit', fan: 'fan.speed',
  mhz: 'clocks.gr', mhzMax: 'clocks.max.gr', memMhz: 'clocks.mem',
};
keepRunning(path.join(system32, 'nvidia-smi.exe'),
  [`--query-gpu=${Object.values(GPU_FIELDS).join(',')}`, '--format=csv,noheader,nounits', '--loop-ms=1000'],
  (line) => {
    const parts = line.split(',').map((s) => s.trim());
    const keys = Object.keys(GPU_FIELDS);
    if (parts.length !== keys.length) return;
    gpu = Object.fromEntries(keys.map((k, i) => {
      if (k === 'name') return [k, parts[i].replace(/^NVIDIA /, '')];
      const n = Number(parts[i]);
      return [k, parts[i] !== '' && Number.isFinite(n) ? n : null];
    }));
    gpuAt = Date.now();
  },
  (why) => { gpu = null; console.error('nvidia-smi stopped:', why); });

// ---- Where the network traffic goes ----------------------------------------
// Each connection arrives as [process, app name, address, port, how many].
function sortConnections(list) {
  const byFlow = new Map(), byRow = new Map();
  for (const [id, name, ip, port, count] of list) {
    const p = place(ip);
    const flow = byFlow.get(id + '\n' + p.place) ?? { id, name, place: p.place, count: 0 };
    flow.count += count; byFlow.set(id + '\n' + p.place, flow);
    const row = byRow.get(`${id} ${ip} ${port}`) ?? { id, name, place: p.place, host: p.host, ip, port, count: 0 };
    row.count += count; byRow.set(`${id} ${ip} ${port}`, row);
  }
  flows = [...byFlow.values()].sort((a, b) => b.count - a.count);
  connections = JSON.stringify([...byRow.values()]);
}

// File names are only watched while a window is open, and never saved.
let collector = null;
const watchFiles = (on) => { if (collector?.stdin.writable) collector.stdin.write(on ? 'files on\n' : 'files off\n'); };

// ---- Everything else --------------------------------------------------------
keepRunning(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'RemoteSigned', '-File', path.join(here, 'collector.ps1')],
  (line) => {
    let reading;
    try { reading = JSON.parse(line); } catch { return; }
    if (reading.info) {
      info = reading;
      broadcast('info', line);
      return;
    }
    if (reading.files) {
      broadcast('files', line);
      return;
    }
    if (reading.connections) {
      sortConnections(reading.connections);
      delete reading.connections;
      broadcast('connections', connections);
    }
    reading.flows = flows;
    reading.gpu = gpu && Date.now() - gpuAt < 5000 ? gpu : null;
    history.push(reading);
    if (history.length > KEEP) history.shift();
    // A stress test isn't real use, so it stays out of the saved history and Records.
    if (tuning.busy) tuning.watch(reading);
    if (tests.running) tests.watch(reading);
    else if (recording && !tuning.testing) saved.add(reading);
    tellStrip(reading);
    broadcast('reading', JSON.stringify(reading));
  },
  (why) => {
    console.error('collector stopped:', why);
    broadcast('trouble', JSON.stringify(why.split('\n')[0] || 'The readings stopped.'));
  },
  (child) => { collector = child; watchFiles(clients.size > 0); });

// ---- Close when nobody is looking ------------------------------------------
let idle = null;
function closeSoon(ms) {
  clearTimeout(idle);
  if (!recording && !strip) idle = setTimeout(shutDown, ms);
}
function shutDown() {
  if (closing) return;
  tests.stop('closed');
  tuning.close(); // anything not kept goes back by itself
  closing = true;
  for (const child of children) child.kill();
  saved.close();
  process.exit(0);
}
process.on('SIGINT', shutDown);
process.on('SIGTERM', shutDown);
closeSoon(90_000);

// ---- The strip on the taskbar, shown while no window is open (strip.cs) ------
let stripApp = null, closedAt = 0;
function tellStrip(r) {
  if (!stripApp?.stdin.writable) return;
  if (!strip || clients.size || Date.now() - closedAt < 1200) { stripApp.stdin.write(strip ? 'hide\n' : 'off\n'); return; }
  const n = (v, digits = 0) => (v == null ? '-' : v.toFixed(digits));
  stripApp.stdin.write(['show', n(r.cpu), n((r.mem / r.memTotal) * 100), n(r.gpu?.load), n(r.gpu && fahrenheit ? r.gpu.c * 1.8 + 32 : r.gpu?.c), n(r.mem / 2 ** 30, 1), n(r.memTotal / 2 ** 30, 1), fahrenheit ? 'F' : 'C'].join(' ') + '\n');
}
// Only for the real monitor, not a test copy with its own data folder.
if (!process.argv[3]) {
  build.strip(DATA).then((exe) => {
    if (closing) return;
    keepRunning(exe, [], (line) => {
      if (line === 'quit') shutDown();
      else if (line === 'open') spawn(process.execPath, [path.join(here, 'launch.mjs')], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
    }, (why) => { stripApp = null; if (why) console.error('strip stopped:', why); }, (child) => { stripApp = child; });
  }, (e) => console.error('strip:', e.message));
}

function storage() {
  return { recording, strip, bytes: saved.size(), oldest: saved.oldest(), days: KEEP_DAYS, folder: DATA };
}

// ---- Slower questions, asked only when their window is opened ---------------
// Each script's answer is kept for a while, so opening it again is instant.
const answers = new Map();
function ask(script, keepFor) {
  const known = answers.get(script);
  if (known && Date.now() - known.at < keepFor) return known.answer;
  const answer = new Promise((done, fail) => {
    execFile(path.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(here, script)],
      { windowsHide: true, timeout: 90_000, maxBuffer: 8e6, encoding: 'utf8' },
      (err, out) => {
        try { done(JSON.parse(out)); } catch { answers.delete(script); console.error(script + ':', err?.message ?? 'no answer'); fail(new Error('No answer')); }
      });
  });
  answers.set(script, { at: Date.now(), answer });
  return answer;
}

// ---- Free up memory and Reset (tidy.cs) ---------------------------------------
// Only the page can ask for these. The connection for AI apps has no way to.
const tidy = async (...args) => {
  const exe = await build.tidy(DATA);
  return new Promise((done, fail) => execFile(exe, [args[0], String(process.pid), ...args.slice(1)], { windowsHide: true, timeout: 40_000, maxBuffer: 8e6, encoding: 'utf8' }, (err, out) => {
    try { const said = JSON.parse(out); if (said.error) throw new Error(said.error); done(said); } catch (e) { console.error('tidy:', err?.message ?? e.message); fail(e); }
  }));
};
let tidying = false; // one at a time

// ---- The page ---------------------------------------------------------------
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.css': ['app.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/gpu-bench.js': ['gpu-bench.js', 'text/javascript; charset=utf-8'],
  '/gpu-stress.js': ['gpu-stress.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const wallpaper = path.join(process.env.APPDATA || '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper');

const server = http.createServer((req, res) => {
  // Only answer this PC's own address, so no website can reach in.
  const host = req.headers.host;
  if ((host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) || (req.method === 'POST' ? req.headers.origin !== `http://${host}` : req.method !== 'GET')) {
    res.writeHead(403).end();
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'");
  const { pathname: url, searchParams: query } = new URL(req.url, `http://${host}`);
  const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));

  if (req.method === 'POST') {
    if (url === '/test') {
      const problem = tuning.busy ? 'Finish overclocking first.' : clients.size ? tests.start(query.get('what'), Number(query.get('seconds')), history.at(-1)) : 'Open the monitor first.';
      json(problem ? { error: problem } : tests.now, problem ? 409 : 200);
      return;
    }
    if (url === '/test/stop') {
      tests.stop(query.has('problem') ? 'problem' : 'stopped', query.get('problem')?.slice(0, 200));
      json(tests.now);
      return;
    }
    if (url.startsWith('/tune/')) {
      const what = url.slice(6), number = (k) => Number(query.get(k));
      if (what === 'beat') { tuning.beat(query.get('job'), { rate: number('rate'), errors: number('errors'), rounds: number('rounds'), reference: query.get('reference'), problem: query.get('problem'), score: query.has('d3') ? { d3: number('d3'), calc: number('calc'), mem: number('mem') } : null }); json({}); return; }
      const go = { apply: () => tuning.apply({ core: number('core'), mem: number('mem'), power: number('power') }), auto: () => tuning.startAuto(), compare: () => tuning.compare(), keep: () => tuning.keep(), back: () => tuning.back(), normal: () => tuning.normal() }[what];
      if (!go) { res.writeHead(404).end(); return; }
      if (tests.running) { json({ error: 'Stop the stress test first.' }, 409); return; }
      go().then((problem) => json(problem ? { error: problem } : tuning.state, problem ? 409 : 200), () => json({ error: 'The graphics card didn’t answer.' }, 500));
      return;
    }
    if (url === '/trim' || url === '/close') {
      const ids = query.get('ids') ?? '';
      if (tidying) { json({ error: 'Still working on the last one.' }, 409); return; }
      if (url === '/close' && !/^[pw]\d+:\d+(,[pw]\d+:\d+){0,400}$/.test(ids)) { json({ error: 'Choose something to close.' }, 400); return; }
      tidying = true;
      (url === '/trim' ? tidy('trim') : tidy('close', ids, ...(query.get('force') === '1' ? ['force'] : [])))
        .then((said) => json(said), () => json({ error: 'Windows didn’t answer. Try again.' }, 500)).finally(() => { tidying = false; });
      return;
    }
    if (url === '/reserve' || url === '/release') {
      if (!history.length) { json({ error: 'The first readings are not in yet.' }, 503); return; }
      const answer = url === '/release' ? budget.release(query.get('id'))
        : budget.reserve({ name: query.get('name')?.trim(), cpu: Number(query.get('cpu')), mem: Number(query.get('mem')), minutes: Number(query.get('minutes')) }, history);
      json({ ...answer, ...(answer.error ? {} : { now: budget.look(history, info, tests.running || tuning.testing) }) }, answer.error ? 400 : 200);
      return;
    }
    if (url === '/recording') {
      recording = query.get('on') === '1';
      keepSettings();
      if (!recording) saved.save();
      if (clients.size === 0) closeSoon(20_000);
    } else if (url === '/strip') {
      strip = query.get('on') === '1';
      keepSettings();
      if (clients.size === 0) closeSoon(20_000);
    } else if (url === '/units') {
      fahrenheit = query.get('f') === '1';
      keepSettings();
      broadcast('units', String(fahrenheit));
    } else if (url === '/forget') {
      saved.forget();
    } else {
      res.writeHead(404).end();
      return;
    }
    json(storage());
    return;
  }

  if (url === '/hello') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('hardware-monitor');
  } else if (url === '/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
    send(res, 'units', String(fahrenheit));
    if (info) send(res, 'info', JSON.stringify(info));
    send(res, 'history', JSON.stringify(history));
    send(res, 'connections', connections);
    if (tests.now) send(res, 'test', JSON.stringify(tests.now));
    clients.add(res);
    if (stripApp?.stdin.writable) stripApp.stdin.write('hide\n');
    if (clients.size === 1) watchFiles(true);
    clearTimeout(idle);
    req.on('close', () => {
      clients.delete(res);
      closedAt = Date.now();
      if (clients.size === 0) {
        watchFiles(false); closeSoon(20_000);
        setTimeout(() => { if (clients.size === 0) { tests.stop('closed'); tuning.leave(); } }, 2000); // never left running unseen
      }
    });
  } else if (url === '/history') {
    const from = Number(query.get('from')), to = Number(query.get('to'));
    if (!(from > 0 && to > from && to - from <= 100 * 86_400_000)) { res.writeHead(400).end(); return; }
    json(saved.range(from, to));
  } else if (url === '/moment') {
    const from = Number(query.get('from')), step = Number(query.get('step'));
    if (!(from > 0 && step >= 60_000 && step <= 86_400_000)) { res.writeHead(400).end(); return; }
    json(saved.between(from, from + step, 'minutes'));
  } else if (url === '/specs') {
    ask('specs.ps1', 600_000).then(json, () => res.writeHead(500).end());
  } else if (url === '/crashes') {
    ask('crashes.ps1', 120_000).then((found) => json({ ...found, crashes: found.crashes.map((c) => ({ ...c, before: saved.justBefore(c.t) })) })).catch(() => res.writeHead(500).end());
  } else if (url === '/records') {
    const from = Number(query.get('from'));
    if (!(from >= 0)) { res.writeHead(400).end(); return; }
    json(saved.records(from));
  } else if (url === '/tune') {
    tuning.look().then((state) => json(state), () => json({ problem: 'The graphics card didn’t answer.' }));
  } else if (url === '/open') {
    tidy('list').then((said) => json(said), () => json({ error: 'Windows didn’t answer. Try again.' }, 500));
  } else if (url === '/budget') {
    if (history.length) json(budget.look(history, info, tests.running || tuning.testing));
    else json({ error: 'The first readings are not in yet.' }, 503);
  } else if (url === '/tests') {
    json(tests.last);
  } else if (url === '/connect') {
    json({ command: process.execPath, args: [path.join(here, 'mcp.mjs')] });
  } else if (url === '/storage') {
    json(storage());
  } else if (url === '/wallpaper') {
    fs.readFile(wallpaper, (err, data) => {
      if (err) { res.writeHead(404).end(); return; }
      const png = data[0] === 0x89 && data[1] === 0x50;
      res.writeHead(200, { 'Content-Type': png ? 'image/png' : 'image/jpeg' }).end(data);
    });
  } else if (FILES[url]) {
    const [file, type] = FILES[url];
    fs.readFile(path.join(here, file), (err, data) => {
      if (err) { res.writeHead(500).end(); return; }
      res.writeHead(200, { 'Content-Type': type }).end(data);
    });
  } else {
    res.writeHead(404).end();
  }
});
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : e.message);
  closing = true;
  for (const child of children) child.kill();
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log(`Hardware Monitor on http://127.0.0.1:${PORT}`));
