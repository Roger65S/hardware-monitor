// What is free on this PC, in a form other programs can plan with (see mcp.mjs).
// Reservations are notes between AI apps. They don't limit or stop anything.
const GB = 2 ** 30;
const mean = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const round = (n, digits = 0) => (n == null ? null : Number(n.toFixed(digits)));

export class Budget {
  #planned = new Map(); #next = 1;
  #base = { cpu: 0, mem: 0 }; // use before the reserved work started

  #current() { const now = Date.now(); for (const [id, p] of this.#planned) if (p.until <= now) this.#planned.delete(id); return [...this.#planned]; }
  #sum(key) { return this.#current().reduce((n, [, p]) => n + p[key], 0); }
  #used(history) {
    // Averaged, so one busy second doesn't decide it.
    const recent = history.slice(-15);
    return { cpu: mean(recent.map((r) => r.cpu).filter((v) => v != null)) ?? 0, mem: mean(recent.map((r) => r.mem)) / GB };
  }
  // Reserved work counts in full until it shows up in the readings, and is never counted twice.
  #expected(used, key) {
    const planned = this.#sum(key);
    this.#base[key] = planned ? Math.min(this.#base[key], used[key]) : used[key];
    return Math.max(used[key], this.#base[key] + planned);
  }

  reserve({ name, cpu, mem, minutes }, history) {
    if (!name || name.length > 80) return { error: 'Give a name of up to 80 characters.' };
    if (!(cpu >= 0 && cpu <= 100) || !(mem >= 0 && mem <= 1024) || !(minutes > 0 && minutes <= 240)) return { error: 'Give processor_percent from 0 to 100, memory_gb, and minutes up to 240.' };
    if (this.#current().length >= 20) return { error: 'Too much is reserved already. Release something first.' };
    const used = this.#used(history);
    for (const key of ['cpu', 'mem']) { const planned = this.#sum(key); this.#base[key] = Math.max(planned ? this.#base[key] : 0, used[key] - planned); }
    const id = 'r' + this.#next++;
    this.#planned.set(id, { name, cpu, mem, until: Date.now() + minutes * 60_000 });
    return { id };
  }
  release(id) { return this.#planned.delete(id) ? { released: id } : { error: 'Nothing is reserved under that id. It may have run out.' }; }

  look(history, info, testing) {
    const r = history.at(-1), used = this.#used(history), threads = info?.coreType?.length ?? 1, total = r.memTotal / GB;
    const cpuFree = Math.max(0, 100 - this.#expected(used, 'cpu')), memFree = Math.max(0, total - this.#expected(used, 'mem'));
    const gpuLoad = mean(history.slice(-15).map((x) => x.gpu?.load).filter((v) => v != null));
    const wait = [
      testing && 'A stress test is running.',
      cpuFree < 15 && 'The processor is nearly full.',
      memFree < Math.max(2, total * .08) && 'Memory is nearly full.',
      r.gpu?.c >= 84 && 'The graphics card is running hot.',
      r.diskC != null && r.diskC >= (r.diskWarnC ?? 75) - 3 && 'The drive is running hot.',
    ].filter(Boolean);
    const light = [cpuFree < 40 && 'The processor is fairly busy.', memFree < total * .22 && 'Memory is fairly full.', r.diskBusy > 80 && 'The drive is busy.'].filter(Boolean);
    const advice = wait.length ? 'wait' : light.length ? 'light' : 'go';
    // One worker per free thread, and about 1.5 GB each, with some left for the person.
    const workers = advice === 'wait' ? 0 : Math.max(1, Math.min(Math.floor((cpuFree / 100) * threads * .8), Math.floor((memFree - 2) / 1.5)));
    return {
      advice, why: (wait.length ? wait : light.length ? light : ['There is room for heavy work.']).join(' '), suggested_workers: workers,
      free: { processor_percent: round(cpuFree), memory_gb: round(memFree, 1), graphics_percent: gpuLoad == null ? null : round(100 - gpuLoad), graphics_memory_gb: r.gpu ? round((r.gpu.memTotal - r.gpu.mem) / 1024, 1) : null, drive_percent: r.diskBusy == null ? null : round(Math.max(0, 100 - r.diskBusy)) },
      in_use: { processor_percent: round(used.cpu), memory_gb: round(used.mem, 1), graphics_percent: round(gpuLoad), graphics_memory_gb: r.gpu ? round(r.gpu.mem / 1024, 1) : null },
      this_pc: { processor_threads: threads, memory_gb: round(total, 1), graphics_memory_gb: r.gpu ? round(r.gpu.memTotal / 1024, 1) : null },
      temperatures_c: { graphics_card: r.gpu?.c ?? null, drive: r.diskC ?? null, processor: null },
      busiest_apps: [...r.apps].sort((a, b) => b.cpu / 100 + b.mem / r.memTotal - a.cpu / 100 - a.mem / r.memTotal).slice(0, 8).map((a) => ({ name: a.name, processor_percent: round(a.cpu, 1), memory_gb: round(a.mem / GB, 1), graphics_percent: round(a.gpu, 1) })),
      reserved: this.#current().map(([id, p]) => ({ id, name: p.name, processor_percent: p.cpu, memory_gb: p.mem, minutes_left: Math.ceil((p.until - Date.now()) / 60_000) })),
      read_at: new Date(r.t).toISOString(),
    };
  }
}
