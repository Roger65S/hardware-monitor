// Saves one record a minute to a small database on this PC, so earlier hours
// and days can be looked back on. Records have the same shape as live readings.
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';

const MINUTE = 60_000, HOUR = 60 * MINUTE;
export const KEEP_DAYS = 90;

// The numbers drawn on graphs, each kept as an average and a peak.
const METRICS = {
  cpu: (r) => r.cpu, cpuW: (r) => r.cpuW, gpu: (r) => r.gpu?.load, gpuW: (r) => r.gpu?.w, gpuC: (r) => r.gpu?.c,
  diskC: (r) => r.diskC, mem: (r) => r.mem, read: (r) => r.read, write: (r) => r.write, down: (r) => r.down, up: (r) => r.up,
};
const shape = (m) => ({
  cpu: m.cpu, cpuW: m.cpuW, gpu: m.gpu == null && m.gpuC == null ? null : { load: m.gpu, w: m.gpuW, c: m.gpuC },
  diskC: m.diskC, mem: m.mem, read: m.read, write: m.write, down: m.down, up: m.up,
});
const AVERAGED = ['cpu', 'cpuMhz', 'cpuW', 'mem', 'memTotal', 'memCache', 'commit', 'commitLimit', 'processes', 'threads', 'read', 'write', 'diskBusy', 'diskMs', 'diskC', 'down', 'up'];
const GPU_AVERAGED = ['load', 'mem', 'c', 'w', 'fan', 'mhz', 'memMhz'];
const round = (n) => (Math.abs(n) >= 1000 ? Math.round(n) : Math.round(n * 10) / 10);

function average(list, get) {
  let sum = 0, weight = 0;
  for (const r of list) { const v = get(r); if (v != null) { sum += v * (r.n ?? 1); weight += r.n ?? 1; } }
  return weight ? round(sum / weight) : null;
}

// Fold many readings (or many records) into one.
export function combine(list) {
  const last = list[list.length - 1];
  const seconds = list.reduce((n, r) => n + (r.n ?? 1), 0);
  const out = { t: list[0].t, n: seconds, uptime: last.uptime, volumes: last.volumes, net: last.net, diskWarnC: last.diskWarnC };
  for (const key of AVERAGED) out[key] = average(list, (r) => r[key]);
  for (const key of ['cores', 'coreMhz']) out[key] = last[key].map((_, i) => average(list, (r) => r[key][i]));
  const lastGpu = list.findLast((r) => r.gpu)?.gpu;
  out.gpu = lastGpu ? { ...lastGpu, ...Object.fromEntries(GPU_AVERAGED.map((k) => [k, average(list, (r) => r.gpu?.[k])])) } : null;

  const peaks = {};
  for (const [key, get] of Object.entries(METRICS)) {
    let most = null;
    for (const r of list) { const v = get(r.peak ?? r); if (v != null && (most == null || v > most)) most = v; }
    peaks[key] = most;
  }
  out.peak = shape(peaks);

  // Apps: share of the whole period, so something busy for a moment does not look busy all day.
  const apps = new Map();
  for (const r of list) for (const a of r.apps) {
    const s = r.n ?? 1, present = a.n ?? s;
    const app = apps.get(a.id) ?? { id: a.id, name: a.name, count: 0, cpu: 0, gpu: 0, read: 0, write: 0, mem: 0, n: 0 };
    app.name = a.name; app.count = Math.max(app.count, a.count);
    app.cpu += a.cpu * s; app.gpu += a.gpu * s; app.read += (a.read ?? 0) * s; app.write += (a.write ?? 0) * s; app.mem += a.mem * present; app.n += present;
    apps.set(a.id, app);
  }
  const all = [...apps.values()].map((a) => ({ ...a, cpu: Math.round((a.cpu / seconds) * 100) / 100, gpu: Math.round((a.gpu / seconds) * 100) / 100, read: Math.round(a.read / seconds), write: Math.round(a.write / seconds), mem: Math.round(a.mem / a.n) }));
  const keep = new Set();
  for (const key of ['cpu', 'mem', 'gpu', 'read', 'write']) all.sort((a, b) => b[key] - a[key]).slice(0, 12).forEach((a) => keep.add(a));
  out.apps = [...keep];

  const flows = new Map();
  for (const r of list) for (const f of r.flows ?? []) {
    const key = f.id + '\n' + f.place, old = flows.get(key);
    if (!old || f.count > old.count) flows.set(key, f);
  }
  out.flows = [...flows.values()].sort((a, b) => b.count - a.count).slice(0, 60);
  return out;
}

const pack = (record) => deflateRawSync(JSON.stringify(record));
const unpack = (blob) => JSON.parse(inflateRawSync(blob).toString());

export class History {
  constructor(folder) {
    fs.mkdirSync(folder, { recursive: true });
    this.folder = folder;
    this.file = path.join(folder, 'history.db');
    this.db = new DatabaseSync(this.file);
    const names = Object.keys(METRICS);
    this.db.exec(`PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS minutes (t INTEGER PRIMARY KEY, memTotal REAL, ${names.map((n) => `${n} REAL, ${n}Max REAL`).join(', ')}, detail BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS hours (t INTEGER PRIMARY KEY, detail BLOB NOT NULL);`);
    this.names = names;
    this.insert = this.db.prepare(`INSERT OR REPLACE INTO minutes (t, memTotal, ${names.map((n) => `${n}, ${n}Max`).join(', ')}, detail) VALUES (${Array(names.length * 2 + 3).fill('?').join(', ')})`);
    this.waiting = [];
    this.rollUp();
  }

  add(reading) {
    const minute = Math.floor(reading.t / MINUTE);
    if (this.waiting.length && Math.floor(this.waiting[0].t / MINUTE) !== minute) this.save();
    this.waiting.push(reading);
  }

  save() {
    if (!this.waiting.length) return;
    const t = Math.floor(this.waiting[0].t / MINUTE) * MINUTE;
    let record = combine(this.waiting);
    this.waiting = [];
    // Restarted within the same minute: add to what was already saved.
    const before = this.db.prepare('SELECT detail FROM minutes WHERE t = ?').get(t);
    if (before) record = combine([unpack(before.detail), record]);
    record.t = t;
    this.put(record);
    if (t % HOUR === 0) this.rollUp();
  }

  put(record) {
    const values = this.names.flatMap((n) => [METRICS[n](record) ?? null, METRICS[n](record.peak) ?? null]);
    this.insert.run(record.t, record.memTotal ?? null, ...values, pack(record));
  }

  // Summarise finished hours, and drop anything past the keeping time.
  rollUp() {
    const thisHour = Math.floor(Date.now() / HOUR) * HOUR;
    const todo = this.db.prepare('SELECT DISTINCT t / 3600000 AS h FROM minutes WHERE t < ? AND t / 3600000 * 3600000 NOT IN (SELECT t FROM hours)').all(thisHour);
    const save = this.db.prepare('INSERT OR REPLACE INTO hours (t, detail) VALUES (?, ?)');
    for (const { h } of todo) { const record = this.between(h * HOUR, (h + 1) * HOUR, 'minutes'); if (record) save.run(h * HOUR, pack(record)); }
    const oldest = Date.now() - KEEP_DAYS * 24 * HOUR;
    this.db.prepare('DELETE FROM minutes WHERE t < ?').run(oldest);
    this.db.prepare('DELETE FROM hours WHERE t < ?').run(oldest);
    this.db.exec('PRAGMA incremental_vacuum');
  }

  between(from, to, table) {
    const rows = this.db.prepare(`SELECT detail FROM ${table} WHERE t >= ? AND t < ? ORDER BY t`).all(from, to);
    return rows.length ? combine(rows.map((r) => unpack(r.detail))) : null;
  }

  // One record for a stretch of time. Long stretches use the hourly summaries.
  summary(from, to) {
    if (to - from <= 3 * HOUR) return this.between(from, to, 'minutes');
    const parts = this.db.prepare('SELECT detail FROM hours WHERE t >= ? AND t < ? ORDER BY t').all(Math.floor(from / HOUR) * HOUR, to).map((r) => unpack(r.detail));
    const recent = this.between(Math.max(from, Math.floor(Date.now() / HOUR) * HOUR), to, 'minutes');
    if (recent) parts.push(recent);
    return parts.length ? combine(parts) : null;
  }

  range(from, to) {
    const step = Math.max(1, Math.ceil((to - from) / 720 / MINUTE)) * MINUTE;
    const rows = this.db.prepare(`SELECT t / ${step} * ${step} AS b, max(memTotal) AS memTotal, ${this.names.map((n) => `avg(${n}) AS ${n}, max(${n}Max) AS ${n}Max`).join(', ')}
      FROM minutes WHERE t >= ? AND t < ? GROUP BY b ORDER BY b`).all(from, to);
    const points = rows.map((row) => ({
      t: row.b + step / 2, b: row.b, memTotal: row.memTotal, ...shape(row),
      peak: shape(Object.fromEntries(this.names.map((n) => [n, row[n + 'Max']]))),
    }));
    return { from, to, step, points, whole: this.summary(from, to), oldest: this.oldest() };
  }

  // Highs, lows, averages, totals and longest busy stretches since a moment.
  records(from) {
    const best = {}, name = (r, key) => { const a = r?.apps.toSorted((x, y) => (y[key] ?? 0) - (x[key] ?? 0))[0]; return a?.[key] > 0 ? { id: a.id, name: a.name } : null; };
    const detail = (t) => { const row = this.db.prepare('SELECT detail FROM minutes WHERE t = ?').get(t); return row ? unpack(row.detail) : null; };
    const APP = { cpu: 'cpu', cpuW: 'cpu', gpu: 'gpu', gpuW: 'gpu', gpuC: 'gpu', mem: 'mem', read: 'read', write: 'write' };
    for (const n of this.names) {
      const high = this.db.prepare(`SELECT t, ${n}Max AS v FROM minutes WHERE t >= ? AND ${n}Max IS NOT NULL ORDER BY ${n}Max DESC, t DESC LIMIT 1`).get(from);
      if (!high) continue;
      const low = this.db.prepare(`SELECT t, ${n} AS v FROM minutes WHERE t >= ? AND ${n} IS NOT NULL ORDER BY ${n}, t DESC LIMIT 1`).get(from);
      const { mean, sum } = this.db.prepare(`SELECT avg(${n}) AS mean, sum(${n}) AS sum FROM minutes WHERE t >= ?`).get(from);
      best[n] = { high: { ...high, app: APP[n] ? name(detail(high.t), APP[n]) : null }, low, mean, total: ['read', 'write', 'down', 'up'].includes(n) ? sum * 60 : undefined };
    }
    // Stretches: minutes in a row whose average stayed at or above the mark.
    const stretches = [];
    for (const [key, test, app] of [['cpu', 'cpu >= 80', 'cpu'], ['mem', 'mem >= 0.85 * memTotal', 'mem'], ['gpu', 'gpu >= 80', 'gpu'], ['gpuC', 'gpuC >= 80', 'gpu'], ['diskC', 'diskC >= 70', 'write']]) {
      const runs = this.db.prepare(`SELECT min(t) AS t, count(*) AS minutes FROM (SELECT t, t / 60000 - row_number() OVER (ORDER BY t) AS g FROM minutes WHERE t >= ? AND ${test}) GROUP BY g ORDER BY minutes DESC, t DESC`).all(from);
      const longest = runs[0];
      stretches.push({ key, minutes: runs.reduce((n, r) => n + r.minutes, 0), longest: longest ? { ...longest, app: name(this.summary(longest.t, longest.t + longest.minutes * MINUTE), app) } : null });
    }
    const whole = this.summary(Math.max(from, this.oldest() ?? from), Date.now());
    const { minutes, memTotal } = this.db.prepare('SELECT count(*) AS minutes, max(memTotal) AS memTotal FROM minutes WHERE t >= ?').get(from);
    return { from, oldest: this.oldest(), minutes, memTotal, best, stretches, apps: whole?.apps ?? [], cores: whole?.cores ?? [] };
  }

  // What was going on just before a crash, if it was being recorded.
  justBefore(t) {
    return this.db.prepare('SELECT t, cpuMax AS cpu, mem, memTotal, gpuC FROM minutes WHERE t <= ? AND t > ? ORDER BY t DESC LIMIT 1').get(t, t - 3 * MINUTE) ?? null;
  }

  oldest() { return this.db.prepare('SELECT min(t) AS t FROM minutes').get().t; }

  size() {
    return [this.file, this.file + '-wal'].reduce((n, f) => { try { return n + fs.statSync(f).size; } catch { return n; } }, 0);
  }

  forget() {
    this.waiting = [];
    this.db.exec('DELETE FROM minutes; DELETE FROM hours; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  close() { this.save(); this.db.close(); }
}
