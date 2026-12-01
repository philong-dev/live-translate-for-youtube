// Checks speaker voiceprints + pitch in Node.
// 1) Known speakers: several sentences from different Piper speakers must group by speaker.
// 2) Real recordings with two people: sliding windows should form ~2 groups.
// Usage: npm run test:speakers   (downloads ~140 MB once into the OS temp folder)
import * as ort from 'onnxruntime-web/wasm';
import createPhonemize from '@diffusionstudio/piper-wasm/build/piper_phonemize.js';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPiper } from './src/piper-core.js';
import { embed, cosine, pitch, resample, SAMPLE_RATE } from './src/speaker-core.js';

const cache = join(tmpdir(), 'ytlt-spk');
mkdirSync(cache, { recursive: true });
const buf = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
ort.env.wasm.numThreads = 1;
ort.env.wasm.wasmBinary = buf(readFileSync('node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'));

async function cached(url, name) {
  const file = join(cache, name);
  if (!existsSync(file)) {
    const res = await fetch(url);
    assert.ok(res.ok, `download ${name}: HTTP ${res.status}`);
    writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  return readFileSync(file);
}
const HF = 'https://huggingface.co/';
const SPK_MODEL = process.env.SPK_MODEL || '3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx';
const spkModel = await cached(HF + 'csukuangfj/speaker-embedding-models/resolve/main/' + encodeURIComponent(SPK_MODEL), SPK_MODEL);
const session = await ort.InferenceSession.create(spkModel);

const piper = createPiper({
  ort, createPhonemize,
  loadAssets: async () => ({
    wasmBinary: buf(readFileSync('node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.wasm')),
    data: buf(readFileSync('node_modules/@diffusionstudio/piper-wasm/build/piper_phonemize.data'))
  })
});
const vdir = 'rhasspy/piper-voices/resolve/main/en/en_US/libritts_r/medium/';
const voice = await piper.loadVoice(
  buf(await cached(HF + vdir + 'en_US-libritts_r-medium.onnx', 'en_US-libritts_r-medium.onnx')),
  JSON.parse((await cached(HF + vdir + 'en_US-libritts_r-medium.onnx.json', 'en_US-libritts_r-medium.onnx.json')).toString())
);

// ---- 1) known speakers --------------------------------------------------------
const speakers = [10, 200, 500, 800];
const sentences = [
  'I think we should leave a little earlier tomorrow morning.',
  'The results of the experiment were surprisingly clear.',
  'Could you tell me where the nearest train station is?'
];
const prints = [];
let embedMs = 0;
for (const sid of speakers) {
  for (const text of sentences) {
    const { pcm, sampleRate } = await piper.synthesize(voice, text, { speaker: sid });
    const audio = resample(pcm, sampleRate);
    const clip = audio.subarray(0, Math.round(SAMPLE_RATE * 1.5)); // the extension listens ~1.5 s
    const t = Date.now();
    prints.push({ sid, v: await embed(ort, session, clip), f0: pitch(audio) });
    embedMs += Date.now() - t;
  }
}
let same = [];
let diff = [];
for (let i = 0; i < prints.length; i++) {
  for (let j = i + 1; j < prints.length; j++) {
    (prints[i].sid === prints[j].sid ? same : diff).push(cosine(prints[i].v, prints[j].v));
  }
}
const stats = (a) => ({ min: Math.min(...a).toFixed(2), mean: (a.reduce((x, y) => x + y, 0) / a.length).toFixed(2), max: Math.max(...a).toFixed(2) });
console.log(`model ${SPK_MODEL}: ${(embedMs / prints.length).toFixed(0)} ms per 1.5 s clip`);
console.log('same speaker   ', stats(same));
console.log('different      ', stats(diff));
for (const sid of speakers) {
  const f = prints.filter((p) => p.sid === sid).map((p) => Math.round(p.f0));
  console.log(`speaker ${sid} pitch Hz:`, f.join(', '));
}
assert.ok(Math.min(...same) > Math.max(...diff), 'every same-speaker pair beats every different-speaker pair');

// ---- 2) real two-person recordings ---------------------------------------------
function readWav(b) {
  const view = new DataView(buf(b));
  let p = 12;
  let rate = 16000;
  let channels = 1;
  while (p < view.byteLength) {
    const id = String.fromCharCode(...new Uint8Array(view.buffer, p, 4));
    const size = view.getUint32(p + 4, true);
    if (id === 'fmt ') { channels = view.getUint16(p + 10, true); rate = view.getUint32(p + 12, true); }
    if (id === 'data') {
      const n = size / 2 / channels;
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) out[i] = view.getInt16(p + 8 + i * 2 * channels, true) / 32768;
      return { pcm: out, rate };
    }
    p += 8 + size;
  }
  throw new Error('no data chunk');
}
for (const name of ['1-two-speakers-en.wav', '2-two-speakers-en.wav']) {
  const { pcm, rate } = readWav(await cached(HF + 'csukuangfj/speaker-embedding-models/resolve/main/' + name, name));
  const audio = resample(pcm, rate);
  const clusters = [];
  const labels = [];
  for (let s = 0; s + SAMPLE_RATE * 1.5 <= audio.length; s += SAMPLE_RATE * 0.75) {
    const v = await embed(ort, session, audio.subarray(s, s + SAMPLE_RATE * 1.5));
    let best = -1;
    let bestSim = 0;
    clusters.forEach((c, k) => { const sim = cosine(c.v, v); if (sim > bestSim) { bestSim = sim; best = k; } });
    if (best >= 0 && bestSim > Number(process.env.THRESH || 0.4)) {
      const c = clusters[best];
      for (let i = 0; i < v.length; i++) c.v[i] = (c.v[i] * c.n + v[i]) / (c.n + 1);
      c.n++;
    } else {
      best = clusters.push({ v: Float32Array.from(v), n: 1 }) - 1;
    }
    labels.push(best);
  }
  const big = clusters.filter((c) => c.n >= 3).length;
  console.log(`${name}: ${(audio.length / SAMPLE_RATE).toFixed(1)}s -> labels ${labels.join('')} (${big} main groups)`);
}
// ---- 3) the extension's tracker on a simulated conversation ------------------------
const { createRequire } = await import('node:module');
const S = createRequire(import.meta.url)('../../content/speakers.js');
const script = [
  [10, 'Good evening and welcome to the program.'],
  [500, 'Thanks for having me, it is great to be here.'],
  [10, 'Let us start with your new book.'],
  [10, 'What made you write it?'],
  [500, 'Honestly, it began as a long letter to my daughter.'],
  [200, 'Sorry to interrupt, but we have a caller on the line.'],
  [500, 'Of course, go ahead.'],
  [10, 'Caller, you are on the air.'],
  [200, 'Hi, I loved the second chapter.']
];
const tracker = S.createTracker();
const seen = new Map();
const got = [];
for (const [sid, text] of script) {
  const { pcm, sampleRate } = await piper.synthesize(voice, text, { speaker: sid });
  const audio = resample(pcm, sampleRate);
  const listen = audio.subarray(0, Math.round(SAMPLE_RATE * 1.2));
  const v = await embed(ort, session, listen);
  const sims = tracker.people.filter((p) => p.print).map((p) => S.cosine(p.print, v).toFixed(2));
  const { person } = tracker.classify(v, pitch(listen));
  console.log(`  sid ${sid}: sims [${sims}] -> person ${person.id}`);
  got.push(person.id);
  if (!seen.has(sid)) seen.set(sid, person.id);
  assert.equal(person.id, seen.get(sid), `line "${text}" should be person ${seen.get(sid)}`);
}
console.log('conversation people:', got.join(' '), '| pitch:', tracker.people.map((p) => `${S.pitchLabel(tracker.pitchOf(p))} ${tracker.pitchOf(p)}Hz`).join(', '));
assert.equal(tracker.people.length, 3);
console.log('ok');
