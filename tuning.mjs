// Overclocking for the graphics card. tune.cs makes the changes, with the
// permission Windows asks for. The page runs the test load (gpu-stress.js).
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import readline from 'node:readline';
import { randomBytes } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const median = (list) => (list.length ? [...list].sort((a, b) => a - b)[list.length >> 1] : 0);
// Small steps, and a stop well before the driver's own limits.
export const AUTO = { core: { step: 30, most: 210 }, mem: { step: 200, most: 1200 }, seconds: 14, final: 60, hotC: 86, decide: 120, slower: .97 };
const DECIDE = 20; // seconds to say "keep" after Apply
const WHY = { mistakes: 'made mistakes', crash: 'driver stopped', lost: 'stopped responding', hot: 'got too hot', slower: 'got slower', refused: 'refused' };
const same = (a, b) => ['core', 'mem', 'power'].every((k) => a[k] === b[k]);

// Runs tune.cs with permission. One line in, one line of JSON back.
async function connect(exe, gone) {
  const name = 'hardware-monitor-' + randomBytes(16).toString('hex'), token = randomBytes(16).toString('hex');
  const server = net.createServer();
  const answers = [];
  const socket = await new Promise((done, fail) => {
    server.on('error', fail);
    server.listen('\\\\.\\pipe\\' + name, () => {
      spawn(exe, ['start', name, token], { windowsHide: true, stdio: 'ignore' }).on('exit', (code) => { if (code) fail(new Error(code === 5 ? 'declined' : 'Windows didn’t allow it.')); });
    });
    server.on('connection', (s) => {
      let first = true;
      s.on('error', () => { });
      readline.createInterface({ input: s }).on('line', (line) => {
        if (first) { first = false; if (line === token) done(s); else s.destroy(); return; }
        const next = answers.shift();
        if (next) next(JSON.parse(line)); else gone(JSON.parse(line));
      });
    });
    setTimeout(() => fail(new Error('Windows didn’t answer in time.')), 120_000).unref();
  }).catch((e) => { server.close(); throw e; });
  const link = { ask: (line) => new Promise((r) => { answers.push(r); socket.write(line + '\n'); }), say: (line) => socket.write(line + '\n'), end: () => { socket.end(); server.close(); }, open: true };
  answers.push(() => { }); // it says hello with its settings
  socket.on('close', () => { link.open = false; server.close(); for (const a of answers.splice(0)) a({ error: 'The connection to the graphics card closed.' }); gone(null); });
  return link;
}

export class Tuning {
  #folder; #exe; #tell; #connect; #link = null; #beat = null; #hold = null; #timer = null; #stop = false; #hot = false; #seen = [];
  state = { mode: 'idle', now: null, normal: null, limits: null, note: '', log: [], job: null, until: null, found: null, compare: null };

  constructor({ folder, exe, tell, connect: how = connect, read = null, auto = AUTO }) {
    this.#folder = folder; this.#exe = exe; this.#tell = tell; this.#connect = how; this.auto = auto;
    if (read) this.read = read;
    // Written before each step, so a freeze is remembered after the restart.
    try { this.crashed = JSON.parse(fs.readFileSync(this.#file, 'utf8')); } catch { this.crashed = null; }
    try { this.state.compare = JSON.parse(fs.readFileSync(path.join(folder, 'compare.json'), 'utf8')); } catch { }
  }
  get #file() { return path.join(this.#folder, 'tuning-step.json'); }
  get busy() { return this.state.mode !== 'idle'; }
  get testing() { return !!this.state.job; }
  #say(change) { Object.assign(this.state, change); this.#tell(this.state); }

  async read() {
    const exe = await this.#exe();
    return new Promise((done) => execFile(exe, ['read'], { windowsHide: true, timeout: 10_000, encoding: 'utf8' }, (e, out) => { try { done(JSON.parse(out)); } catch { done({ error: 'The graphics card didn’t answer.' }); } }));
  }
  async look() {
    if (!this.busy) { const { error = '', now = null, normal = null, limits = null } = await this.read(); if (!this.busy) Object.assign(this.state, { now, normal, limits, problem: error }); }
    return { ...this.state, crashed: this.crashed };
  }

  async #open() {
    if (this.#link?.open) return true;
    this.#say({ mode: 'asking', note: 'Windows is asking for your permission. Choose Yes to go on.' });
    try { this.#link = await this.#connect(await this.#exe(), (said) => this.#lost(said)); return true; } catch (e) {
      this.#say({ mode: 'idle', note: e.message === 'declined' ? 'Nothing was changed, because permission wasn’t given.' : e.message });
      return false;
    }
  }
  // It went back by itself, or stopped.
  #lost(said) {
    if (!said) this.#link = null;
    this.#stop = true;
    if (this.state.mode === 'trial') this.#end('Went back to the last settings.', said?.now);
  }
  #holding(on) {
    clearInterval(this.#hold);
    if (on) this.#hold = setInterval(() => { if (this.#link?.open) this.#link.say('hold'); }, 1500);
  }
  #end(note, now) {
    this.#holding(false); clearTimeout(this.#timer);
    this.#forget();
    this.#say({ mode: 'idle', note, job: null, until: null, found: null, ...(now ? { now } : {}) });
  }
  #valid(s) { const l = this.state.limits; return l && ['core', 'mem', 'power'].every((k) => Number.isInteger(s[k]) && s[k] >= l[k][0] && s[k] <= l[k][1]); }
  // Another program, such as an antivirus, may hold the file for a moment.
  #note(s) { try { fs.writeFileSync(this.#file, JSON.stringify({ ...s, at: Date.now() })); } catch { } }
  #forget(tries = 5) { try { fs.rmSync(this.#file, { force: true }); } catch { if (tries) setTimeout(() => { if (!this.busy) this.#forget(tries - 1); }, 1000).unref(); } }

  // ---- By hand
  async apply(s) {
    if (this.busy) return 'Something is already running.';
    await this.look();
    if (!this.#valid(s)) return this.state.problem || 'Those settings are outside what the card allows.';
    if (!(await this.#open())) return null;
    this.#note(s);
    const said = await this.#link.ask(`try ${s.core} ${s.mem} ${s.power}`);
    if (said.error) { const back = this.#link?.open ? await this.#link.ask('back') : said; this.#end('The card refused: ' + said.error, back.now); return null; }
    this.#trial(said.now, DECIDE, null);
    return null;
  }
  #trial(now, seconds, found) {
    this.#holding(true);
    this.#say({ mode: 'trial', now, note: '', job: null, until: Date.now() + seconds * 1000, found });
    this.#timer = setTimeout(() => this.back(), seconds * 1000);
  }
  async keep() {
    if (this.state.mode !== 'trial') return;
    clearTimeout(this.#timer);
    const said = await this.#link.ask('keep');
    if (said.error) { await this.back(); return; }
    this.#end('Kept. These settings last until you restart the PC.', said.now); this.crashed = null;
  }
  async back() {
    if (this.state.mode === 'auto' || this.state.mode === 'compare') { this.#stop = true; return; }
    if (this.state.mode !== 'trial') return;
    clearTimeout(this.#timer);
    const said = this.#link?.open ? await this.#link.ask('back') : {};
    this.#end('Went back to the last settings.', said.now);
  }
  async normal() {
    if (this.busy) return 'Something is already running.';
    await this.look();
    if (!(await this.#open())) return null;
    const said = await this.#link.ask('normal');
    this.#end(said.error ? 'The card refused: ' + said.error : 'Back to normal speed.', said.now); this.crashed = null;
    return null;
  }

  // ---- By itself
  // The page calls these while it runs the load.
  beat(job, data) { if (this.state.job?.id === job && this.#beat) this.#beat(data); }
  watch(reading) {
    if (this.state.job?.bench && reading.gpu) this.#seen.push(reading.gpu);
    if (this.busy && reading.gpu?.c >= this.auto.hotC) this.#hot = true;
  }

  #measure(seconds, reference) {
    const id = randomBytes(6).toString('hex');
    return new Promise((done) => {
      const rates = []; let first = 0, last = Date.now(), info = null;
      const finish = (ok, why) => { clearInterval(tick); this.#beat = null; this.#say({ job: null }); done({ ok, why, rate: median(rates.slice(2)), info }); };
      const tick = setInterval(() => {
        if (this.#stop) finish(false, 'stopped');
        else if (this.#hot) finish(false, 'hot');
        else if (Date.now() - last > (first ? 5000 : 15_000)) finish(false, 'lost');
        else if (first && Date.now() - first > seconds * 1000) finish(true, 'done');
      }, 200);
      this.#seen = [];
      this.#beat = (d) => {
        last = Date.now(); first ||= last;
        if (d.problem) { finish(false, 'crash'); return; }
        if (d.errors > 0) { finish(false, 'mistakes'); return; }
        if (d.score) { info = d.score; finish(true, 'done'); return; }
        rates.push(d.rate); info = { rounds: d.rounds, reference: d.reference };
      };
      this.#say({ job: { id, seconds, ...reference } });
    });
  }

  // ---- Before and after
  // Normal, overclocked, overclocked, normal, so warming up counts against neither.
  async #scores(target) {
    const got = { normal: [], faster: [] }, order = ['normal', 'faster', 'faster', 'normal'];
    for (const [i, which] of order.entries()) {
      const s = which === 'normal' ? this.state.normal : target;
      if (which === 'faster') this.#note(target);
      if (!this.#link?.open) return { ok: false, why: 'stopped' };
      const said = await this.#link.ask(`try ${s.core} ${s.mem} ${s.power}`);
      if (said.error) return { ok: false, why: 'refused', which };
      this.#say({ now: said.now, note: `Comparing, part ${i + 1} of ${order.length}: ${which === 'normal' ? 'normal speed' : 'overclocked'}` });
      const r = await this.#measure(60, { bench: true });
      if (!r.ok) return { ...r, which };
      const seen = this.#seen.slice(3), w = seen.map((g) => g.w).filter((v) => v != null); // the first readings are from before it got going
      got[which].push({ ...r.info, w: w.length ? w.reduce((a, b) => a + b, 0) / w.length : null, c: seen.length ? Math.max(...seen.map((g) => g.c)) : null });
    }
    const both = (list) => Object.fromEntries(Object.keys(list[0]).map((k) => [k, list.some((x) => x[k] == null) ? null : k === 'c' ? Math.max(...list.map((x) => x.c)) : list.reduce((a, x) => a + x[k], 0) / list.length]));
    // How far apart two runs at the same speed were: what other apps and chance add.
    const spread = Math.max(...Object.values(got).flatMap(([a, b]) => ['d3', 'calc', 'mem'].map((k) => Math.abs(a[k] - b[k]) / ((a[k] + b[k]) / 2))));
    const compare = { at: Date.now(), set: target, normal: both(got.normal), faster: both(got.faster), spread };
    try { fs.writeFileSync(path.join(this.#folder, 'compare.json'), JSON.stringify(compare)); } catch { }
    if (!this.#link?.open) return { ok: false, why: 'stopped' };
    const said = await this.#link.ask(`try ${target.core} ${target.mem} ${target.power}`);
    if (said.error) return { ok: false, why: 'refused', which: 'faster' };
    this.#say({ compare, now: said.now });
    return { ok: true };
  }

  async compare() {
    const trial = this.state.mode === 'trial', found = this.state.found;
    if (this.busy && !trial) return 'Something is already running.';
    if (!trial) await this.look();
    if (!this.state.now) return this.state.problem || 'The graphics card didn’t answer.';
    const target = { ...this.state.now };
    if (same(target, this.state.normal)) return 'Overclock it first, then compare.';
    clearTimeout(this.#timer);
    this.#stop = false; this.#hot = false;
    if (!trial && !(await this.#open())) return null;
    this.#holding(true);
    this.#say({ mode: 'compare', note: 'Getting ready to compare', until: null });
    this.#scores(target).then(async (r) => {
      if (r.ok && trial) { this.#trial(this.state.now, this.auto.decide, found); return; }
      if (!r.ok && r.why !== 'stopped' && r.which === 'faster') { const said = this.#link?.open ? await this.#link.ask('normal') : {}; this.#end(`The card ${WHY[r.why]} at this speed, so it’s back to normal. Try lower settings.`, said.now); return; }
      const said = this.#link?.open ? await this.#link.ask('back') : {};
      this.#end(r.ok ? '' : r.why === 'stopped' ? 'Stopped. Back to the last settings.' : `The card ${WHY[r.why]} at normal speed, so there’s nothing to compare.`, said.now);
    }).catch((e) => { this.#link?.end(); this.#end('It stopped: ' + e.message); });
    return null;
  }

  async startAuto() {
    if (this.busy) return 'Something is already running.';
    await this.look();
    if (!this.state.limits) return this.state.problem || 'The graphics card didn’t answer.';
    this.#stop = false; this.#hot = false;
    if (!(await this.#open())) return null;
    this.#run().catch((e) => { this.#link?.end(); this.#end('It stopped: ' + e.message); });
    return null;
  }

  async #run() {
    const a = this.auto, power = this.state.now.power, limits = this.state.limits, log = [];
    let reference = null, mix = {};
    const add = (text) => { log.push(text); this.#say({ log: [...log] }); };
    const name = (s) => `${s.core >= 0 ? '+' : ''}${s.core} core, ${s.mem >= 0 ? '+' : ''}${s.mem} memory`;
    const attempt = async (s, seconds) => {
      this.#note(s);
      this.#hot = false;
      if (!this.#link?.open) return { ok: false, why: 'stopped' };
      const said = await this.#link.ask(`try ${s.core} ${s.mem} ${power}`);
      if (said.error) return { ok: false, why: 'refused' };
      this.#say({ now: said.now, note: `Testing ${name(s)}` });
      const result = await this.#measure(seconds, { ...reference, ...mix });
      if (!result.ok && this.#link?.open) { await this.#link.ask(`try 0 0 ${power}`); if (result.why !== 'stopped') await wait(a.rest ?? 5000); } // let the driver recover at normal speed
      return result;
    };
    const stopped = async (note) => { const said = this.#link?.open ? await this.#link.ask('back') : {}; this.#end(note, said.now); };

    this.#say({ mode: 'auto', log: [], note: 'Checking normal speed first', found: null, until: null });
    this.#holding(true);
    const normal = await attempt({ core: 0, mem: 0 }, a.seconds);
    if (normal.why === 'stopped') { await stopped('Stopped. Nothing was changed.'); return; }
    if (!normal.ok) { await stopped(`The card ${WHY[normal.why]} at normal speed, so it’s best not to overclock it.`); return; }
    reference = normal.info; add('Normal speed: passed');
    const gain = (rate, from) => (rate / from > 1.01 ? `, ${((rate / from - 1) * 100).toFixed(0)}% faster` : ''); // smaller than that is noise

    // The last freeze sets the ceiling, two steps below where it happened.
    const best = { core: 0, mem: 0 };
    for (const key of ['core', 'mem']) {
      const { step, most } = a[key], ceiling = Math.min(most, limits[key][1], this.crashed?.[key] > 0 ? this.crashed[key] - 2 * step : Infinity);
      let from = normal.rate, top = normal.rate, good = 0;
      if (key === 'mem') { // more memory work from here, so first see how fast that is without a change
        mix = { memory: 8 };
        const r = await attempt({ ...best }, a.seconds);
        if (r.why === 'stopped') { await stopped('Stopped. Back to the last settings.'); return; }
        if (!r.ok) { add(`${name(best)}: ${WHY[r.why]}`); best.core = Math.max(0, best.core - 2 * a.core.step); mix = {}; continue; }
        from = top = r.rate;
      }
      for (let v = step; v <= ceiling; v += step) {
        const s = { ...best, [key]: v }; let r = await attempt(s, a.seconds);
        if (r.why === 'stopped') { await stopped('Stopped. Back to the last settings.'); return; }
        // Memory corrects its own mistakes by going slower, so slower means too far.
        // Checked twice, because other apps use the card too.
        const low = () => key === 'mem' && r.ok && r.rate < top * a.slower;
        if (low()) r = await attempt(s, a.seconds);
        if (r.why === 'stopped') { await stopped('Stopped. Back to the last settings.'); return; }
        const slower = low();
        if (!r.ok || slower) { add(`${name(s)}: ${WHY[slower ? 'slower' : r.why]}`); good = Math.max(0, good - step); break; }
        good = v; top = Math.max(top, r.rate); add(`${name(s)}: passed${gain(r.rate, from)}`);
      }
      best[key] = good;
    }
    mix = {};
    for (;;) {
      if (!best.core && !best.mem) { await stopped('Nothing faster was steady, so it stays at normal speed.'); return; }
      this.#say({ note: 'One long last check' });
      const r = await attempt(best, a.final);
      if (r.why === 'stopped') { await stopped('Stopped. Back to the last settings.'); return; }
      if (r.ok) {
        add(`${name(best)}: passed the long check`);
        const c = await this.#scores({ ...best, power });
        if (c.why === 'stopped') { await stopped('Stopped. Back to the last settings.'); return; }
        if (c.ok) { this.#trial(this.state.now, a.decide, { ...best }); return; }
        add(`${name(best)}: ${WHY[c.why]} in the comparison`);
      } else add(`${name(best)}: ${WHY[r.why]} in the long check`);
      best.core = Math.max(0, best.core - a.core.step); best.mem = Math.max(0, best.mem - a.mem.step);
    }
  }

  // The window closed: nothing untested is left on.
  leave() { if (this.state.mode === 'auto' || this.state.mode === 'compare') this.#stop = true; else if (this.state.mode === 'trial') this.back(); else if (this.#link?.open) { this.#link.end(); this.#link = null; } }
  close() { this.#link?.end(); }
}
