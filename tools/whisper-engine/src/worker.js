/* Listen mode speech recognition: Whisper (transformers.js + ONNX Runtime Web) in a worker.
   Runs on the GPU (WebGPU) when the browser offers it, otherwise on the CPU (WebAssembly).
   Models are downloaded once from huggingface.co (onnx-community) and kept in the browser's
   cache; the ONNX Runtime WebAssembly ships with the extension (vendor/ort-webgpu/).

   Messages in:  { id, cmd: 'load',       model, device? }
                 { id, cmd: 'transcribe', model, pcm (Float32Array, 16 kHz mono), language? }
                 { id, cmd: 'stored' } / { id, cmd: 'remove', model }
   Messages out: { id, ok, result } | { id, ok:false, error } | { id, progress:{loaded,total,file} } */
import { env, pipeline } from '@huggingface/transformers';

env.allowLocalModels = false;
env.useBrowserCache = true;
env.useWasmCache = false; // the cached-factory path imports a blob: URL, which extension CSP forbids
// Only the .wasm comes from a file; its JavaScript loader is already bundled into this worker.
env.backends.onnx.wasm.wasmPaths = { wasm: new URL('../vendor/ort-webgpu/ort-wasm-simd-threaded.asyncify.wasm', self.location.href).href };
env.backends.onnx.wasm.numThreads = 1; // offscreen pages are not cross-origin isolated

const CACHE_NAME = 'transformers-cache';

export const MODELS = {
  tiny: 'onnx-community/whisper-tiny',
  base: 'onnx-community/whisper-base',
  small: 'onnx-community/whisper-small'
};

let loaded = null; // { key, device, asr }
let loading = null;

async function hasWebGPU() {
  try {
    if (!self.navigator || !navigator.gpu) return false;
    return !!(await navigator.gpu.requestAdapter());
  } catch {
    return false;
  }
}

function dtypeFor(device) {
  // The encoder is sensitive to quantization; the decoder is not, and is where most of the time goes.
  return device === 'webgpu'
    ? { encoder_model: 'fp32', decoder_model_merged: 'q4' }
    : { encoder_model: 'q8', decoder_model_merged: 'q8' };
}

async function load(key, wantDevice, onProgress) {
  const repo = MODELS[key];
  if (!repo) throw new Error('Unknown speech model: ' + key);
  const device = wantDevice === 'wasm' || wantDevice === 'webgpu' ? wantDevice : (await hasWebGPU()) ? 'webgpu' : 'wasm';
  if (loaded && loaded.key === key && loaded.device === device) return loaded;
  if (loading && loading.key === key && loading.device === device) return loading.promise;
  const files = new Map();
  const promise = (async () => {
    if (loaded) { try { await loaded.asr.dispose(); } catch {} loaded = null; }
    const asr = await pipeline('automatic-speech-recognition', repo, {
      device,
      dtype: dtypeFor(device),
      progress_callback: (p) => {
        if (!onProgress || p.status !== 'progress' || !p.file) return;
        files.set(p.file, { loaded: p.loaded || 0, total: p.total || 0 });
        let l = 0, t = 0;
        for (const f of files.values()) { l += f.loaded; t += f.total; }
        onProgress({ loaded: l, total: t, file: p.file });
      }
    });
    loaded = { key, device, asr };
    return loaded;
  })();
  loading = { key, device, promise };
  try {
    return await promise;
  } finally {
    if (loading && loading.promise === promise) loading = null;
  }
}

async function transcribe({ model, pcm, language, device }) {
  const m = await load(model, device);
  const t0 = performance.now();
  const out = await m.asr(pcm, {
    language: language || null, // null = Whisper works out the language itself
    task: 'transcribe',
    return_timestamps: false,
    no_repeat_ngram_size: 4
  });
  return { text: String((out && out.text) || '').trim(), ms: Math.round(performance.now() - t0), device: m.device };
}

/** Which models are already downloaded (their files are in the browser cache). */
async function stored() {
  const out = [];
  try {
    const cache = await caches.open(CACHE_NAME);
    const urls = (await cache.keys()).map((r) => r.url);
    for (const [key, repo] of Object.entries(MODELS)) {
      if (urls.some((u) => u.includes('/' + repo + '/') && u.endsWith('.onnx'))) out.push(key);
    }
  } catch {}
  return out;
}

async function remove(key) {
  const repo = MODELS[key];
  if (loaded && loaded.key === key) { try { await loaded.asr.dispose(); } catch {} loaded = null; }
  const cache = await caches.open(CACHE_NAME);
  for (const req of await cache.keys()) {
    if (repo && req.url.includes('/' + repo + '/')) await cache.delete(req);
  }
  return { stored: await stored() };
}

self.onmessage = async ({ data }) => {
  const { id, cmd } = data;
  const progress = (p) => self.postMessage({ id, progress: p });
  try {
    let result;
    if (cmd === 'load') {
      const m = await load(data.model, data.device, progress);
      result = { device: m.device, stored: await stored() };
    } else if (cmd === 'transcribe') result = await transcribe(data);
    else if (cmd === 'stored') result = { stored: await stored(), webgpu: await hasWebGPU() };
    else if (cmd === 'remove') result = await remove(data.model);
    else throw new Error('Unknown command ' + cmd);
    self.postMessage({ id, ok: true, result });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
};
