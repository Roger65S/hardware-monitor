// The overclocking rules, tried on a pretend graphics card. The real one is never touched.
import { mkdtempSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const { Tuning, AUTO } = await import('../tuning.mjs');
const wait = (ms) => new Promise((r) => setTimeout(r, ms)); let bad = 0, all = 0;
const check = (what, got, want) => { all++; const ok = JSON.stringify(got) === JSON.stringify(want); if (!ok) bad++; console.log((ok ? 'ok    ' : 'WRONG ') + what + (ok ? '' : `: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`)); };
const QUICK = { ...AUTO, seconds: .5, final: .8, decide: 2, rest: 10 };

// A pretend card: mistakes above some core speed, slower above some memory speed.
async function scene(name, { coreFails = 9999, memSlows = 9999, crashAt = null, silentAt = null, finalFails = null, decline = false, refuse = false, marker = null, hotAt = null, benchFails = null } = {}, go) {
  const dir = mkdtempSync(path.join(tmpdir(), `hardware-monitor-${name}-`));
  if (marker) writeFileSync(dir + '/tuning-step.json', JSON.stringify(marker));
  const card = { core: 0, mem: 0, power: 360 }, normal = { core: 0, mem: 0, power: 360 }, limits = { core: [-300, 500], mem: [-1000, 3000], power: [250, 400] };
  let kept = { ...card }, gone, held = 0; const tried = [], said = () => ({ now: { ...card }, normal, limits });
  const link = { open: true, say: () => { held++; }, end: () => { link.open = false; }, ask: async (line) => {
    const f = line.split(' ');
    if (f[0] === 'try') { if (refuse) return { error: 'No' }; Object.assign(card, { core: +f[1], mem: +f[2], power: +f[3] }); if (card.core || card.mem) tried.push(`${card.core}/${card.mem}`); }
    if (f[0] === 'keep') kept = { ...card }; if (f[0] === 'back') Object.assign(card, kept); if (f[0] === 'normal') { Object.assign(card, normal); kept = { ...card }; }
    return said();
  } };
  const states = [];
  const t = new Tuning({ folder: dir, exe: async () => '', auto: QUICK, read: async () => said(), connect: async (_, g) => { gone = g; if (decline) throw new Error('declined'); return link; }, tell: (s) => {
    states.push(s.mode);
    if (!s.job || s.job.seen) return; s.job.seen = true;
    const job = s.job.id, at = { ...card }, long = s.job.seconds === QUICK.final; let beats = 0;
    const beat = setInterval(() => {
      if (t.state.job?.id !== job) { clearInterval(beat); return; }
      if (silentAt != null && at.core >= silentAt) return;
      if (s.job.bench ? benchFails && at.core >= benchFails : crashAt != null && at.core >= crashAt) { t.beat(job, { problem: 'lost' }); return; }
      if (hotAt != null && at.core >= hotAt) t.watch({ gpu: { c: 90 } });
      if (s.job.bench) { t.watch({ gpu: { c: 60 + at.core / 30, w: 250 + at.core / 3 } }); if (++beats >= 6) { beats = 0; t.beat(job, { score: { d3: 200 * (1 + at.core / 3000), calc: 40, mem: 900 } }); return; } t.beat(job, { errors: 0, rate: 0 }); return; }
      t.beat(job, { errors: at.core >= coreFails || (long && finalFails && at.core >= finalFails) ? 2 : 0, rate: 100 * (.985 + Math.random() * .03) * (1 + at.core / 3000) * (1 + Math.min(at.mem, memSlows) / 20000 - Math.max(0, at.mem - memSlows) / 3000), rounds: 9, reference: 'x' });
    }, 60);
  } });
  await go(t, { card, tried, dir, link, states, lost: (x) => gone(x), held: () => held, kept: () => kept });
}
const settle = async (t, mode, ms = 20000) => { const end = Date.now() + ms; while (t.state.mode !== mode && Date.now() < end) await wait(20); await wait(30); };
const speeds = (c) => [c.core, c.mem, c.power];

await Promise.all([
  scene('hand', {}, async (t, c) => {
    check('hand: refuses past the limits', !!(await t.apply({ core: 900, mem: 0, power: 360 })), true); check('hand: refuses a half number', !!(await t.apply({ core: 1.5, mem: 0, power: 360 })), true);
    check('hand: nothing changed yet', speeds(c.card), [0, 0, 360]);
    await t.apply({ core: 60, mem: 400, power: 380 }); check('hand: on trial', [t.state.mode, ...speeds(c.card)], ['trial', 60, 400, 380]);
    check('hand: one thing at a time', !!(await t.apply({ core: 0, mem: 0, power: 360 })), true); check('hand: a freeze would be remembered', existsSync(c.dir + '/tuning-step.json'), true);
    await wait(3200); check('hand: keeps saying hold', c.held() >= 1, true);
    await t.keep(); check('hand: kept', [t.state.mode, ...speeds(c.kept())], ['idle', 60, 400, 380]); check('hand: the note is cleared', existsSync(c.dir + '/tuning-step.json'), false);
    await t.apply({ core: 90, mem: 0, power: 360 }); await t.back(); check('hand: go back returns to what was kept', speeds(c.card), [60, 400, 380]);
    await t.apply({ core: 90, mem: 0, power: 360 }); t.leave(); await wait(50); check('hand: closing the window goes back', speeds(c.card), [60, 400, 380]);
    await t.normal(); check('hand: back to normal', speeds(c.card), [0, 0, 360]);
  }),
  scene('time', {}, async (t, c) => { await t.apply({ core: 60, mem: 0, power: 360 }); await wait(19000); check('time: still on trial at 19 s', t.state.mode, 'trial'); await wait(1600); check('time: goes back by itself at 20 s', [t.state.mode, ...speeds(c.card)], ['idle', 0, 0, 360]); }),
  scene('no', { decline: true }, async (t, c) => { await t.apply({ core: 60, mem: 0, power: 360 }); check('no: saying No changes nothing', [t.state.mode, ...speeds(c.card), /permission/.test(t.state.note)], ['idle', 0, 0, 360, true]); }),
  scene('refuse', { refuse: true }, async (t) => { await t.apply({ core: 60, mem: 0, power: 360 }); check('refuse: says so', [t.state.mode, /refused/.test(t.state.note)], ['idle', true]); }),
  scene('good', {}, async (t, c) => { await t.startAuto(); await settle(t, 'trial'); check('auto: stops at its own ceiling', [t.state.found?.core, t.state.found?.mem], [210, 1200]); await t.keep(); check('auto: kept', speeds(c.card), [210, 1200, 360]); }),
  scene('core', { coreFails: 120 }, async (t, c) => { await t.startAuto(); await settle(t, 'trial'); check('auto: backs off from mistakes with room to spare', [t.state.found?.core, t.state.found?.mem], [60, 1200]); check('auto: never goes past the first mistake', Math.max(...c.tried.map((x) => +x.split('/')[0])), 120); await settle(t, 'idle', 4000); check('auto: no answer means it goes back', speeds(c.card), [0, 0, 360]); }),
  scene('mem', { memSlows: 700 }, async (t) => { await t.startAuto(); await settle(t, 'trial'); check('auto: backs off when memory gets slower', t.state.found?.mem < 800, true); await t.back(); }),
  scene('crash', { crashAt: 90 }, async (t) => { await t.startAuto(); await settle(t, 'trial'); check('auto: survives a driver stop', t.state.found?.core, 30); await t.back(); }),
  scene('hot', { hotAt: 90 }, async (t) => { await t.startAuto(); await settle(t, 'trial'); check('auto: backs off from heat', [t.state.found?.core, t.state.log.some((l) => /too hot/.test(l))], [30, true]); await t.back(); }),
  scene('final', { finalFails: 200 }, async (t) => { await t.startAuto(); await settle(t, 'trial'); check('auto: steps down when the long check fails', [t.state.found?.core, t.state.found?.mem], [180, 1000]); await t.back(); }),
  scene('weak', { coreFails: -1 }, async (t, c) => { await t.startAuto(); await wait(50); await settle(t, 'idle'); check('auto: a card with mistakes at normal speed is left alone', [c.tried.length, /best not/.test(t.state.note)], [0, true]); }),
  scene('stop', {}, async (t, c) => { await t.startAuto(); await wait(1500); await t.back(); await settle(t, 'idle', 3000); check('auto: Stop goes back', [t.state.mode, ...speeds(c.card)], ['idle', 0, 0, 360]); }),
  scene('leave', {}, async (t, c) => { await t.startAuto(); await wait(1500); t.leave(); await settle(t, 'idle', 3000); check('auto: closing the window goes back', [t.state.mode, ...speeds(c.card)], ['idle', 0, 0, 360]); }),
  scene('freeze', { marker: { core: 150, mem: 0, at: 1 } }, async (t, c) => { await t.startAuto(); await settle(t, 'trial'); check('auto: stays two steps below the last freeze', t.state.found?.core, 90); await t.back(); }),
  scene('compare', {}, async (t, c) => {
    check('compare: needs an overclock first', !!(await t.compare()), true);
    await t.apply({ core: 90, mem: 0, power: 360 }); await t.compare(); check('compare: starts from the trial', t.state.mode, 'compare'); await settle(t, 'trial'); const k = t.state.compare;
    check('compare: shows both speeds', [k.set.core, Math.round(k.normal.d3), Math.round(k.faster.d3), k.normal.c, k.faster.c, Math.round(k.faster.w - k.normal.w)], [90, 200, 206, 60, 63, 30]); check('compare: overclock is still on, and asks to keep', speeds(c.card), [90, 0, 360]);
    await t.keep(); await t.compare(); await wait(300); await t.back(); await settle(t, 'idle', 3000); check('compare: Stop returns to what was kept', speeds(c.card), [90, 0, 360]);
    await t.compare(); await settle(t, 'idle'); check('compare: stays overclocked when done', [...speeds(c.card), t.state.note], [90, 0, 360, '']);
  }),
  scene('compcrash', { benchFails: 60 }, async (t, c) => { await t.apply({ core: 90, mem: 0, power: 360 }); await t.keep(); await t.compare(); await settle(t, 'idle'); check('compare: a crash means normal speed', [...speeds(c.card), /back to normal/.test(t.state.note)], [0, 0, 360, true]); }),
  scene('autocomp', { benchFails: 200 }, async (t) => { await t.startAuto(); await settle(t, 'trial', 30000); check('auto: ends with a comparison, and steps down if that fails', [t.state.found?.core, t.state.compare?.set.core], [180, 180]); await t.back(); }),
  scene('lost', {}, async (t, c) => { await t.apply({ core: 60, mem: 0, power: 360 }); c.link.open = false; c.lost(null); await wait(30); check('lost: says it went back', [t.state.mode, /Went back/.test(t.state.note)], ['idle', true]); }),
  scene('silent', { silentAt: 60 }, async (t) => { await t.startAuto(); await settle(t, 'trial', 30000); check('auto: silence counts as trouble', [t.state.found?.core ?? 0, t.state.log.some((l) => /stopped responding/.test(l))], [0, true]); await t.back(); }),
]);
console.log(bad ? `${bad} of ${all} WRONG` : `all ${all} right`);
process.exit(bad ? 1 : 0);
