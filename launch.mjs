// Opens Hardware Monitor in its own window, starting it first if needed.
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { monitorWindow } from './build.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const folder = path.join(os.homedir(), '.hardware-monitor');
const URL_ = 'http://127.0.0.1:5220/';

const running = async () => {
  try { return (await (await fetch(URL_ + 'hello', { signal: AbortSignal.timeout(800) })).text()) === 'hardware-monitor'; }
  catch { return false; }
};
const start = (command, args, windowsHide = true) => { const child = spawn(command, args, { detached: true, windowsHide, stdio: 'ignore' }); child.unref(); return child; };

fs.mkdirSync(folder, { recursive: true });
// So the window can start the readings again if they ever stop.
fs.writeFileSync(path.join(folder, 'server.txt'), process.execPath + '\n' + path.join(here, 'server.mjs') + '\n');
if (!(await running())) {
  start(process.execPath, [path.join(here, 'server.mjs')]);
  for (let i = 0; i < 40 && !(await running()); i++) await new Promise((r) => setTimeout(r, 150));
}

// Our own window. If this PC can't show it, an Edge window with its usual title bar.
let opened = false;
try {
  const child = start(await monitorWindow(folder), [], false); // hidden would hide the window itself
  opened = await new Promise((done) => {
    child.on('error', () => done(false));
    child.on('exit', (code) => done(code === 0)); // 0: it was already open and came forward
    setTimeout(() => done(true), 6000).unref();
    child.ref();
  });
  child.unref();
} catch (e) { fs.writeFileSync(path.join(folder, 'window-error.log'), String(e.message)); }
if (!opened) {
  const edge = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles]
    .map((p) => path.join(p ?? '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'))
    .find((p) => fs.existsSync(p));
  if (edge) start(edge, [`--app=${URL_}`, '--window-size=1760,1200']);
  else start('explorer.exe', [URL_]);
}
