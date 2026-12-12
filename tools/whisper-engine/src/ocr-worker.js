/* Subtitle reading (OCR) for videos with subtitles burned into the picture.
   PaddleOCR PP-OCRv5 models (Apache-2.0) from huggingface.co/PaddlePaddle, downloaded on request and
   kept in the browser cache; ONNX Runtime Web runs them on the GPU (WebGPU) when available.

   Messages in:  { id, cmd: 'load', script, device? } | { id, cmd: 'read', script, device?, image (data: URL) }
                 { id, cmd: 'stored' } | { id, cmd: 'remove', script }
   Messages out: { id, ok, result } | { id, ok:false, error } | { id, progress:{loaded,total} } */
import * as ort from 'onnxruntime-web/webgpu';
import { createOcr, parseDict } from './ocr-core.js';

ort.env.wasm.wasmPaths = { wasm: new URL('../vendor/ort-webgpu/ort-wasm-simd-threaded.asyncify.wasm', self.location.href).href };
ort.env.wasm.numThreads = 1;

const HF = 'https://huggingface.co/PaddlePaddle/';
const DET = 'PP-OCRv5_mobile_det_onnx';
export const SCRIPTS = {
  ch: 'PP-OCRv5_mobile_rec_onnx', // Chinese (simplified + traditional), English, Japanese
  latin: 'latin_PP-OCRv5_mobile_rec_onnx',
  korean: 'korean_PP-OCRv5_mobile_rec_onnx',
  cyrillic: 'cyrillic_PP-OCRv5_mobile_rec_onnx',
  arabic: 'arabic_PP-OCRv5_mobile_rec_onnx',
  th: 'th_PP-OCRv5_mobile_rec_onnx',
  el: 'el_PP-OCRv5_mobile_rec_onnx',
  devanagari: 'devanagari_PP-OCRv5_mobile_rec_onnx',
  ta: 'ta_PP-OCRv5_mobile_rec_onnx',
  te: 'te_PP-OCRv5_mobile_rec_onnx'
};
const CACHE = 'ytlt-ocr';
const url = (repo, file) => `${HF}${repo}/resolve/main/${file}`;

async function fetchCached(u, onBytes) {
  const cache = await caches.open(CACHE);
  let res = await cache.match(u);
  if (!res) {
    const net = await fetch(u);
    if (!net.ok) throw new Error(`download failed: HTTP ${net.status}`);
    const total = Number(net.headers.get('content-length')) || 0;
    const reader = net.body.getReader();
    const parts = [];
    let loaded = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      loaded += value.length;
      if (onBytes) onBytes(loaded, total);
    }
    res = new Response(new Blob(parts), { headers: { 'content-type': net.headers.get('content-type') || '' } });
    await cache.put(u, res.clone());
  }
  return res;
}

let gpuOk = null;
async function hasWebGPU() {
  if (gpuOk !== null) return gpuOk;
  try { gpuOk = !!(self.navigator && navigator.gpu && await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' })); } catch { gpuOk = false; }
  return gpuOk;
}

let engine = null; // { script, device, ocr }
let loading = null;

async function load(script, wantDevice, onProgress) {
  const repo = SCRIPTS[script];
  if (!repo) throw new Error('Unknown subtitle script: ' + script);
  const device = wantDevice === 'wasm' || wantDevice === 'webgpu' ? wantDevice : (await hasWebGPU()) ? 'webgpu' : 'wasm';
  if (engine && engine.script === script && engine.device === device) return engine;
  if (loading && loading.key === script + device) return loading.promise;
  const promise = (async () => {
    const files = [url(DET, 'inference.onnx'), url(repo, 'inference.onnx'), url(repo, 'inference.yml')];
    const sizes = new Map();
    const progress = (f) => (l, t) => {
      sizes.set(f, [l, t]);
      let L = 0, T = 0;
      for (const [a, b] of sizes.values()) { L += a; T += b; }
      if (onProgress) onProgress({ loaded: L, total: T });
    };
    const [detRes, recRes, ymlRes] = await Promise.all(files.map((f) => fetchCached(f, progress(f))));
    const opts = { executionProviders: device === 'webgpu' ? ['webgpu', 'wasm'] : ['wasm'] };
    const det = await ort.InferenceSession.create(new Uint8Array(await detRes.arrayBuffer()), opts);
    const rec = await ort.InferenceSession.create(new Uint8Array(await recRes.arrayBuffer()), opts);
    const dict = parseDict(await ymlRes.text());
    engine = { script, device, ocr: createOcr({ ort, det, rec, dict }) };
    return engine;
  })();
  loading = { key: script + device, promise };
  try { return await promise; } finally { if (loading && loading.promise === promise) loading = null; }
}

async function decode(dataUrl) {
  const bitmap = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  g.drawImage(bitmap, 0, 0);
  const { data } = g.getImageData(0, 0, bitmap.width, bitmap.height);
  bitmap.close();
  return { data, width: canvas.width, height: canvas.height };
}

async function stored() {
  const cache = await caches.open(CACHE);
  const urls = new Set((await cache.keys()).map((r) => r.url));
  const hasDet = urls.has(url(DET, 'inference.onnx'));
  return Object.keys(SCRIPTS).filter((s) => hasDet && urls.has(url(SCRIPTS[s], 'inference.onnx')) && urls.has(url(SCRIPTS[s], 'inference.yml')));
}

self.onmessage = async ({ data }) => {
  const { id, cmd } = data;
  try {
    let result;
    if (cmd === 'load') {
      const e = await load(data.script, data.device, (p) => self.postMessage({ id, progress: p }));
      result = { device: e.device, stored: await stored() };
    } else if (cmd === 'read') {
      const e = await load(data.script, data.device);
      const t0 = performance.now();
      const img = await decode(data.image);
      const lines = await e.ocr.read(img);
      result = { lines, width: img.width, height: img.height, ms: Math.round(performance.now() - t0), device: e.device };
    } else if (cmd === 'stored') {
      result = { stored: await stored(), webgpu: await hasWebGPU() };
    } else if (cmd === 'remove') {
      const cache = await caches.open(CACHE);
      for (const req of await cache.keys()) if (req.url.includes('/' + SCRIPTS[data.script] + '/')) await cache.delete(req);
      if (engine && engine.script === data.script) engine = null;
      result = { stored: await stored() };
    } else throw new Error('Unknown command ' + cmd);
    self.postMessage({ id, ok: true, result });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
};
