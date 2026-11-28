// AI separation worker: runs the UVR MDX-Net model with ONNX Runtime Web.
// WebGPU when the GPU allows it, multi-threaded WASM otherwise. The model is
// downloaded once from Hugging Face, checked against its SHA-256 and cached in
// Cache Storage, so later runs work offline.
import * as ort from 'onnxruntime-web/webgpu';
import { MDX_MODELS, mdxSeparate } from '../dsp/mdx.js';

// ORT's WebGPU/WASM binary and its JS glue are served locally from ort/.
ort.env.wasm.wasmPaths = new URL('ort/', self.location.href).href;
// Single-threaded: ORT's pthread pool doesn't start inside an extension's module worker.
// The heavy lifting happens on the GPU (WebGPU); WASM is the slow fallback.
ort.env.wasm.numThreads = 1;
ort.env.logLevel = 'error';

const CACHE = 'stemshift-models-v1';
const sessions = new Map(); // modelId -> { session, backend }
let gpuError = null;

const post = (msg, transfer) => self.postMessage(msg, transfer || []);

async function sha256Hex(buf) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', buf));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function loadModelBytes(cfg, id) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(cfg.url);
  if (hit) {
    post({ id, type: 'progress', stage: 'load', p: 1 });
    return hit.arrayBuffer();
  }
  const res = await fetch(cfg.url, { mode: 'cors', credentials: 'omit' });
  if (!res.ok) throw new Error(`Model download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('content-length')) || cfg.bytes;
  const reader = res.body.getReader();
  const buf = new Uint8Array(total);
  let got = 0;
  let extra = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (got + value.length <= buf.length) buf.set(value, got);
    else extra.push(value);
    got += value.length;
    post({ id, type: 'progress', stage: 'download', p: Math.min(1, got / total), bytes: got, total });
  }
  let bytes = buf.subarray(0, Math.min(got, buf.length));
  if (extra.length) {
    const all = new Uint8Array(got);
    all.set(bytes, 0);
    let o = bytes.length;
    for (const e of extra) { all.set(e, o); o += e.length; }
    bytes = all;
  }
  const ab = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
  const hash = await sha256Hex(ab);
  if (hash !== cfg.sha256) throw new Error('Downloaded model failed its integrity check. Try again.');
  await cache.put(cfg.url, new Response(ab, { headers: { 'content-type': 'application/octet-stream' } }));
  return ab;
}

async function getSession(modelId, id, prefer) {
  const key = `${modelId}|${prefer}`;
  if (sessions.has(key)) return sessions.get(key);
  const cfg = MDX_MODELS[modelId];
  const bytes = await loadModelBytes(cfg, id);
  post({ id, type: 'progress', stage: 'init', p: 0 });
  let session = null;
  let backend = 'wasm';
  if (prefer !== 'wasm' && 'gpu' in navigator) {
    try {
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (adapter) {
        session = await ort.InferenceSession.create(bytes, { executionProviders: ['webgpu'], graphOptimizationLevel: 'all' });
        backend = 'webgpu';
      }
    } catch (e) {
      console.warn('WebGPU session failed, falling back to WASM', e);
      gpuError = String(e?.message || e);
      session = null;
    }
  }
  if (!session) {
    session = await ort.InferenceSession.create(bytes, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    backend = ort.env.wasm.numThreads > 1 ? `wasm×${ort.env.wasm.numThreads}` : 'wasm';
  }
  const entry = { session, backend, cfg };
  sessions.set(key, entry);
  return entry;
}

self.onmessage = async (e) => {
  const { id, op, payload } = e.data;
  try {
    if (op === 'prepare') {
      const { backend } = await getSession(payload.model, id, payload.prefer);
      post({ id, result: { backend } });
      return;
    }
    if (op === 'separate') {
      const { left, right, model = 'inst-hq4', denoise = false, prefer = 'auto' } = payload;
      const { session, backend, cfg } = await getSession(model, id, prefer);
      post({ id, type: 'progress', stage: 'separate', p: 0, backend });
      const inName = session.inputNames[0];
      const outName = session.outputNames[0];
      const t0 = performance.now();
      const run = async (data, dims) => {
        const out = await session.run({ [inName]: new ort.Tensor('float32', data, dims) });
        const t = out[outName];
        const d = t.data;
        t.dispose?.();
        return d;
      };
      const res = await mdxSeparate(left, right, cfg, run, {
        denoise,
        onProgress: (p) => post({ id, type: 'progress', stage: 'separate', p, backend, elapsed: performance.now() - t0 }),
      });
      const [iL, iR] = res.instrumental;
      const [vL, vR] = res.vocals;
      post({ id, result: { instrumental: [iL, iR], vocals: [vL, vR], backend, seconds: (performance.now() - t0) / 1000 } }, [iL.buffer, iR.buffer, vL.buffer, vR.buffer]);
      return;
    }
    throw new Error(`Unknown op ${op}`);
  } catch (err) {
    post({ id, error: `${err?.message || err}${gpuError ? ` (WebGPU: ${gpuError})` : ''}` });
  }
};
