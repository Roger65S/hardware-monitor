// Lets Claude and other AI apps on this PC see what is free before they start
// something heavy. An MCP server over stdin/stdout, so any app that supports
// MCP can use it: command "node", argument this file's full path.
// It only reads the monitor and keeps a list of planned work. It can't stop,
// slow down or change any app.
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const BASE = process.env.HARDWARE_MONITOR || 'http://127.0.0.1:5220';

async function call(url, method = 'GET') {
  const go = () => fetch(BASE + url, { method, headers: { Origin: BASE }, signal: AbortSignal.timeout(5000) });
  let res;
  const ready = async () => { const r = await go(); if (r.status !== 503) res = r; };
  try { await ready(); } catch {
    // Not running: start it in the background, then wait for its first readings.
    if (process.env.HARDWARE_MONITOR) throw new Error('Hardware Monitor is not running.');
    spawn(process.execPath, [path.join(here, 'server.mjs')], { detached: true, windowsHide: true, stdio: 'ignore' }).unref();
  }
  for (let i = 0; i < 40 && !res; i++) { await new Promise((r) => setTimeout(r, 500)); try { await ready(); } catch { } }
  if (!res) throw new Error('Hardware Monitor did not start.');
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Hardware Monitor answered ${res.status}.`);
  return body;
}

const number = (description, extra = {}) => ({ type: 'number', minimum: 0, description, ...extra });
const TOOLS = {
  get_resources: {
    description: 'See how busy this PC is right now and what is free: processor, memory, graphics card, drive, temperatures, the apps using the most, work other AI apps have reserved, and advice (go, light or wait) with how many workers to use. Call this before starting anything heavy such as test suites, builds, video renders, browsers in bulk or several agents at once, and size the work to fit.',
    inputSchema: { type: 'object', properties: {} },
    run: () => call('/budget'),
  },
  wait_for_room: {
    description: 'Wait until this PC has the room you need, then return its state. Use it instead of starting heavy work when get_resources says wait. Returns ready: false if there is still no room when the time is up.',
    inputSchema: { type: 'object', properties: { processor_percent: number('Processor share needed, 0 to 100', { maximum: 100 }), memory_gb: number('Memory needed, in GB'), graphics_memory_gb: number('Graphics memory needed, in GB'), max_wait_seconds: number('Longest wait, up to 300. Default 60.', { maximum: 300 }) } },
    run: async (a) => {
      const end = Date.now() + Math.min(300, a.max_wait_seconds ?? 60) * 1000;
      for (;;) {
        const now = await call('/budget');
        const ready = now.advice !== 'wait' && now.free.processor_percent >= (a.processor_percent ?? 0) && now.free.memory_gb >= (a.memory_gb ?? 0) && (now.free.graphics_memory_gb ?? 0) >= (a.graphics_memory_gb ?? 0);
        if (ready || Date.now() >= end) return { ready, ...now };
        await new Promise((r) => setTimeout(r, 3000));
      }
    },
  },
  reserve: {
    description: 'Say you are about to start heavy work, so other AI apps on this PC leave room for it. It is a note to others and does not limit anything. Release it when the work ends.',
    inputSchema: { type: 'object', required: ['name', 'processor_percent', 'memory_gb'], properties: { name: { type: 'string', maxLength: 80, description: 'What is starting, for example "website test suite"' }, processor_percent: number('Processor share expected, 0 to 100', { maximum: 100 }), memory_gb: number('Memory expected, in GB'), minutes: number('How long it should take, up to 240. Default 15.', { maximum: 240 }) } },
    run: (a) => call('/reserve?' + new URLSearchParams({ name: a.name, cpu: a.processor_percent, mem: a.memory_gb, minutes: a.minutes ?? 15 }), 'POST'),
  },
  release: {
    description: 'Say that work you reserved room for has finished.',
    inputSchema: { type: 'object', required: ['id'], properties: { id: { type: 'string', description: 'The id that reserve returned' } } },
    run: (a) => call('/release?' + new URLSearchParams({ id: a.id }), 'POST'),
  },
};

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
async function answer({ id, method, params }) {
  if (id === undefined) return; // a notice, nothing to answer
  if (method === 'initialize') {
    send({ id, result: { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'hardware-monitor', version: '1.0.0' },
      instructions: 'Shows what is free on this PC. Before heavy work, call get_resources and fit your own work to it: use the suggested number of workers, run fewer things at once, or wait_for_room. Reserve room for long jobs and release it afterwards. Budget only your own work. Ask the person before closing, slowing down or changing any other app.' } });
  } else if (method === 'ping') send({ id, result: {} });
  else if (method === 'tools/list') send({ id, result: { tools: Object.entries(TOOLS).map(([name, t]) => ({ name, description: t.description, inputSchema: t.inputSchema })) } });
  else if (method === 'tools/call') {
    const tool = Object.hasOwn(TOOLS, params?.name) ? TOOLS[params.name] : null;
    if (!tool) { send({ id, error: { code: -32602, message: 'There is no tool called ' + params?.name } }); return; }
    try { const result = await tool.run(params.arguments ?? {}); send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] } }); }
    catch (e) { send({ id, result: { isError: true, content: [{ type: 'text', text: e.message }] } }); }
  } else send({ id, error: { code: -32601, message: 'Not supported: ' + method } });
}
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  let message;
  try { message = JSON.parse(line); } catch { send({ id: null, error: { code: -32700, message: 'That was not JSON.' } }); return; }
  answer(message);
});
