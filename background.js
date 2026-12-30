/* Background service worker: translation requests, voice-over (chrome.tts), shortcut. */
importScripts('shared/config.js');

const { DEFAULTS, resolveLang } = self.YTLT;

// ---------------------------------------------------------------------------
// Setup + keyboard shortcut
// ---------------------------------------------------------------------------
chrome.runtime.onInstalled.addListener(async (details) => {
  const { targetLang } = await chrome.storage.sync.get('targetLang');
  if (!targetLang) {
    await chrome.storage.sync.set({ targetLang: resolveLang(chrome.i18n.getUILanguage()) || 'en' });
  }
  // First install only (not updates): show the welcome / how-to page once.
  if (details && details.reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('help/help.html?welcome=1') });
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
      justification: 'Runs the offline neural voice engine (Piper) and speech recognition (Listen mode) in workers and plays the voice-over.'
    }).finally(() => { creatingOffscreen = null; });
  }
  await creatingOffscreen;
}

async function toOffscreen(msg) {
  await ensureOffscreen();
  return chrome.runtime.sendMessage({ ...msg, target: 'offscreen' });
}

/** Voice-over loudness from a speak message: 0..2 (above 1 = boosted), default 1. */
function voiceVolume(msg) {
  const v = Number(msg.volume);
  return Number.isFinite(v) ? Math.min(2, Math.max(0, v)) : 1;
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
    volume: voiceVolume(msg),
    tabId: sender.tab ? sender.tab.id : null,
    frameId: sender.frameId
  };
}

// Chrome's system voice is one for the whole browser. Track which tab is using it, so one tab's
// new line or pause doesn't cut off another tab's voice (it queues behind it instead).
const ttsLines = new Map(); // utterance key -> tabId, while queued or speaking
function ttsOthersBusy(tabId) {
  for (const t of ttsLines.values()) if (t !== tabId) return true;
  return false;
}
/** Stop the system voice if only this tab is using it. */
function stopSystemFor(tabId) {
  if (!ttsLines.size) return;
  if (ttsOthersBusy(tabId)) return;
  chrome.tts.stop();
}
function tabOf(sender) { return sender.tab ? sender.tab.id : null; }

// Each tab's lines go out in the order they came. Otherwise a second line could overtake the first
// while the voices are still loading, and then be thrown away when the first one starts.
const speakOrder = new Map(); // tabId -> { last: Promise, stops }
function orderOf(tabId) {
  if (!speakOrder.has(tabId)) speakOrder.set(tabId, { last: Promise.resolve(), stops: 0 });
  return speakOrder.get(tabId);
}
function speakInOrder(msg, sender) {
  const order = orderOf(tabOf(sender));
  const stops = order.stops;
  const run = () => (stops === order.stops ? speak(msg, sender) : { ok: false, error: 'stopped' });
  const result = order.last.then(run);
  order.last = result.catch(() => {});
  return result;
}

async function speak(msg, sender) {
  let fallback = '';
  const tabId = tabOf(sender);
  if (validPiperVoice(msg.piper)) {
    if (!msg.enqueue) stopSystemFor(tabId);
    const res = await toOffscreen({ cmd: 'speak', item: piperItem(msg, sender) }).catch((e) => ({ ok: false, error: String(e) }));
    if (res && res.ok) return { ok: true, engine: 'piper' };
    fallback = (res && res.error) || 'engine-error'; // fall back to a system voice for this line
  } else if (!msg.enqueue && await hasOffscreen()) {
    toOffscreen({ cmd: 'stop', tabId }).catch(() => {});
  }
  const withFallback = (r) => (fallback && r.ok ? { ...r, fallback } : r);

  // A system voice, unless the user picked Google's online voice.
  if (msg.voiceName !== self.YTLT.GOOGLE_VOICE) {
    const result = await speakSystem(msg, sender);
    if (result.ok || result.error !== 'no-voice') return withFallback(result);
  }

  // Google Translate's online voice covers many languages without a local voice.
  if (self.YTLT.hasGoogleVoice(msg.lang)) {
    if (!msg.enqueue) stopSystemFor(tabId);
    const res = await toOffscreen({ cmd: 'speak', item: googleItem(msg, sender) }).catch((e) => ({ ok: false, error: String(e) }));
    if (res && res.ok) return withFallback({ ok: true, engine: 'google' });
    return { ok: false, error: (res && res.error) || 'google-tts' };
  }
  return { ok: false, error: 'no-voice' };
}

function googleItem(msg, sender) {
  const lang = self.YTLT.resolveLang(msg.lang) || 'en';
  return {
    id: msg.id,
    text: String(msg.text || ''),
    engine: 'google',
    lang,
    voice: { key: 'google:' + lang },
    speaker: 0,
    baseRate: 1,
    extraSpeed: Math.min(2.5, Math.max(0.5, Number(msg.rate) || 1)), // played faster, same pitch
    enqueue: !!msg.enqueue,
    volume: voiceVolume(msg),
    tabId: sender.tab ? sender.tab.id : null,
    frameId: sender.frameId
  };
}

async function speakSystem(msg, sender) {
  const voice = await pickVoice(String(msg.lang || 'en'), msg.voiceName ? String(msg.voiceName) : '');
  if (!voice) return { ok: false, error: 'no-voice' };
  const tabId = tabOf(sender);
  const frameId = sender.frameId;
  const rate = Math.min(2, Math.max(0.5, Number(msg.rate) || 1)); // above 2x some Chrome voices stay silent
  // Another tab is speaking: wait for it rather than cutting it off.
  let enqueue = !!msg.enqueue;
  if (!enqueue) {
    if (ttsOthersBusy(tabId)) enqueue = true;
    else ttsLines.clear(); // chrome.tts.speak without enqueue stops what was playing
  }
  const key = {};
  ttsLines.set(key, tabId);
  chrome.tts.speak(String(msg.text || ''), {
    voiceName: voice.voiceName,
    lang: voice.lang,
    rate,
    volume: Math.min(1, voiceVolume(msg)), // Chrome's voices can't go louder than 1
    enqueue, // true: let the current line finish first
    onEvent: (event) => {
      if (['end', 'interrupted', 'cancelled', 'error'].includes(event.type)) ttsLines.delete(key);
      if (!['start', 'end', 'interrupted', 'cancelled', 'error'].includes(event.type) || tabId == null) return;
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
    speakInOrder(msg, sender).then(sendResponse, (err) => sendResponse({ ok: false, error: String(err) }));
    return true;
  }

  if (msg.type === 'ytlt:stopSpeak') {
    // Only this tab's voice: another tab (paused here, playing there) keeps talking.
    const tabId = tabOf(sender);
    orderOf(tabId).stops++; // lines still waiting to go out are dropped too
    if (tabId == null) chrome.tts.stop(); else stopSystemFor(tabId);
    hasOffscreen().then((yes) => yes && toOffscreen({ cmd: 'stop', tabId: tabId == null ? undefined : tabId })).catch(() => {});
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

  // Burned-in subtitles: OCR of the bottom of the video picture (popup + content script).
  if (msg.type === 'ytlt:ocr') {
    const script = String(msg.script || 'ch');
    const device = String(msg.device || '');
    const image = typeof msg.image === 'string' && msg.image.startsWith('data:image/') ? msg.image : '';
    const args = { stored: {}, load: { script, device }, remove: { script }, read: { script, device, image } }[msg.cmd];
    if (!args || (msg.cmd === 'read' && !image)) {
      sendResponse({ ok: false, error: 'bad request' });
      return;
    }
    toOffscreen({ cmd: 'ocr-' + msg.cmd, ...args }).then(sendResponse,
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
    return true;
  }

  // Listen mode: speech recognition for videos without captions (popup + content script).
  if (msg.type === 'ytlt:listen') {
    const model = String(msg.model || '');
    const args = {
      stored: {},
      load: { model, device: String(msg.device || '') },
      remove: { model },
      transcribe: { model, device: String(msg.device || ''), pcm: typeof msg.pcm === 'string' ? msg.pcm : '', language: String(msg.language || '') }
    }[msg.cmd];
    if (!args || (msg.cmd === 'transcribe' && !args.pcm)) {
      sendResponse({ ok: false, error: 'bad request' });
      return;
    }
    toOffscreen({ cmd: 'listen-' + msg.cmd, ...args }).then(sendResponse,
      (err) => sendResponse({ ok: false, error: String((err && err.message) || err) }));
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
