/* Listen mode speech recognition: Whisper (transformers.js + ONNX Runtime Web) in a worker.
   Runs on the GPU (WebGPU) when the browser offers it, otherwise on the CPU (WebAssembly).
   Models are downloaded once from huggingface.co (onnx-community) and kept in the browser's
   cache; the ONNX Runtime WebAssembly ships with the extension (vendor/ort-webgpu/).

   Messages in:  { id, cmd: 'load',       model, device? }
                 { id, cmd: 'transcribe', model, pcm (Float32Array, 16 kHz mono), language? }
                 { id, cmd: 'stored' } / { id, cmd: 'remove', model }
   Messages out: { id, ok, result } | { id, ok:false, error } | { id, progress:{loaded,total,file} } */
import { env, pipeline } from '@huggingface/transformers';
import * as ort from 'onnxruntime-web/webgpu'; // the same runtime transformers.js uses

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

// ---------------------------------------------------------------------------
// Voice activity detection (Silero VAD, MIT, ~2 MB): Whisper turns music and noise into
// made-up words, so each piece is checked for human speech first and trimmed to it.
// ---------------------------------------------------------------------------
const VAD_URL = 'https://huggingface.co/onnx-community/silero-vad/resolve/main/onnx/model.onnx';
const VAD_FRAME = 512; // 32 ms at 16 kHz
const VAD_CONTEXT = 64;
let vadSession = null;

async function vadModel() {
  if (!vadSession) {
    vadSession = (async () => {
      const cache = await caches.open(CACHE_NAME);
      let res = await cache.match(VAD_URL);
      if (!res) {
        res = await fetch(VAD_URL);
        if (!res.ok) throw new Error('voice detector download failed: HTTP ' + res.status);
        await cache.put(VAD_URL, res.clone());
      }
      return ort.InferenceSession.create(new Uint8Array(await res.arrayBuffer()), { executionProviders: ['wasm'] });
    })();
    vadSession.catch(() => { vadSession = null; });
  }
  return vadSession;
}

/** Speech probability (0..1) for each 32 ms frame. */
async function speechFrames(pcm) {
  const session = await vadModel();
  let state = new ort.Tensor('float32', new Float32Array(2 * 128), [2, 1, 128]);
  const sr = new ort.Tensor('int64', BigInt64Array.from([16000n]), []);
  let context = new Float32Array(VAD_CONTEXT);
  const probs = [];
  for (let i = 0; i + VAD_FRAME <= pcm.length; i += VAD_FRAME) {
    const x = new Float32Array(VAD_CONTEXT + VAD_FRAME);
    x.set(context);
    x.set(pcm.subarray(i, i + VAD_FRAME), VAD_CONTEXT);
    const out = await session.run({ input: new ort.Tensor('float32', x, [1, x.length]), state, sr });
    probs.push(out.output.data[0]);
    state = out.stateN;
    context = x.slice(VAD_FRAME);
  }
  return probs;
}

/** The part of `pcm` with speech in it (plus a little margin), or null if there is hardly any. */
async function speechPart(pcm) {
  const probs = await speechFrames(pcm);
  const speech = probs.map((p) => p > 0.5);
  const count = speech.filter(Boolean).length;
  const seconds = (count * VAD_FRAME) / 16000;
  if (seconds < 0.35 || count / Math.max(1, probs.length) < 0.12) return { pcm: null, ratio: count / Math.max(1, probs.length) };
  const first = speech.indexOf(true);
  const last = speech.lastIndexOf(true);
  const pad = 8; // frames (~0.25 s)
  const from = Math.max(0, (first - pad) * VAD_FRAME);
  const to = Math.min(pcm.length, (last + 1 + pad) * VAD_FRAME);
  return { pcm: pcm.subarray(from, to), ratio: count / probs.length };
}

let loaded = null; // { key, device, asr }
let loading = null;

let gpuWhy = '';
let gpuName = '';
async function hasWebGPU() {
  try {
    if (!self.navigator || !navigator.gpu) { gpuWhy = 'WebGPU is not available to extensions in this browser'; return false; }
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    gpuWhy = adapter ? '' : 'the browser offered no graphics adapter (check chrome://gpu)';
    const info = adapter && (adapter.info || (adapter.requestAdapterInfo && await adapter.requestAdapterInfo()));
    gpuName = info ? [info.vendor, info.description || info.architecture || info.device].filter(Boolean).join(' ') : '';
    return !!adapter;
  } catch (e) {
    gpuWhy = String((e && e.message) || e);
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
    await vadModel();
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

async function transcribe({ model, pcm, language, device }) { // eslint-disable-line no-param-reassign
  const m = await load(model, device);
  const t0 = performance.now();
  const voice = await speechPart(pcm);
  if (!voice.pcm) return { text: '', ms: Math.round(performance.now() - t0), device: m.device, speech: voice.ratio };
  pcm = voice.pcm;
  const out = await m.asr(pcm, {
    language: language || null, // null = Whisper works out the language itself
    task: 'transcribe',
    return_timestamps: false,
    no_repeat_ngram_size: 4
  });
  return { text: String((out && out.text) || '').trim(), ms: Math.round(performance.now() - t0), device: m.device, speech: voice.ratio,
    threads: env.backends.onnx.wasm.numThreads };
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
    else if (cmd === 'stored') result = { stored: await stored(), webgpu: await hasWebGPU(), gpuWhy, gpuName };
    else if (cmd === 'remove') result = await remove(data.model);
    else throw new Error('Unknown command ' + cmd);
    self.postMessage({ id, ok: true, result });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String((e && e.message) || e) });
  }
};
