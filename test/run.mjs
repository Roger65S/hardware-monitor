// Runs the three sets of checks together.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const results = await Promise.all(['budget', 'stress', 'tuning'].map((name) => new Promise((done) => {
  let said = '';
  const child = spawn(process.execPath, [fileURLToPath(new URL(name + '.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'] });
  child.stdout.on('data', (d) => { said += d; });
  child.on('close', (code) => { console.log(name + '\n' + said); done(code === 0 && !said.includes('WRONG')); });
})));
process.exit(results.every(Boolean) ? 0 : 1);
