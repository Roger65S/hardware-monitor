// Runs one stress test at a time, watches it, and stops it when time is up or
// something gets too hot. The load itself comes from stress.mjs, or from the
// page (gpu-stress.js) for the graphics card.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const GB = 2 ** 30;
export const PARTS = ['cpu', 'mem', 'gpu', 'disk'];
const LIMITS = { gpuC: 86, keepFreeGB: 4, leastFreeGB: 1.5, slowedTo: .6, fileGB: 2, diskSpareGB: 20 };
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);

export class StressTests {
  #folder; #tell; #child = null; #timer = null; #readings = 0; #lastReading = 0; #speeds = []; #loads = [];
  now = null; // the running test, or the last one that ended
  last = {}; // the last result for each part

  constructor(folder, tell) {
    this.#folder = folder; this.#tell = tell;
    fs.rmSync(path.join(folder, 'stress-test.tmp'), { force: true }); // left behind if the PC lost power
    try { this.last = JSON.parse(fs.readFileSync(path.join(folder, 'tests.json'), 'utf8')); } catch { }
  }
  get running() { return !!this.now?.running; }

  // Returns what is wrong, or null when the test has started.
  start(what, seconds, reading) {
    if (this.running) return 'A test is already running.';
    if (!PARTS.includes(what) || !(seconds >= 10 && seconds <= 1800)) return 'Choose a part and a time.';
    if (!reading || Date.now() - reading.t > 6000) return 'The readings have to be running first. Try again in a few seconds.';
    const hot = this.#tooHot(reading);
    if (hot) return `The ${hot === 'hot-gpu' ? 'graphics card' : 'drive'} is already too hot to test. Let it cool down first.`;
    let args = null, amount = null;
    if (what === 'cpu') args = ['cpu', amount = os.availableParallelism()];
    if (what === 'mem') {
      amount = Math.floor((reading.memTotal - reading.mem) / GB - LIMITS.keepFreeGB);
      if (amount < 1) return `Only ${((reading.memTotal - reading.mem) / GB).toFixed(1)} GB of memory is free, too little to test safely. Close some apps first.`;
      args = ['mem', amount];
    }
    if (what === 'gpu' && !reading.gpu) return 'The graphics card is not reporting, so it can’t be tested safely.';
    if (what === 'disk') {
      const disk = fs.statfsSync(this.#folder);
      if (disk.bavail * disk.bsize < (LIMITS.fileGB + LIMITS.diskSpareGB) * GB) return `The drive needs ${LIMITS.fileGB + LIMITS.diskSpareGB} GB free for this test.`;
      args = ['disk', amount = LIMITS.fileGB, this.#folder];
    }
    this.#readings = 0; this.#speeds = []; this.#loads = []; this.#lastReading = Date.now();
    this.now = { what, seconds, amount, running: true, started: Date.now(), elapsed: 0, errors: 0, load: null, speed: null, startSpeed: null, tempStart: this.#temp(what, reading), tempMax: null, rate: null, writeRate: null };
    if (args) this.#run(args);
    this.#timer = setInterval(() => {
      if (Date.now() - this.now.started >= seconds * 1000) this.stop('done');
      else if (Date.now() - this.#lastReading > 8000) this.stop('readings');
    }, 250);
    this.#tell(this.now);
    return null;
  }

  #run(args) {
    const child = this.#child = spawn(process.execPath, [path.join(here, 'stress.mjs'), ...args.map(String)], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => { });
    readline.createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.#child !== child) return;
      const said = JSON.parse(line);
      if (said.problem) { this.stop('problem', said.problem); return; }
      this.now.errors = said.errors;
      if (said.wrote) this.now.writeRate = said.wrote / ((Date.now() - this.now.started) / 1000);
      this.now.rate = said.rate; this.now.phase = said.phase;
    });
    child.on('error', (e) => { if (this.#child === child) this.stop('problem', e.message); });
    child.on('close', () => { if (this.#child === child) this.stop('problem', 'The test stopped by itself.'); });
  }

  #temp(what, r) { return what === 'gpu' ? r.gpu?.c ?? null : what === 'disk' ? r.diskC ?? null : null; }
  #tooHot(r) {
    if (r.gpu?.c >= LIMITS.gpuC) return 'hot-gpu';
    if (r.diskC != null && r.diskC >= (r.diskWarnC ?? 75) - 3) return 'hot-drive';
    return null;
  }

  // Called with every reading while a test runs.
  watch(r) {
    const t = this.now;
    this.#lastReading = Date.now(); this.#readings++;
    t.elapsed = Math.min(t.seconds, (Date.now() - t.started) / 1000);
    const load = { cpu: r.cpu, mem: (r.mem / r.memTotal) * 100, gpu: r.gpu?.load, disk: r.diskBusy }[t.what];
    const speed = { cpu: r.cpuMhz, gpu: r.gpu?.mhz }[t.what] ?? null, temp = this.#temp(t.what, r);
    if (this.#readings > 2) { // the first moments are still getting up to speed
      if (load != null) this.#loads.push(load);
      if (speed != null) this.#speeds.push(speed);
    }
    t.load = mean(this.#loads); t.speed = speed;
    if (this.#speeds.length >= 6) t.startSpeed = mean(this.#speeds.slice(0, 6));
    if (this.#speeds.length >= 12) t.lateSpeed = mean(this.#speeds.slice(-6));
    if (temp != null) t.tempMax = Math.max(t.tempMax ?? temp, temp);
    const hot = this.#tooHot(r);
    if (hot) this.stop(hot);
    else if (t.what === 'mem' && (r.memTotal - r.mem) / GB < LIMITS.leastFreeGB) this.stop('memory');
    else if (t.what === 'cpu' && t.lateSpeed && t.lateSpeed < t.startSpeed * LIMITS.slowedTo) this.stop('slowed');
    else this.#tell(t);
  }

  stop(why, note = null) {
    if (!this.running) return;
    clearInterval(this.#timer);
    const t = this.now, child = this.#child;
    this.#child = null;
    if (child) {
      child.stdin.end(); // lets it clean up after itself
      setTimeout(() => { if (child.exitCode == null) child.kill(); fs.rm(path.join(this.#folder, 'stress-test.tmp'), { force: true }, () => { }); }, 5000).unref();
    }
    Object.assign(t, { running: false, why, note, elapsed: Math.min(t.seconds, (Date.now() - t.started) / 1000), ended: Date.now() });
    this.last[t.what] = { ended: t.ended, elapsed: t.elapsed, why, errors: t.errors, load: t.load };
    try { fs.writeFileSync(path.join(this.#folder, 'tests.json'), JSON.stringify(this.last)); } catch { }
    this.#tell(t);
  }
}
