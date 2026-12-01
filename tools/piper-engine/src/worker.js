/* Piper voice engine worker (bundled to offscreen/piper-worker.js).
   Downloads voices from Hugging Face into private storage (OPFS) and synthesizes speech. */
import * as ort from 'onnxruntime-web/wasm';
import createPhonemize from '@diffusionstudio/piper-wasm/build/piper_phonemize.js';
import { createPiper, encodeWav } from './piper-core.js';

const ROOT = new URL('../', self.location.href); // extension root
const HF_BASE = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';
const MAX_LOADED = 2;

ort.env.wasm.numThreads = 1;
ort.env.wasm.proxy = false;
ort.env.wasm.wasmPaths = { wasm: new URL('vendor/ort/ort-wasm-simd-threaded.wasm', ROOT).href };

async function fetchBuffer(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.arrayBuffer();
}

const piper = createPiper({
  ort,
  createPhonemize,
  loadAssets: async () => ({
    wasmBinary: await fetchBuffer(new URL('vendor/piper/piper_phonemize.wasm', ROOT)),
    data: await fetchBuffer(new URL('vendor/piper/piper_phonemize.data', ROOT))
  })
});

// ---- storage ---------------------------------------------------------------
async function voiceDir() {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle('piper-voices', { create: true });
}

async function readFile(name) {
  try {
    const handle = await (await voiceDir()).getFileHandle(name);
    return await (await handle.getFile()).arrayBuffer();
  } catch {
    return null;
  }
}

async function writeFile(name, buffer) {
  const handle = await (await voiceDir()).getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  await writable.write(buffer);
  await writable.close();
}

async function storedKeys() {
  const names = new Set();
  for await (const name of (await voiceDir()).keys()) names.add(name);
  return [...names].filter((n) => n.endsWith('.onnx') && names.has(n + '.json')).map((n) => n.slice(0, -5));
}

const hfUrl = (path) => HF_BASE + path.split('/').map(encodeURIComponent).join('/');

async function download(voice, report) {
  const config = await fetchBuffer(hfUrl(voice.config));
  // Check the (small) config before fetching the (large) model: some voices need a
  // pronunciation system this engine doesn't include.
  const type = JSON.parse(new TextDecoder().decode(config)).phoneme_type || 'espeak';
  if (type !== 'espeak') throw new Error('unsupported-phonemizer');
  const res = await fetch(hfUrl(voice.model));
  if (!res.ok || !res.body) throw new Error(`Download failed (HTTP ${res.status})`);
  const total = Number(res.headers.get('Content-Length')) || voice.size || 0;
  const reader = res.body.getReader();
  const chunks = [];
  let loaded = 0;
  let lastReport = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.length;
    if (loaded - lastReport > 512 * 1024) { lastReport = loaded; report({ loaded, total }); }
  }
  const model = new Uint8Array(loaded);
  let offset = 0;
  for (const c of chunks) { model.set(c, offset); offset += c.length; }
  // Model first, config last: a voice counts as downloaded once both exist.
  await writeFile(voice.key + '.onnx', model);
  await writeFile(voice.key + '.onnx.json', config);
  report({ loaded, total: loaded });
}

async function remove(key) {
  const dir = await voiceDir();
  for (const name of [key + '.onnx.json', key + '.onnx']) {
    try { await dir.removeEntry(name); } catch { /* already gone */ }
  }
  const loaded = voices.get(key);
  voices.delete(key);
  if (loaded) loaded.then((v) => v.session.release()).catch(() => {});
}

// ---- loaded voices (keep a couple in memory) -------------------------------
const voices = new Map(); // key -> Promise<voice>

function getVoice(key) {
  let p = voices.get(key);
  if (p) {
    voices.delete(key);
    voices.set(key, p);
    return p;
  }
  p = (async () => {
    const [model, configBuf] = await Promise.all([readFile(key + '.onnx'), readFile(key + '.onnx.json')]);
    if (!model || !configBuf) throw new Error('not-downloaded');
    return piper.loadVoice(model, JSON.parse(new TextDecoder().decode(configBuf)));
  })();
  p.catch(() => voices.delete(key));
  voices.set(key, p);
  while (voices.size > MAX_LOADED) {
    const [oldKey, old] = voices.entries().next().value;
    voices.delete(oldKey);
    old.then((v) => v.session.release()).catch(() => {});
  }
  return p;
}

// ---- messages ----------------------------------------------------------------
let chain = Promise.resolve(); // synthesis runs one job at a time

self.onmessage = ({ data }) => {
  const { id, cmd } = data;
  const reply = (msg, transfer) => self.postMessage({ id, ...msg }, transfer || []);
  const run = async () => {
    try {
      if (cmd === 'synth') {
        const voice = await getVoice(data.voice.key);
        const { pcm, sampleRate } = await piper.synthesize(voice, data.text, { speaker: data.speaker, speed: data.speed });
        const wav = encodeWav(pcm, sampleRate);
        reply({ ok: true, result: { wav, seconds: pcm.length / sampleRate } }, [wav]);
      } else if (cmd === 'download') {
        await download(data.voice, (progress) => reply({ progress }));
        reply({ ok: true, result: { stored: await storedKeys() } });
      } else if (cmd === 'stored') {
        reply({ ok: true, result: { stored: await storedKeys() } });
      } else if (cmd === 'remove') {
        await remove(data.key);
        reply({ ok: true, result: { stored: await storedKeys() } });
      } else {
        reply({ ok: false, error: `Unknown command ${cmd}` });
      }
    } catch (e) {
      reply({ ok: false, error: String((e && e.message) || e) });
    }
  };
  if (cmd === 'synth') chain = chain.then(run);
  else run(); // downloads and housekeeping don't wait for speech
};
