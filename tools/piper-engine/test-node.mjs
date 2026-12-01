// End-to-end check of the engine core in Node: downloads two small voices (cached in the
// OS temp folder), synthesizes speech, and writes WAV files there. Usage: npm test
import * as ort from 'onnxruntime-web/wasm';
import createPhonemize from '@diffusionstudio/piper-wasm/build/piper_phonemize.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPiper, encodeWav } from './src/piper-core.js';

const here = dirname(fileURLToPath(import.meta.url));
const cache = join(tmpdir(), 'ytlt-piper-test');
mkdirSync(cache, { recursive: true });
const HF = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/';

ort.env.wasm.numThreads = 1;
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
// Node's fetch can't read files, so hand ONNX Runtime its WASM directly.
ort.env.wasm.wasmBinary = buf(readFileSync(join(here, 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm')));
const piper = createPiper({
  ort,
  createPhonemize,
  loadAssets: async () => ({
    wasmBinary: buf(readFileSync(join(here, 'node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.wasm'))),
    data: buf(readFileSync(join(here, 'node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.data')))
  })
});

async function fetchCached(path) {
  const file = join(cache, path.split('/').pop());
  if (!existsSync(file)) {
    const res = await fetch(HF + path);
    assert.ok(res.ok, `download ${path}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return buf(readFileSync(file));
}

async function voice(dir, key) {
  const model = await fetchCached(`${dir}/${key}.onnx`);
  const config = JSON.parse(new TextDecoder().decode(await fetchCached(`${dir}/${key}.onnx.json`)));
  return piper.loadVoice(model, config);
}

const t0 = Date.now();
const ph = await piper.phonemize('Hello world.', 'en-us');
assert.ok(ph.phonemes.length > 5, 'phonemes');
console.log('phonemize ok:', ph.phonemes.join(''));

const en = await voice('en/en_GB/alan/low', 'en_GB-alan-low');
const text = 'If you look at the interactions of a human brain, intelligence is wonderfully interactive.';
let t = Date.now();
const a = await piper.synthesize(en, text);
const secs = a.pcm.length / a.sampleRate;
console.log(`en: ${secs.toFixed(2)}s of audio in ${Date.now() - t}ms`);
assert.ok(secs > 2 && secs < 15, 'plausible duration');
const peak = a.pcm.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
assert.ok(peak > 0.05, 'not silent');
const fast = await piper.synthesize(en, text, { speed: 1.5 });
const fastSecs = fast.pcm.length / fast.sampleRate;
console.log(`en at 1.5x: ${fastSecs.toFixed(2)}s`);
assert.ok(fastSecs < secs * 0.8, 'speed shortens audio');
writeFileSync(join(cache, 'en.wav'), Buffer.from(encodeWav(a.pcm, a.sampleRate)));

const vi = await voice('vi/vi_VN/vivos/x_low', 'vi_VN-vivos-x_low');
assert.equal(vi.config.num_speakers, 65);
const s3 = await piper.synthesize(vi, 'Xin chào, hôm nay trời đẹp quá.', { speaker: 3 });
const s40 = await piper.synthesize(vi, 'Xin chào, hôm nay trời đẹp quá.', { speaker: 40 });
const differs = s3.pcm.length !== s40.pcm.length || s3.pcm.some((x, i) => Math.abs(x - s40.pcm[i]) > 1e-3);
assert.ok(differs, 'different speakers sound different');
writeFileSync(join(cache, 'vi-speaker3.wav'), Buffer.from(encodeWav(s3.pcm, s3.sampleRate)));
writeFileSync(join(cache, 'vi-speaker40.wav'), Buffer.from(encodeWav(s40.pcm, s40.sampleRate)));
console.log(`vi multi-speaker ok (${(s3.pcm.length / s3.sampleRate).toFixed(2)}s / ${(s40.pcm.length / s40.sampleRate).toFixed(2)}s)`);
console.log(`all good in ${Date.now() - t0}ms; WAVs in ${cache}`);
