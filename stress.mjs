// Loads the processor, memory or drive for the stress test. Started and stopped by
// server.mjs, which watches the temperatures. Prints one line of JSON a second.
//   node stress.mjs cpu <threads>
//   node stress.mjs mem <gigabytes>
//   node stress.mjs disk <gigabytes> <folder>
// It stops when its input closes, so it can never outlive the monitor.
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { randomFillSync } from 'node:crypto';
import { Worker, isMainThread, workerData } from 'node:worker_threads';

const [what, amount, folder] = isMainThread ? process.argv.slice(2) : [workerData.what];
const say = (o) => process.stdout.write(JSON.stringify(o) + '\n');

if (!isMainThread) {
  const { shared, gigabytes } = workerData;
  const done = new Float64Array(shared, 0, 1), errors = new Int32Array(shared, 8, 1);
  if (what === 'cpu') {
    // The same sums over and over. A healthy processor gets the same answer every time.
    const sums = () => { let a = 1.000001, b = 0, n = 0x9e3779b9; for (let i = 1; i < 4e6; i++) { a = a * 1.0000001 + 1e-9; b += Math.sqrt(a * i); n = Math.imul(n ^ (n >>> 15), 0x85ebca6b) + i | 0; } return b + n; };
    const right = sums();
    for (;;) { if (sums() !== right) Atomics.add(errors, 0, 1); done[0] += 1; }
  } else {
    // Fill memory with a pattern, read it all back, and change the pattern each time.
    const blocks = Array.from({ length: Math.max(1, Math.round(gigabytes * 8)) }, () => new Uint32Array(2 ** 25)); // 128 MB each
    for (let pass = 1; ; pass++) {
      const seed = Math.imul(pass, 0x9e3779b1);
      for (const b of blocks) { for (let i = 0; i < b.length; i++) b[i] = i ^ seed; done[0] += b.byteLength / 2 ** 30; }
      for (const b of blocks) { let wrong = 0; for (let i = 0; i < b.length; i++) if (b[i] !== ((i ^ seed) >>> 0)) wrong++; if (wrong) Atomics.add(errors, 0, wrong); done[0] += b.byteLength / 2 ** 30; }
    }
  }
}

// Below everything else, so the PC stays usable.
os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL);

let cleanUp = () => { };
const stop = () => { cleanUp(); process.exit(0); };
process.stdin.on('end', stop).on('error', stop).resume();
process.on('SIGTERM', stop);

if (what === 'cpu' || what === 'mem') {
  const count = what === 'cpu' ? Number(amount) : 4;
  const shares = Array.from({ length: count }, () => {
    const shared = new SharedArrayBuffer(16);
    new Worker(new URL(import.meta.url), { workerData: { what, shared, gigabytes: Number(amount) / 4 } }).on('error', (e) => { say({ problem: e.message }); stop(); });
    return shared;
  });
  let before = 0, at = performance.now();
  setInterval(() => {
    const total = shares.reduce((n, s) => n + new Float64Array(s, 0, 1)[0], 0), errors = shares.reduce((n, s) => n + new Int32Array(s, 8, 1)[0], 0), t = performance.now();
    say({ rate: (total - before) / ((t - at) / 1000), errors, total });
    before = total; at = t;
  }, 1000);
} else if (what === 'disk') {
  const BLOCK = 8 * 2 ** 20, blocks = Math.max(8, Math.round(Number(amount) * 2 ** 30 / BLOCK)), file = path.join(folder, 'stress-test.tmp');
  // Straight to the drive (0x02000000), so Windows' memory does not make it look faster than it is.
  const DIRECT = 0x02000000, open = (flags) => { try { return fs.openSync(file, flags | DIRECT); } catch { return fs.openSync(file, flags); } };
  let fd = null;
  cleanUp = () => { try { if (fd != null) fs.closeSync(fd); } catch { } fs.rmSync(file, { force: true }); };
  fs.rmSync(file, { force: true });
  const pattern = randomFillSync(Buffer.alloc(BLOCK)), got = Buffer.alloc(BLOCK);
  let moved = 0, errors = 0, last = performance.now(), phase = 'writing';
  const step = () => { const t = performance.now(); if (t - last < 1000) return null; say({ rate: moved / ((t - last) / 1000), errors, phase }); moved = 0; last = t; return new Promise((r) => setTimeout(r)); };
  try {
    fd = open(fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_TRUNC);
    // Written once only, because writing wears a drive out. After that it is only read.
    for (let i = 0; i < blocks; i++) { pattern.writeUInt32LE(i, 0); fs.writeSync(fd, pattern, 0, BLOCK, i * BLOCK); moved += BLOCK; await step(); }
    say({ wrote: blocks * BLOCK, rate: moved / Math.max(.001, (performance.now() - last) / 1000), errors, phase });
    phase = 'reading';
    for (;;) for (let i = 0; i < blocks; i++) {
      fs.readSync(fd, got, 0, BLOCK, i * BLOCK);
      pattern.writeUInt32LE(i, 0);
      if (!got.equals(pattern)) errors++;
      moved += BLOCK; await step();
    }
  } catch (e) { say({ problem: e.message }); stop(); }
}
