// Loads the graphics card for the stress test and for overclocking, through the
// browser's WebGPU, and checks its answers. Runs in its own thread so the graphs
// keep moving. Stopped by ending the thread.
//   in:  { rounds, reference } from an earlier run, to compare against, or {}.
//        { memory } is how many times to fill and check its memory each round.
//   out: { rate, errors, rounds, reference } once a second, or { problem }
const HASH = `fn hash(a: u32) -> u32 { var h = a * 0x9e3779b1u; h ^= h >> 15u; h *= 0x85ebca6bu; h ^= h >> 13u; return h; }`;
// Sums where the tiniest mistake grows, so a wrong answer can't hide.
const CORE = `${HASH}
@group(0) @binding(0) var<storage, read_write> sum: array<atomic<u32>, 4>;
@group(0) @binding(1) var<uniform> p: vec4u;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  var a = vec4f(vec4u(hash(id.x), hash(id.x + 7u), hash(id.x + 13u), hash(id.x + 29u)) >> vec4u(9u)) / 8388608.0 * 0.8 + 0.1;
  var b = a.yzwx; var c = a.zwxy * 0.9; var d = a.wxyz * 0.8 + 0.05;
  for (var i = 0u; i < p.x; i++) {
    a = 3.97 * a * (1.0 - a); b = 3.95 * b * (1.0 - b); c = 3.93 * c * (1.0 - c); d = 3.91 * d * (1.0 - d);
  }
  let r = bitcast<vec4u>(a) ^ (bitcast<vec4u>(b) * 3u) ^ (bitcast<vec4u>(c) * 5u) ^ (bitcast<vec4u>(d) * 7u);
  atomicAdd(&sum[0], hash(r.x ^ id.x)); atomicAdd(&sum[1], hash(r.y ^ r.z ^ r.w));
}`;
const FILL = `@group(0) @binding(0) var<storage, read_write> big: array<vec4u>;
@group(0) @binding(1) var<uniform> p: vec4u;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x + id.y * 262144u; if (i < arrayLength(&big)) { big[i] = vec4u(i, ~i, i * 3u, i * 5u) ^ vec4u(p.y); }
}`;
const READ = `@group(0) @binding(0) var<storage, read_write> big: array<vec4u>;
@group(0) @binding(1) var<uniform> p: vec4u;
@group(0) @binding(2) var<storage, read_write> sum: array<atomic<u32>, 4>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x + id.y * 262144u;
  if (i < arrayLength(&big) && any(big[i] != (vec4u(i, ~i, i * 3u, i * 5u) ^ vec4u(p.y)))) { atomicAdd(&sum[2], 1u); }
}`;
const THREADS = 1 << 20;

onmessage = async ({ data }) => {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('This window can’t reach the graphics card.');
    const bytes = Math.min(adapter.limits.maxStorageBufferBindingSize, adapter.limits.maxBufferSize, 2 ** 29);
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: bytes, maxBufferSize: bytes } });
    device.lost.then(() => postMessage({ problem: 'The graphics driver stopped the test.' }));
    device.onuncapturederror = (e) => postMessage({ problem: e.error.message.slice(0, 160) });
    const make = (code) => device.createComputePipeline({ layout: 'auto', compute: { entryPoint: 'main', module: device.createShaderModule({ code }) } });
    const core = make(CORE), fill = make(FILL), read = make(READ);
    const big = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE }), rows = Math.ceil(bytes / 16 / 262144);
    const bind = (pipeline, ...buffers) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: buffers.map((buffer, binding) => ({ binding, resource: { buffer } })) });
    // Two pieces of work in hand, so the card never waits for the processor.
    const slots = [0, 1].map(() => {
      const sum = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST });
      const p = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
      return { sum, p, out: device.createBuffer({ size: 16, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST }), core: bind(core, sum, p), fill: bind(fill, big, p), read: bind(read, big, p, sum) };
    });
    let turn = 0;
    const work = async (slot, rounds, memory) => {
      device.queue.writeBuffer(slot.sum, 0, new Uint32Array(4));
      device.queue.writeBuffer(slot.p, 0, new Uint32Array([rounds, Math.imul(++turn, 0x9e3779b1) >>> 0, 0, 0]));
      const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass();
      pass.setPipeline(core); pass.setBindGroup(0, slot.core); pass.dispatchWorkgroups(THREADS / 256);
      for (let i = 0; i < memory; i++) {
        pass.setPipeline(fill); pass.setBindGroup(0, slot.fill); pass.dispatchWorkgroups(1024, rows);
        pass.setPipeline(read); pass.setBindGroup(0, slot.read); pass.dispatchWorkgroups(1024, rows);
      }
      pass.end();
      encoder.copyBufferToBuffer(slot.sum, 0, slot.out, 0, 16);
      device.queue.submit([encoder.finish()]);
      await slot.out.mapAsync(GPUMapMode.READ);
      const [x, y, wrong] = new Uint32Array(slot.out.getMappedRange());
      slot.out.unmap();
      return { answer: x + ':' + y, wrong };
    };

    // How much work makes about 18 thousandths of a second. Short, so Windows never thinks the card has frozen.
    let { rounds, reference, memory = 3 } = data, errors = 0;
    if (!rounds) {
      rounds = 500;
      for (let i = 0; i < 12; i++) {
        const t = performance.now();
        await work(slots[0], rounds, 0);
        rounds = Math.max(200, Math.min(400_000, Math.round(rounds * Math.min(3, Math.max(.4, 18 / Math.max(1, performance.now() - t))))));
      }
    }
    if (!reference) {
      // The same sum three times. A healthy card always gives the same answer.
      const three = []; for (let i = 0; i < 3; i++) three.push((await work(slots[0], rounds, 0)).answer);
      reference = three[0] === three[1] ? three[0] : three[2];
      errors += three.filter((a) => a !== reference).length;
    }
    let done = 0, since = performance.now();
    await Promise.all(slots.map(async (slot) => {
      for (;;) {
        const { answer, wrong } = await work(slot, rounds, memory);
        if (answer !== reference) errors++;
        errors += wrong; done++;
        const t = performance.now();
        if (t - since >= 1000) { postMessage({ rate: done / ((t - since) / 1000), errors, rounds, reference }); done = 0; since = t; }
      }
    }));
  } catch (e) { postMessage({ problem: e.message }); }
};
