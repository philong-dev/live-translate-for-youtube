/* Hidden extension page (chrome.offscreen) that hosts the Piper voice engine.
   The engine runs in a worker; this page queues lines, prepares upcoming ones ahead of time
   and plays the audio. Talks to background.js via runtime messages with target 'offscreen'. */
'use strict';

const worker = new Worker('piper-worker.js', { type: 'module' });
const calls = new Map();
let nextCall = 1;

worker.onmessage = ({ data }) => {
  const c = calls.get(data.id);
  if (!c) return;
  if (data.progress) { if (c.onProgress) c.onProgress(data.progress); return; }
  calls.delete(data.id);
  if (data.ok) c.resolve(data.result);
  else c.reject(new Error(data.error));
};
worker.onerror = (e) => {
  for (const c of calls.values()) c.reject(new Error(e.message || 'Voice engine crashed'));
  calls.clear();
};

function call(cmd, args = {}, onProgress) {
  return new Promise((resolve, reject) => {
    const id = nextCall++;
    calls.set(id, { resolve, reject, onProgress });
    worker.postMessage({ id, cmd, ...args });
  });
}

// ---------------------------------------------------------------------------
// Downloaded voices
// ---------------------------------------------------------------------------
let stored = new Set();
const storedReady = call('stored').then((r) => { stored = new Set(r.stored); }, () => {});

// ---------------------------------------------------------------------------
// Synthesis jobs: lines to speak now go before lines prepared in advance.
// ---------------------------------------------------------------------------
const CACHE_MAX = 30;
const cache = new Map(); // key -> { promise<url>, url, job }
const jobs = [];
let busy = false;

const cacheKey = (it) => [it.voice.key, it.speaker | 0, it.baseRate, it.text].join('\u0001');

function getAudio(item, urgent) {
  const key = cacheKey(item);
  let entry = cache.get(key);
  if (entry) {
    cache.delete(key);
    cache.set(key, entry);
    if (urgent && entry.job) entry.job.urgent = true;
    return entry.promise;
  }
  entry = {};
  const { voice, speaker, baseRate, text } = item;
  entry.promise = new Promise((resolve, reject) => {
    entry.job = {
      urgent, resolve, reject,
      run: item.engine === 'google'
        ? () => googleSpeech(text, item.lang)
        : async () => {
          const r = await call('synth', { voice, speaker, speed: baseRate, text });
          return URL.createObjectURL(new Blob([r.wav], { type: 'audio/wav' }));
        }
    };
    jobs.push(entry.job);
  }).then((url) => { entry.url = url; entry.job = null; return url; });
  entry.promise.catch(() => cache.delete(key));
  cache.set(key, entry);
  while (cache.size > CACHE_MAX) {
    const [oldKey, old] = cache.entries().next().value;
    if (!old.url) break; // still being made
    cache.delete(oldKey);
    URL.revokeObjectURL(old.url);
  }
  pump();
  return entry.promise;
}

async function pump() {
  if (busy || !jobs.length) return;
  let i = jobs.findIndex((j) => j.urgent);
  if (i < 0) i = 0;
  const job = jobs.splice(i, 1)[0];
  busy = true;
  try {
    job.resolve(await job.run());
  } catch (e) {
    job.reject(e);
  } finally {
    busy = false;
    pump();
  }
}

/** Google Translate's online voice (for languages without another voice). Returns an audio URL. */
async function googleSpeech(text, lang) {
  const parts = [];
  for (const piece of YTLT.splitForSpeech(text, 190)) { // the service reads ~200 characters at a time
    const url = 'https://translate.googleapis.com/translate_tts?client=gtx&ie=UTF-8' +
      `&tl=${encodeURIComponent(lang)}&q=${encodeURIComponent(piece)}`;
    const res = await fetch(url, { credentials: 'omit' });
    if (!res.ok) throw new Error(`google-tts HTTP ${res.status}`);
    parts.push(await res.arrayBuffer()); // MP3 pieces play back to back when joined
  }
  if (!parts.length) throw new Error('nothing to say');
  return URL.createObjectURL(new Blob(parts, { type: 'audio/mpeg' }));
}

// ---------------------------------------------------------------------------
// Playback queue
// ---------------------------------------------------------------------------
// One player per tab: a tab's new line or "stop" only affects its own voice, never another tab's.
const players = new Map(); // tabId (or 'popup') -> { current, queue }
function playerOf(tabId) {
  const key = tabId == null ? 'popup' : tabId;
  if (!players.has(key)) players.set(key, { current: null, queue: [] });
  return players.get(key);
}
let current = null; // the last line that started playing (for tests)

function emit(item, reason) {
  if (item.tabId == null) return; // e.g. the popup's "Test" button
  chrome.runtime.sendMessage({ type: 'ytlt:piperEvent', id: item.id, tabId: item.tabId, frameId: item.frameId, reason })
    .catch(() => {});
}

function stopPlayer(p, reason) {
  if (p.current) {
    if (p.current.audio) p.current.audio.pause();
    emit(p.current, reason);
    p.current = null;
  }
  for (const item of p.queue.splice(0)) emit(item, 'cancelled');
}

/** Stop one tab's voice (tabId given) or every tab's (tabId undefined). */
function stopAll(reason, tabId) {
  if (tabId === undefined) { for (const p of players.values()) stopPlayer(p, reason); return; }
  stopPlayer(playerOf(tabId), reason);
}

function speak(item) {
  const p = playerOf(item.tabId);
  if (!item.enqueue) stopPlayer(p, 'interrupted');
  item.audioUrl = getAudio(item, true);
  p.queue.push(item);
  if (!p.current) playNext(p);
}

// Louder than 100%: through Web Audio, with a gain and a limiter so loud parts don't distort.
let mixer = null;
function setVolume(audio, volume) {
  const v = Math.min(2, Math.max(0, Number.isFinite(volume) ? volume : 1));
  if (v <= 1) { audio.volume = v; return; }
  if (!mixer) {
    const ctx = new AudioContext();
    const limiter = ctx.createDynamicsCompressor();
    limiter.threshold.value = -6;
    limiter.knee.value = 6;
    limiter.ratio.value = 12;
    limiter.attack.value = 0.003;
    limiter.release.value = 0.15;
    limiter.connect(ctx.destination);
    mixer = { ctx, limiter };
  }
  if (mixer.ctx.state === 'suspended') mixer.ctx.resume().catch(() => {});
  const gain = mixer.ctx.createGain();
  gain.gain.value = v;
  mixer.ctx.createMediaElementSource(audio).connect(gain);
  gain.connect(mixer.limiter);
  audio.volume = 1;
  audio.addEventListener('ended', () => gain.disconnect(), { once: true });
  audio.boost = v; // for tests
}

async function playNext(p) {
  const item = p.queue.shift();
  if (!item) return;
  p.current = item;
  let url;
  try {
    url = await item.audioUrl;
  } catch (e) {
    if (p.current === item) { emit(item, 'error'); p.current = null; playNext(p); }
    return;
  }
  if (p.current !== item) return; // stopped while it was being made
  current = item;
  const audio = new Audio(url);
  audio.preservesPitch = true;
  audio.playbackRate = Math.min(3, Math.max(0.5, Number(item.extraSpeed) || 1));
  setVolume(audio, item.volume == null ? 1 : Number(item.volume));
  item.audio = audio;
  const finish = (reason) => {
    if (p.current !== item) return;
    emit(item, reason);
    p.current = null;
    playNext(p);
  };
  audio.onended = () => finish('end');
  audio.onerror = () => finish('error');
  audio.onplaying = () => { if (!item.started) { item.started = true; emit(item, 'start'); } };
  audio.play().catch(() => finish('error'));
}

// ---------------------------------------------------------------------------
// Listen mode: speech recognition (Whisper) in its own worker, started on first use
// ---------------------------------------------------------------------------
let listenWorker = null;
const listenCalls = new Map();

function listenCall(cmd, args = {}, onProgress) {
  if (!listenWorker) {
    listenWorker = new Worker('whisper-worker.js', { type: 'module' });
    listenWorker.onmessage = ({ data }) => {
      const c = listenCalls.get(data.id);
      if (!c) return;
      if (data.progress) { if (c.onProgress) c.onProgress(data.progress); return; }
      listenCalls.delete(data.id);
      if (data.ok) c.resolve(data.result);
      else c.reject(new Error(data.error));
    };
    listenWorker.onerror = (e) => {
      for (const c of listenCalls.values()) c.reject(new Error(e.message || 'Speech recognition crashed'));
      listenCalls.clear();
      listenWorker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = nextCall++;
    listenCalls.set(id, { resolve, reject, onProgress });
    listenWorker.postMessage({ id, cmd, ...args });
  });
}

// ---------------------------------------------------------------------------
// Reading burned-in subtitles (OCR) in its own worker, started on first use
// ---------------------------------------------------------------------------
let ocrWorker = null;
const ocrCalls = new Map();

function ocrCall(cmd, args = {}, onProgress) {
  if (!ocrWorker) {
    ocrWorker = new Worker('ocr-worker.js', { type: 'module' });
    ocrWorker.onmessage = ({ data }) => {
      const c = ocrCalls.get(data.id);
      if (!c) return;
      if (data.progress) { if (c.onProgress) c.onProgress(data.progress); return; }
      ocrCalls.delete(data.id);
      if (data.ok) c.resolve(data.result);
      else c.reject(new Error(data.error));
    };
    ocrWorker.onerror = (e) => {
      for (const c of ocrCalls.values()) c.reject(new Error(e.message || 'Subtitle reader crashed'));
      ocrCalls.clear();
      ocrWorker = null;
    };
  }
  return new Promise((resolve, reject) => {
    const id = nextCall++;
    ocrCalls.set(id, { resolve, reject, onProgress });
    ocrWorker.postMessage({ id, cmd, ...args });
  });
}

/** base64 16-bit PCM (from the content script) -> Float32Array */
function decodePcm(b64) {
  const bin = atob(b64);
  const out = new Float32Array(bin.length >> 1);
  for (let i = 0; i < out.length; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v & 0x8000) v -= 0x10000;
    out[i] = v / 32768;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Messages from background.js
// ---------------------------------------------------------------------------
async function handle(msg) {
  switch (msg.cmd) {
    case 'ocr-stored':
      return { ok: true, ...(await ocrCall('stored')) };
    case 'ocr-load': {
      const r = await ocrCall('load', { script: msg.script, device: msg.device }, (p) => {
        chrome.runtime.sendMessage({ type: 'ytlt:ocrProgress', script: msg.script, ...p }).catch(() => {});
      });
      return { ok: true, ...r };
    }
    case 'ocr-remove':
      return { ok: true, ...(await ocrCall('remove', { script: msg.script })) };
    case 'ocr-read':
      return { ok: true, ...(await ocrCall('read', { script: msg.script, device: msg.device, image: msg.image })) };
    case 'listen-stored':
      return { ok: true, ...(await listenCall('stored')) };
    case 'listen-load': {
      const r = await listenCall('load', { model: msg.model, device: msg.device }, (p) => {
        chrome.runtime.sendMessage({ type: 'ytlt:listenProgress', model: msg.model, ...p }).catch(() => {});
      });
      return { ok: true, ...r };
    }
    case 'listen-remove':
      return { ok: true, ...(await listenCall('remove', { model: msg.model })) };
    case 'listen-transcribe': {
      const pcm = decodePcm(msg.pcm);
      return { ok: true, ...(await listenCall('transcribe', { model: msg.model, device: msg.device, pcm, language: msg.language })) };
    }
    case 'speak': {
      await storedReady;
      if (msg.item.engine !== 'google' && !stored.has(msg.item.voice.key)) return { ok: false, error: 'not-downloaded' };
      speak(msg.item);
      return { ok: true };
    }
    case 'prepare': {
      await storedReady;
      if (stored.has(msg.item.voice.key)) getAudio(msg.item, false).catch(() => {});
      return { ok: true };
    }
    case 'stop':
      stopAll('interrupted', msg.tabId); // only that tab's voice (all when no tab is given)
      return { ok: true };
    case 'stored':
      await storedReady;
      return { ok: true, stored: [...stored] };
    case 'download': {
      const key = msg.voice.key;
      const r = await call('download', { voice: msg.voice }, (p) => {
        chrome.runtime.sendMessage({ type: 'ytlt:piperProgress', key, loaded: p.loaded, total: p.total }).catch(() => {});
      });
      stored = new Set(r.stored);
      return { ok: true, stored: r.stored };
    }
    case 'remove': {
      const r = await call('remove', { key: msg.key });
      stored = new Set(r.stored);
      for (const [k, entry] of cache) {
        if (k.startsWith(msg.key + '\u0001')) { cache.delete(k); if (entry.url) URL.revokeObjectURL(entry.url); }
      }
      return { ok: true, stored: r.stored };
    }
    default:
      return { ok: false, error: 'Unknown command' };
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.target !== 'offscreen') return false;
  handle(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});
