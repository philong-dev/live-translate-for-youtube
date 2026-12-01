/* Background service worker: translation requests, voice-over (chrome.tts), shortcut. */
importScripts('shared/config.js');

const { DEFAULTS, resolveLang } = self.YTLT;

// ---------------------------------------------------------------------------
// Setup + keyboard shortcut
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(async () => {
  const { targetLang } = await chrome.storage.sync.get('targetLang');
  if (!targetLang) {
    await chrome.storage.sync.set({ targetLang: resolveLang(chrome.i18n.getUILanguage()) || 'en' });
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-translation') return;
  const { enabled } = await chrome.storage.sync.get({ enabled: DEFAULTS.enabled });
  await chrome.storage.sync.set({ enabled: !enabled });
});

// ---------------------------------------------------------------------------
// Translation (Google Translate's free web endpoints, batched: one `q` per line)
// ---------------------------------------------------------------------------
const ENDPOINTS = [
  'https://translate.googleapis.com/translate_a/t?client=gtx',
  'https://clients5.google.com/translate_a/t?client=dict-chrome-ex'
];
const CACHE_MAX = 5000;
const cache = new Map(); // `${target}\u0001${text}` -> translation
let preferredEndpoint = 0;

function remember(key, value) {
  cache.set(key, value);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
    const l = e.toLowerCase();
    if (l === 'amp') return '&';
    if (l === 'lt') return '<';
    if (l === 'gt') return '>';
    if (l === 'quot') return '"';
    if (l === 'apos') return "'";
    if (l === 'nbsp') return ' ';
    const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
    try { return String.fromCodePoint(n); } catch { return m; }
  });
}

function parseResponse(data, count) {
  let items = typeof data === 'string' ? [data] : data;
  if (!Array.isArray(items)) throw new Error('Unexpected response');
  // A single line can come back flat as [text, lang] instead of [[text, lang]].
  if (count === 1 && items.length === 2 && typeof items[0] === 'string' &&
      typeof items[1] === 'string' && /^[a-z]{2,3}(-[A-Za-z]+)?$/.test(items[1])) {
    items = [items];
  }
  if (items.length !== count) throw new Error(`Expected ${count} lines, got ${items.length}`);
  let detected = '';
  const translations = items.map((item) => {
    if (Array.isArray(item)) {
      if (!detected && typeof item[1] === 'string') detected = item[1];
      item = item[0];
    }
    return decodeEntities(String(item == null ? '' : item));
  });
  return { translations, detected };
}

async function requestTranslations(texts, target) {
  const body = texts.map((t) => 'q=' + encodeURIComponent(t)).join('&');
  let lastError = null;
  for (let n = 0; n < ENDPOINTS.length; n++) {
    const index = (preferredEndpoint + n) % ENDPOINTS.length;
    const url = `${ENDPOINTS[index]}&sl=auto&tl=${encodeURIComponent(target)}`;
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
        body,
        credentials: 'omit'
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const result = parseResponse(await res.json(), texts.length);
      preferredEndpoint = index;
      return result;
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError || new Error('Translation failed');
}

async function translateBatch(texts, target) {
  const out = new Array(texts.length);
  const missing = [];
  texts.forEach((text, i) => {
    const hit = cache.get(target + '\u0001' + text);
    if (hit !== undefined) out[i] = hit;
    else missing.push(i);
  });
  let detected = '';
  if (missing.length) {
    const result = await requestTranslations(missing.map((i) => texts[i]), target);
    detected = result.detected;
    missing.forEach((i, k) => {
      out[i] = result.translations[k];
      remember(target + '\u0001' + texts[i], out[i]);
    });
  }
  return { translations: out, detected };
}

// ---------------------------------------------------------------------------
// Voice-over
// ---------------------------------------------------------------------------
let voices = null;

function loadVoices() {
  return new Promise((resolve) => chrome.tts.getVoices((list) => resolve(list || [])));
}

async function pickVoice(lang, preferredName) {
  const best = () => {
    if (preferredName) {
      const chosen = voices.find((v) => v.voiceName === preferredName);
      if (chosen) return chosen;
    }
    let pick = null;
    let top = 0;
    for (const v of voices) {
      const score = self.YTLT.voiceScore(v, lang);
      if (score > top) { top = score; pick = v; }
    }
    return pick;
  };
  if (!voices || !voices.length) voices = await loadVoices();
  let voice = best();
  if (!voice) { voices = await loadVoices(); voice = best(); } // voices can load late
  return voice;
}

// ---------------------------------------------------------------------------
// Neural voices (Piper) live in an offscreen document
// ---------------------------------------------------------------------------
const OFFSCREEN_URL = 'offscreen/offscreen.html';
let creatingOffscreen = null;

async function hasOffscreen() {
  if (!chrome.runtime.getContexts) return false;
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['AUDIO_PLAYBACK', 'WORKERS'],
      justification: 'Runs the offline neural voice engine (Piper) in a worker and plays the voice-over.'
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

function validPiperVoice(v) {
  return v && typeof v.key === 'string' && typeof v.model === 'string' && typeof v.config === 'string';
}

function piperItem(msg, sender) {
  const baseRate = Math.min(2, Math.max(0.5, Number(msg.baseRate) || 1));
  const rate = Math.min(2.5, Math.max(0.5, Number(msg.rate) || baseRate));
  return {
    id: msg.id,
    text: String(msg.text || ''),
    voice: { key: msg.piper.key, model: msg.piper.model, config: msg.piper.config },
    speaker: Math.max(0, Math.floor(Number(msg.piper.speaker) || 0)),
    baseRate,
    extraSpeed: rate / baseRate,
    enqueue: !!msg.enqueue,
    tabId: sender.tab ? sender.tab.id : null,
    frameId: sender.frameId
  };
}

async function speak(msg, sender) {
  let fallback = '';
  if (validPiperVoice(msg.piper)) {
    if (!msg.enqueue) chrome.tts.stop();
    const res = await toOffscreen({ cmd: 'speak', item: piperItem(msg, sender) }).catch((e) => ({ ok: false, error: String(e) }));
    if (res && res.ok) return { ok: true, engine: 'piper' };
    fallback = (res && res.error) || 'engine-error'; // fall back to a system voice for this line
  } else if (!msg.enqueue && await hasOffscreen()) {
    toOffscreen({ cmd: 'stop' }).catch(() => {});
  }
  const result = await speakSystem(msg, sender);
  return fallback && result.ok ? { ...result, fallback } : result;
}

/** Different people with system voices: rotate through the matching voices, then vary pitch. */
async function pickSystemVoiceFor(lang, preferredName, index) {
  if (!voices || !voices.length) voices = await loadVoices();
  const list = voices
    .map((v) => ({ v, score: self.YTLT.voiceScore(v, lang) + (v.voiceName === preferredName ? 10 : 0) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.v);
  if (!list.length) return { voice: null, pitch: 1 };
  const round = Math.floor(index / list.length);
  return { voice: list[index % list.length], pitch: round === 0 ? 1 : round % 2 ? 0.8 : 1.25 };
}

async function speakSystem(msg, sender) {
  let voice;
  let pitch = 1;
  if (Number.isInteger(msg.voiceIndex) && msg.voiceIndex >= 0) {
    ({ voice, pitch } = await pickSystemVoiceFor(String(msg.lang || 'en'), msg.voiceName ? String(msg.voiceName) : '', msg.voiceIndex));
  } else {
    voice = await pickVoice(String(msg.lang || 'en'), msg.voiceName ? String(msg.voiceName) : '');
  }
  if (!voice) return { ok: false, error: 'no-voice' };
  const tabId = sender.tab && sender.tab.id;
  const frameId = sender.frameId;
  const rate = Math.min(2.5, Math.max(0.5, Number(msg.rate) || 1));
  chrome.tts.speak(String(msg.text || ''), {
    voiceName: voice.voiceName,
    lang: voice.lang,
    rate,
    pitch,
    enqueue: !!msg.enqueue, // true: let the current line finish first
    onEvent: (event) => {
      if (!['end', 'interrupted', 'cancelled', 'error'].includes(event.type) || tabId == null) return;
      chrome.tabs.sendMessage(tabId, { type: 'ytlt:ttsDone', id: msg.id, reason: event.type }, { frameId })
        .catch(() => {});
    }
  });
  return { ok: true, voice: voice.voiceName };
}

// ---------------------------------------------------------------------------
// Messages from content scripts
// ---------------------------------------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || sender.id !== chrome.runtime.id) return;

  if (msg.type === 'ytlt:translate') {
    const texts = Array.isArray(msg.texts) ? msg.texts.map((t) => String(t)).slice(0, 100) : [];
    const target = String(msg.target || 'en');
    if (!texts.length) { sendResponse({ ok: true, translations: [], detected: '' }); return; }
    translateBatch(texts, target).then(
      (result) => sendResponse({ ok: true, ...result }),
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) })
    );
    return true;
  }

  if (msg.type === 'ytlt:speak') {
    speak(msg, sender).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'ytlt:stopSpeak') {
    chrome.tts.stop();
    hasOffscreen().then((yes) => yes && toOffscreen({ cmd: 'stop' })).catch(() => {});
    sendResponse({ ok: true });
    return;
  }

  // Prepare the next line's neural audio ahead of time.
  if (msg.type === 'ytlt:prepare') {
    if (validPiperVoice(msg.piper)) toOffscreen({ cmd: 'prepare', item: piperItem(msg, sender) }).catch(() => {});
    return;
  }

  // Finished/interrupted neural speech -> tell the tab (same message as chrome.tts events).
  if (msg.type === 'ytlt:piperEvent') {
    if (typeof msg.tabId === 'number') {
      chrome.tabs.sendMessage(msg.tabId, { type: 'ytlt:ttsDone', id: msg.id, reason: msg.reason },
        { frameId: msg.frameId || 0 }).catch(() => {});
    }
    return;
  }

  // Speaker voiceprint of a short audio clip (base64 16-bit PCM, 16 kHz mono).
  if (msg.type === 'ytlt:embed') {
    const audio = typeof msg.audio === 'string' ? msg.audio : '';
    if (!audio || audio.length > 2_000_000) { sendResponse({ ok: false, error: 'bad audio' }); return; }
    toOffscreen({ cmd: 'embed', audio }).then(sendResponse,
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  // How high/deep each speaker of a multi-speaker neural voice sounds (cached per voice).
  if (msg.type === 'ytlt:profile') {
    if (!validPiperVoice(msg.piper) || !Array.isArray(msg.sids)) { sendResponse({ ok: false, error: 'bad request' }); return; }
    const sids = msg.sids.map((n) => Math.floor(Number(n))).filter((n) => n >= 0).slice(0, 48);
    const cacheKey = 'voiceProfile:' + msg.piper.key;
    chrome.storage.local.get(cacheKey).then(async (stored) => {
      if (stored[cacheKey] && stored[cacheKey].length) return { ok: true, profile: stored[cacheKey] };
      const res = await toOffscreen({ cmd: 'profile', voice: { key: msg.piper.key, model: msg.piper.model, config: msg.piper.config }, sids });
      if (res && res.ok && res.profile.length) await chrome.storage.local.set({ [cacheKey]: res.profile });
      return res;
    }).then(sendResponse, (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  // Popup: manage downloaded neural voices.
  if (msg.type === 'ytlt:piper') {
    const allowed = { stored: {}, download: { voice: msg.voice }, remove: { key: msg.key } };
    if (!(msg.cmd in allowed) || (msg.cmd === 'download' && !validPiperVoice(msg.voice))) {
      sendResponse({ ok: false, error: 'bad request' });
      return;
    }
    toOffscreen({ cmd: msg.cmd, ...allowed[msg.cmd] }).then(sendResponse,
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }
});
