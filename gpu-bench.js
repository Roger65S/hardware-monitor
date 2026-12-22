// Scores the graphics card three ways, for the before and after comparison:
// a 3D scene, heavy calculations and its memory. Runs in its own thread.
//   in:  { canvas } to show the scene in (optional)
//   out: { rate, errors } now and then to say it is alive, then
//        { d3, calc, mem }: frames a second, trillion sums a second, GB a second
const W = 2560, H = 1440, BALLS = 420, ACROSS = 64, DOWN = 32;
const SCENE = `
struct U { view: mat4x4f, eye: vec4f, t: vec4f }
@group(0) @binding(0) var<uniform> u: U;
struct V { @builtin(position) at: vec4f, @location(0) p: vec3f, @location(1) n: vec3f, @location(2) @interpolate(flat) id: u32 }
fn rnd(i: f32) -> f32 { return fract(sin(i * 91.7 + 3.1) * 43758.5); }
@vertex fn ball(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32) -> V {
  var corner = array<vec2u, 6>(vec2u(0, 0), vec2u(0, 1), vec2u(1, 0), vec2u(1, 0), vec2u(0, 1), vec2u(1, 1));
  let q = v / 6u;
  let uv = vec2f(vec2u(q % ${ACROSS}u, q / ${ACROSS}u) + corner[v % 6u]) / vec2f(${ACROSS}, ${DOWN});
  let a = uv.x * 6.2831853; let b = uv.y * 3.1415927;
  let n = vec3f(sin(b) * cos(a), cos(b), sin(b) * sin(a));
  let k = f32(i); let turn = k * 2.399963; let r = 1.05 * sqrt(k + 0.5); let size = 0.22 + 0.42 * rnd(k);
  let middle = vec3f(cos(turn) * r, size + 0.35 * (0.5 + 0.5 * sin(u.t.x * 1.3 + k)), sin(turn) * r);
  var o: V; o.p = middle + n * size; o.n = n; o.id = i + 1u; o.at = u.view * vec4f(o.p, 1.0); return o;
}
@vertex fn floor_(@builtin(vertex_index) v: u32) -> V {
  var corner = array<vec2f, 6>(vec2f(-1, -1), vec2f(-1, 1), vec2f(1, -1), vec2f(1, -1), vec2f(-1, 1), vec2f(1, 1));
  var o: V; o.p = vec3f(corner[v].x * 60.0, 0.0, corner[v].y * 60.0); o.n = vec3f(0, 1, 0); o.id = 0u; o.at = u.view * vec4f(o.p, 1.0); return o;
}
fn noise(p: vec3f) -> f32 {
  let i = floor(p); let f = fract(p); let s = f * f * (3.0 - 2.0 * f); let n = i.x + i.y * 57.0 + i.z * 113.0;
  return mix(mix(mix(rnd(n), rnd(n + 1.0), s.x), mix(rnd(n + 57.0), rnd(n + 58.0), s.x), s.y), mix(mix(rnd(n + 113.0), rnd(n + 114.0), s.x), mix(rnd(n + 170.0), rnd(n + 171.0), s.x), s.y), s.z);
}
@fragment fn paint(v: V) -> @location(0) vec4f {
  let k = f32(v.id);
  var grain = 0.0; var size = 0.5; var q = v.p * 5.0;
  for (var i = 0; i < 6; i++) { grain += size * noise(q); q *= 2.03; size *= 0.5; }
  let n = normalize(v.n + (grain - 0.5) * 0.12);
  let eye = normalize(u.eye.xyz - v.p);
  let teal = mix(vec3f(0.02, 0.42, 0.36), vec3f(0.75, 0.95, 0.9), step(0.72, rnd(k + 9.0)));
  let base = select(mix(teal, vec3f(0.03, 0.05, 0.07), step(0.5, rnd(k + 4.0))), vec3f(0.02, 0.035, 0.04), v.id == 0u);
  let rough = select(0.12 + 0.4 * rnd(k + 2.0), 0.18 + 0.25 * grain, v.id == 0u);
  var light = base * 0.05;
  for (var i = 0; i < 40; i++) {
    let j = f32(i); let a = j * 2.4 + u.t.x * (0.25 + 0.3 * rnd(j));
    let lamp = vec3f(cos(a) * (3.0 + j * 0.42), 1.6 + 1.4 * sin(j + u.t.x), sin(a) * (3.0 + j * 0.42));
    let away = lamp - v.p; let far = dot(away, away); let l = away / sqrt(far); let h = normalize(l + eye);
    let nl = max(dot(n, l), 0.0); let nh = max(dot(n, h), 0.0); let nv = max(dot(n, eye), 0.02);
    let r2 = rough * rough * rough * rough; let d = nh * nh * (r2 - 1.0) + 1.0;
    let gloss = r2 / (3.14159 * d * d) / (4.0 * mix(nv, 1.0, rough) * mix(nl, 1.0, rough) + 0.001);
    let edge = 0.04 + 0.96 * pow(1.0 - max(dot(h, eye), 0.0), 5.0);
    let tint = mix(vec3f(0.25, 1.0, 0.8), vec3f(1.0, 0.72, 0.45), step(0.6, rnd(j + 1.0)));
    light += tint * nl * (base * 0.32 + gloss * edge) * 5.0 / (1.0 + far);
  }
  let fog = exp(-0.0011 * dot(u.eye.xyz - v.p, u.eye.xyz - v.p));
  let c = mix(vec3f(0.008, 0.03, 0.032), light, fog);
  return vec4f(pow(c / (c + 0.7), vec3f(0.4545)), 1.0);
}`;
const SHOW = `@group(0) @binding(0) var pic: texture_2d<f32>; @group(0) @binding(1) var s: sampler;
@vertex fn v(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(f32(i & 1u) * 4.0 - 1.0, f32(i >> 1u) * 4.0 - 1.0, 0.0, 1.0); }
@fragment fn f(@builtin(position) p: vec4f) -> @location(0) vec4f { return textureSampleLevel(pic, s, p.xy / SIZE, 0.0); }`;
const THREADS = 1 << 20;
const CALC = `@group(0) @binding(0) var<storage, read_write> sum: array<atomic<u32>, 4>; @group(0) @binding(1) var<uniform> p: vec4u;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) {
  var a = vec4f(vec4u(id.x * 7u, id.x * 13u, id.x * 29u, id.x * 31u) & vec4u(0xffffu)) / 65536.0 * 0.8 + 0.1; var b = a.yzwx; var c = a.zwxy * 0.9; var d = a.wxyz * 0.8 + 0.05;
  for (var i = 0u; i < p.x; i++) { a = 3.97 * a * (1.0 - a); b = 3.95 * b * (1.0 - b); c = 3.93 * c * (1.0 - c); d = 3.91 * d * (1.0 - d); }
  atomicAdd(&sum[0], bitcast<u32>(a.x + b.y + c.z + d.w));
}`;
const FILL = `@group(0) @binding(0) var<storage, read_write> big: array<vec4u>; @group(0) @binding(1) var<uniform> p: vec4u;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) { let i = id.x + id.y * 262144u; if (i < arrayLength(&big)) { big[i] = vec4u(i ^ p.y); } }`;
const READ = `@group(0) @binding(0) var<storage, read_write> big: array<vec4u>; @group(0) @binding(1) var<uniform> p: vec4u; @group(0) @binding(2) var<storage, read_write> sum: array<atomic<u32>, 4>;
@compute @workgroup_size(256) fn main(@builtin(global_invocation_id) id: vec3u) { let i = id.x + id.y * 262144u; if (i < arrayLength(&big) && any(big[i] != vec4u(i ^ p.y))) { atomicAdd(&sum[1], 1u); } }`;

// Where the camera is, as the 4 by 4 table of numbers a graphics card wants.
function view(t) {
  const a = t * .35, eye = [Math.cos(a) * 13, 4.6 + Math.sin(a * .7), Math.sin(a) * 13], to = [0, .7, 0];
  const sub = (x, y) => x.map((v, i) => v - y[i]), unit = (x) => { const l = Math.hypot(...x); return x.map((v) => v / l); };
  const cross = (x, y) => [x[1] * y[2] - x[2] * y[1], x[2] * y[0] - x[0] * y[2], x[0] * y[1] - x[1] * y[0]], dot = (x, y) => x[0] * y[0] + x[1] * y[1] + x[2] * y[2];
  const z = unit(sub(eye, to)), x = unit(cross([0, 1, 0], z)), y = cross(z, x), f = 1 / Math.tan(.42), near = .1, far = 120;
  const fx = f * H / W, zz = far / (near - far), zw = near * far / (near - far);
  return new Float32Array([
    x[0] * fx, y[0] * f, z[0] * zz, -z[0], x[1] * fx, y[1] * f, z[1] * zz, -z[1], x[2] * fx, y[2] * f, z[2] * zz, -z[2],
    -dot(x, eye) * fx, -dot(y, eye) * f, -dot(z, eye) * zz + zw, dot(z, eye), ...eye, 1, t, 0, 0, 0]);
}

onmessage = async ({ data }) => {
  try {
    const adapter = await navigator.gpu?.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('This window can’t reach the graphics card.');
    const bytes = Math.min(adapter.limits.maxStorageBufferBindingSize, adapter.limits.maxBufferSize, 2 ** 29);
    const device = await adapter.requestDevice({ requiredLimits: { maxStorageBufferBindingSize: bytes, maxBufferSize: bytes } });
    device.lost.then(() => postMessage({ problem: 'The graphics driver stopped the test.' }));
    device.onuncapturederror = (e) => postMessage({ problem: e.error.message.slice(0, 160) });
    const queue = device.queue, code = (c) => device.createShaderModule({ code: c });
    const bind = (pipeline, ...parts) => device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries: parts.map((resource, binding) => ({ binding, resource })) });

    // Keeps three pieces of work in hand and counts what gets done. The first second doesn't count.
    async function rate(seconds, submit) {
      const began = performance.now(), end = began + (seconds + 1) * 1000; let done = 0, from = 0, last = 0, told = began;
      await Promise.all([0, 1, 2].map(async () => {
        while (performance.now() < end) {
          submit((performance.now() - began) / 1000);
          await queue.onSubmittedWorkDone();
          const t = performance.now();
          if (!from) { if (t - began >= 1000) from = t; } else { done++; last = t; }
          if (t - told > 1000) { told = t; postMessage({ rate: 0, errors: 0 }); }
        }
      }));
      return done / ((last - from) / 1000);
    }

    // ---- 3D scene, drawn at 2560 by 1440
    const scene = code(SCENE), format = 'rgba8unorm', depth = { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' };
    const layout = device.createBindGroupLayout({ entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: {} }] });
    const draw = (entryPoint) => device.createRenderPipeline({ layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }), vertex: { module: scene, entryPoint }, fragment: { module: scene, entryPoint: 'paint', targets: [{ format }] }, primitive: { cullMode: 'none' }, depthStencil: depth });
    const balls = draw('ball'), ground = draw('floor_');
    const numbers = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), camera = device.createBindGroup({ layout, entries: [{ binding: 0, resource: { buffer: numbers } }] });
    const picture = device.createTexture({ size: [W, H], format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING }).createView();
    const deep = device.createTexture({ size: [W, H], format: depth.format, usage: GPUTextureUsage.RENDER_ATTACHMENT }).createView();
    let screen = null, show, shown, painted = -1;
    if (data.canvas) {
      const look = navigator.gpu.getPreferredCanvasFormat(), module = code(SHOW.replace('SIZE', `vec2f(${data.canvas.width}, ${data.canvas.height})`));
      screen = data.canvas.getContext('webgpu'); screen.configure({ device, format: look });
      show = device.createRenderPipeline({ layout: 'auto', vertex: { module }, fragment: { module, targets: [{ format: look }] } });
      shown = bind(show, picture, device.createSampler({ minFilter: 'linear', magFilter: 'linear' }));
    }
    const d3 = await rate(3.5, (t) => {
      queue.writeBuffer(numbers, 0, view(t));
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginRenderPass({ colorAttachments: [{ view: picture, loadOp: 'clear', storeOp: 'store', clearValue: [.09, .2, .21, 1] }], depthStencilAttachment: { view: deep, depthLoadOp: 'clear', depthStoreOp: 'discard', depthClearValue: 1 } });
      pass.setBindGroup(0, camera); pass.setPipeline(balls); pass.draw(ACROSS * DOWN * 6, BALLS); pass.setPipeline(ground); pass.draw(6); pass.end();
      if (screen && t - painted > .03) { // a small copy to watch, the same number of times at any speed
        painted = t;
        const copy = encoder.beginRenderPass({ colorAttachments: [{ view: screen.getCurrentTexture().createView(), loadOp: 'clear', storeOp: 'store' }] });
        copy.setPipeline(show); copy.setBindGroup(0, shown); copy.draw(3); copy.end();
      }
      queue.submit([encoder.finish()]);
    });

    // ---- Calculations and memory
    const make = (c) => device.createComputePipeline({ layout: 'auto', compute: { module: code(c), entryPoint: 'main' } });
    const calc_ = make(CALC), fill = make(FILL), read = make(READ), rows = Math.ceil(bytes / 16 / 262144);
    const sum = device.createBuffer({ size: 16, usage: GPUBufferUsage.STORAGE }), p = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }), big = device.createBuffer({ size: bytes, usage: GPUBufferUsage.STORAGE });
    const compute = (steps) => { const encoder = device.createCommandEncoder(), pass = encoder.beginComputePass(); for (const [pipeline, group, x, y = 1] of steps) { pass.setPipeline(pipeline); pass.setBindGroup(0, group); pass.dispatchWorkgroups(x, y); } pass.end(); queue.submit([encoder.finish()]); };
    const calcGroup = bind(calc_, { buffer: sum }, { buffer: p }), fillGroup = bind(fill, { buffer: big }, { buffer: p }), readGroup = bind(read, { buffer: big }, { buffer: p }, { buffer: sum });
    const ROUNDS = 12_000;
    queue.writeBuffer(p, 0, new Uint32Array([ROUNDS, 12345, 0, 0]));
    const calc = (await rate(3.5, () => compute([[calc_, calcGroup, THREADS / 256]]))) * THREADS * ROUNDS * 48 / 1e12;
    const pair = [[fill, fillGroup, 1024, rows], [read, readGroup, 1024, rows]];
    const mem = (await rate(3.5, () => compute([...pair, ...pair, ...pair, ...pair]))) * bytes * 8 / 1e9;
    postMessage({ d3, calc, mem });
  } catch (e) { postMessage({ problem: e.message }); }
};
