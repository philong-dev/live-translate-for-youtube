/* Popup: edit settings (saved to chrome.storage.sync, applied live) and show tab status. */
const { DEFAULTS, LANGUAGES, resolveLang, languageName, langKey, voiceScore, hasGoogleVoice, GOOGLE_VOICE, UNSUPPORTED_PIPER,
  LISTEN_MODELS, OCR_SCRIPTS, whisperLang, SUBTITLE_FONTS, DEFAULT_FONT_STACK, fontStack } = YTLT;
const $ = (id) => document.getElementById(id);

const RANGES = {
  fontScale: (v) => Math.round(v * 100) + '%',
  position: (v) => Math.round(v) + '%',
  voiceDuck: (v) => Math.round(v * 100) + '%',
  voiceVolume: (v) => Math.round(v * 100) + '%',
  voiceRate: (v) => Number(v).toFixed(2) + '×',
  voiceMaxRate: (v) => Number(v).toFixed(2) + '×'
};

// ---- Subtitle font -----------------------------------------------------------
/** Pixels of a short text in the language itself, to see whether a font changes anything. */
function drawSample(family, lang) {
  const canvas = document.createElement('canvas');
  canvas.width = 320;
  canvas.height = 40;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  let text = '';
  try { text = new Intl.DisplayNames([lang], { type: 'language' }).of(lang); } catch {}
  ctx.font = `24px ${family}`;
  ctx.fillText(text || languageName(lang), 4, 28);
  return ctx.getImageData(0, 0, canvas.width, canvas.height).data.join();
}

/** List the fonts this computer has for the chosen language (others would look like the default). */
function fillFonts(s) {
  const select = $('font');
  // Same look as the default or as a plain fallback font = this computer has no such font.
  const plain = [drawSample(DEFAULT_FONT_STACK, s.targetLang), drawSample('sans-serif', s.targetLang)];
  let hidden = 0;
  select.textContent = '';
  for (const [key, label] of SUBTITLE_FONTS) {
    if (key && plain.includes(drawSample(fontStack(key, s.targetLang), s.targetLang))) {
      hidden++;
      if (key !== s.font) continue;
    }
    select.add(new Option(label, key));
  }
  select.value = s.font || '';
  if (select.selectedIndex < 0) select.value = '';
  $('fontNote').hidden = !hidden;
  $('fontNote').textContent = `Styles this computer has no ${languageName(s.targetLang)} font for are not listed.`;
}

// ---- Voice picker ----------------------------------------------------------
const getVoices = () => new Promise((resolve) => chrome.tts.getVoices((v) => resolve(v || [])));

async function fillVoices(s) {
  const select = $('voiceName');
  const matching = (await getVoices())
    .map((v) => ({ v, score: voiceScore(v, s.targetLang) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.v.voiceName.localeCompare(b.v.voiceName));
  const name = languageName(s.targetLang);
  const google = hasGoogleVoice(s.targetLang);
  select.textContent = '';
  if (!matching.length && !google) {
    select.add(new Option(`No ${name} voice available`, ''));
    select.disabled = true;
    $('testVoice').disabled = true;
    $('systemNote').textContent = `Chrome has no ${name} voice, so voice-over is silent for this language. ` +
      'Subtitles still work. Microsoft Edge offers more voices.';
    return;
  }
  select.disabled = false;
  $('testVoice').disabled = false;
  if (matching.length) select.add(new Option('Automatic (best match)', ''));
  for (const { v } of matching) {
    const where = v.remote ? 'online' : 'on this PC';
    select.add(new Option(`${v.voiceName} · ${v.lang} · ${where}`, v.voiceName));
  }
  if (google) select.add(new Option('Google voice · online', matching.length ? GOOGLE_VOICE : ''));
  $('systemNote').textContent = matching.length ? '' : `Uses Google’s online voice for ${name}.`;
  const chosen = (s.voiceNames || {})[langKey(s.targetLang)] || '';
  const values = Array.from(select.options, (o) => o.value);
  select.value = values.includes(chosen) ? chosen : '';
}

async function testVoice(s) {
  const button = $('testVoice');
  button.disabled = true;
  button.textContent = '…';
  const sample = 'Hello! This is how I will read the translated subtitles.';
  let text = sample;
  try {
    const res = await chrome.runtime.sendMessage({ type: 'ytlt:translate', texts: [sample], target: s.targetLang });
    if (res && res.ok && res.translations[0]) text = res.translations[0];
  } catch {}
  chrome.tts.stop();
  await chrome.runtime.sendMessage({
    type: 'ytlt:speak', id: 0, text, lang: s.targetLang, rate: s.voiceRate, voiceName: $('voiceName').value, volume: s.voiceVolume
  }).catch(() => {});
  button.disabled = false;
  button.textContent = '▶ Test';
}

// ---- Neural (Piper) voices ---------------------------------------------------
const CATALOG_URL = 'https://huggingface.co/rhasspy/piper-voices/resolve/main/voices.json';
const CATALOG_MAX_AGE = 7 * 24 * 3600 * 1000;
const QUALITY = { high: 0, medium: 1, low: 2, x_low: 3 };
let catalog = [];
let storedVoices = new Set();
let downloading = '';

async function loadCatalog() {
  const { piperCatalog } = await chrome.storage.local.get('piperCatalog');
  if (piperCatalog && Date.now() - piperCatalog.at < CATALOG_MAX_AGE) return piperCatalog.voices;
  try {
    const res = await fetch(CATALOG_URL);
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const json = await res.json();
    const voices = Object.values(json).map((v) => {
      const files = Object.entries(v.files || {});
      const model = files.find(([f]) => f.endsWith('.onnx'));
      const config = files.find(([f]) => f.endsWith('.onnx.json'));
      return model && config && {
        key: v.key,
        name: v.name,
        family: v.language.family,
        country: v.language.country_english,
        quality: v.quality,
        speakers: v.num_speakers || 1,
        model: model[0],
        config: config[0],
        size: model[1].size_bytes || 0
      };
    }).filter(Boolean);
    await chrome.storage.local.set({ piperCatalog: { at: Date.now(), voices } });
    return voices;
  } catch (e) {
    return piperCatalog ? piperCatalog.voices : [];
  }
}

const piperCall = (msg) => chrome.runtime.sendMessage({ type: 'ytlt:piper', ...msg }).catch((e) => ({ ok: false, error: String(e) }));
const titleCase = (s) => s.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
const mb = (bytes) => Math.round(bytes / 1e6) + ' MB';

let unsupportedVoices = new Set(UNSUPPORTED_PIPER); // + any found while downloading (saved locally)

function voicesFor(lang) {
  const key = langKey(lang);
  return catalog
    .filter((v) => langKey(v.family) === key && !unsupportedVoices.has(v.key))
    .sort((a, b) => a.country.localeCompare(b.country) || (QUALITY[a.quality] ?? 9) - (QUALITY[b.quality] ?? 9) ||
      a.name.localeCompare(b.name));
}

function chosenPiper(s) {
  return (s.piperVoices || {})[langKey(s.targetLang)] || null;
}

function selectedCatalogVoice() {
  return catalog.find((v) => v.key === $('piperVoice').value) || null;
}

function fillPiper(s) {
  const select = $('piperVoice');
  const list = voicesFor(s.targetLang);
  select.textContent = '';
  if (!catalog.length) {
    select.add(new Option('Couldn’t load the voice list (offline?)', ''));
  } else if (!list.length) {
    select.add(new Option(`No neural voices for ${languageName(s.targetLang)} yet. Use System voices`, ''));
  } else {
    select.add(new Option('Choose a voice…', ''));
    for (const v of list) {
      const parts = [titleCase(v.name), v.country, v.quality.replace('_', '-') + ' quality'];
      if (v.speakers > 1) parts.push(`${v.speakers} speakers`);
      parts.push(storedVoices.has(v.key) ? '✓ downloaded' : mb(v.size));
      select.add(new Option(parts.join(' · '), v.key));
    }
  }
  const chosen = chosenPiper(s);
  select.value = chosen && list.some((v) => v.key === chosen.key) ? chosen.key : '';
  select.disabled = !list.length;
  updatePiperControls(s);
}

function updatePiperControls(s) {
  const v = selectedCatalogVoice();
  const chosen = chosenPiper(s);
  const have = !!v && storedVoices.has(v.key);
  const busy = !!downloading;
  $('speakerRow').hidden = !v || v.speakers < 2;
  if (v && v.speakers > 1) {
    const speaker = chosen && chosen.key === v.key ? chosen.speaker || 0 : 0;
    $('piperSpeaker').max = v.speakers;
    $('piperSpeaker').value = speaker + 1;
    $('speakerCount').textContent = `of ${v.speakers}`;
  }
  $('piperDownload').hidden = !v || have;
  $('piperDownload').disabled = busy;
  $('piperDownload').textContent = v ? `Download (${mb(v.size)})` : 'Download';
  $('piperTest').disabled = !have || busy;
  $('piperRemove').hidden = !have;
  if (busy) return;
  $('piperNote').textContent = !v
    ? 'Neural voices run on your computer’s processor, offline. Each voice is a one-time download.'
    : have
      ? (v.speakers > 1 ? 'Ready. Try different speaker numbers to find a voice you like.' : 'Ready.')
      : 'Download this voice once to use it. Until then the system voice is used.';
}

function savePiperChoice(s) {
  const v = selectedCatalogVoice();
  const lang = langKey(s.targetLang);
  s.piperVoices = { ...(s.piperVoices || {}) };
  if (!v) delete s.piperVoices[lang];
  else {
    const speaker = v.speakers > 1 ? Math.min(v.speakers, Math.max(1, Math.round(Number($('piperSpeaker').value) || 1))) - 1 : 0;
    s.piperVoices[lang] = { key: v.key, model: v.model, config: v.config, speakers: v.speakers, speaker };
  }
  save({ piperVoices: s.piperVoices });
}

async function downloadPiper(s) {
  const v = selectedCatalogVoice();
  if (!v || downloading) return;
  downloading = v.key;
  $('piperProgress').hidden = false;
  $('piperProgress').value = 0;
  $('piperNote').textContent = `Downloading ${titleCase(v.name)}…`;
  updatePiperControls(s);
  const res = await piperCall({ cmd: 'download', voice: v });
  downloading = '';
  $('piperProgress').hidden = true;
  if (res && res.ok) storedVoices = new Set(res.stored);
  if (res && res.error === 'unsupported-phonemizer') {
    unsupportedVoices.add(v.key);
    chrome.storage.local.set({ piperUnsupported: [...unsupportedVoices] });
    fillPiper(s);
    $('piperNote').textContent = `${titleCase(v.name)} needs a pronunciation system this extension doesn’t include, so it was removed from the list. Please choose another voice.`;
    return;
  }
  fillPiper(s);
  if (!res || !res.ok) $('piperNote').textContent = `Download failed: ${(res && res.error) || 'unknown error'}`;
}

async function removePiper(s) {
  const v = selectedCatalogVoice();
  if (!v) return;
  const res = await piperCall({ cmd: 'remove', key: v.key });
  if (res && res.ok) storedVoices = new Set(res.stored);
  fillPiper(s);
}

async function sampleText(s) {
  const sample = 'Hello! This is how I will read the translated subtitles.';
  try {
    const res = await chrome.runtime.sendMessage({ type: 'ytlt:translate', texts: [sample], target: s.targetLang });
    if (res && res.ok && res.translations[0]) return res.translations[0];
  } catch {}
  return sample;
}

async function testPiper(s) {
  const button = $('piperTest');
  button.disabled = true;
  button.textContent = '…';
  savePiperChoice(s);
  const piper = chosenPiper(s);
  const res = await chrome.runtime.sendMessage({
    type: 'ytlt:speak', id: 0, text: await sampleText(s), lang: s.targetLang,
    rate: s.voiceRate, baseRate: s.voiceRate, piper, volume: s.voiceVolume
  }).catch((e) => ({ ok: false, error: String(e) }));
  if (res && res.fallback) $('piperNote').textContent = `Neural voice failed (${res.fallback}); played the system voice instead.`;
  else if (res && !res.ok) $('piperNote').textContent = `Couldn’t play: ${res.error}`;
  button.disabled = false;
  button.textContent = '▶ Test';
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'ytlt:piperProgress' || msg.key !== downloading) return;
  const total = msg.total || 1;
  $('piperProgress').value = Math.min(1, msg.loaded / total);
  $('piperNote').textContent = `Downloading… ${mb(msg.loaded)} of ${mb(total)}`;
});

async function initPiper(s) {
  $('piperVoice').add(new Option('Loading voices…', ''));
  const [voices, stored, local] = await Promise.all([
    loadCatalog(), piperCall({ cmd: 'stored' }), chrome.storage.local.get('piperUnsupported')
  ]);
  catalog = voices;
  storedVoices = new Set((stored && stored.stored) || []);
  for (const key of (local && local.piperUnsupported) || []) unsupportedVoices.add(key);
  fillPiper(s);
}

// ---- Listen mode (speech recognition) ------------------------------------------
let listenStored = new Set();
let listenGpu = null;
let listenGpuWhy = '';
let listenGpuName = '';
let listenBusy = '';

const listenCall = (msg) => chrome.runtime.sendMessage({ type: 'ytlt:listen', ...msg }).catch((e) => ({ ok: false, error: String(e) }));

function updateListenControls(s) {
  const model = s.listenModel;
  const have = listenStored.has(model);
  $('listenDownload').hidden = have;
  $('listenDownload').disabled = !!listenBusy;
  $('listenRemove').hidden = !have || !!listenBusy;
  for (const o of $('listenModel').options) {
    const base = LISTEN_MODELS.find(([k]) => k === o.value)[1];
    o.textContent = base + (listenStored.has(o.value) ? ' ✓' : '');
  }
  if (listenBusy) return;
  const gpu = listenGpuName ? ` (${listenGpuName})` : '';
  const where = s.listenDevice === 'wasm' ? 'Runs on the processor, offline.'
    : listenGpu === true ? `Runs on your graphics card${gpu}, offline.`
    : listenGpu === false ? `Runs on the processor, offline (no graphics card: ${listenGpuWhy || 'unavailable'}).`
      : 'Runs offline.';
  $('gpuTip').hidden = !(listenGpu === false && s.listenDevice !== 'wasm');
  $('listenNote').textContent = have
    ? `Ready. Captions appear a few seconds after the words are spoken. ${where}`
    : `Turns speech into text on your computer (OpenAI Whisper). Download a model once to use Listen mode. ${where}`;
}

async function downloadListen(s) {
  if (listenBusy) return;
  listenBusy = s.listenModel;
  $('listenProgress').hidden = false;
  $('listenProgress').removeAttribute('value');
  $('listenNote').textContent = 'Downloading…';
  updateListenControls(s);
  const res = await listenCall({ cmd: 'load', model: s.listenModel, device: s.listenDevice });
  listenBusy = '';
  $('listenProgress').hidden = true;
  if (res && res.ok) listenStored = new Set(res.stored);
  updateListenControls(s);
  if (!res || !res.ok) $('listenNote').textContent = `Download failed: ${(res && res.error) || 'unknown error'}`;
}

async function removeListen(s) {
  const res = await listenCall({ cmd: 'remove', model: s.listenModel });
  if (res && res.ok) listenStored = new Set(res.stored);
  updateListenControls(s);
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'ytlt:listenProgress' || msg.model !== listenBusy || !msg.total) return;
  $('listenProgress').value = Math.min(1, msg.loaded / msg.total);
  $('listenNote').textContent = `Downloading… ${mb(msg.loaded)} of ${mb(msg.total)}`;
});

// ---- Hard-coded / burned-in subtitles (OCR) --------------------------------------------
let ocrStored = new Set();
let ocrBusy = '';
const ocrCall = (msg) => chrome.runtime.sendMessage({ type: 'ytlt:ocr', ...msg }).catch((e) => ({ ok: false, error: String(e) }));

function updateOcrControls(s) {
  const have = ocrStored.has(s.ocrScript);
  $('ocrDownload').hidden = have;
  $('ocrDownload').disabled = !!ocrBusy;
  $('ocrRemove').hidden = !have || !!ocrBusy;
  for (const o of $('ocrScript').options) {
    o.textContent = OCR_SCRIPTS.find(([k]) => k === o.value)[1] + (ocrStored.has(o.value) ? ' ✓' : '');
  }
  if (ocrBusy) return;
  const vi = s.ocrScript === 'latin' ? ' Vietnamese tone marks are not supported yet.' : '';
  $('ocrNote').textContent = have
    ? `Ready. Runs on your computer, offline.${vi}`
    : `Download the reader for this language once (about 13–21 MB, from Hugging Face).${vi}`;
}

async function downloadOcr(s) {
  if (ocrBusy) return;
  ocrBusy = s.ocrScript;
  $('ocrProgress').hidden = false;
  $('ocrProgress').removeAttribute('value');
  $('ocrNote').textContent = 'Downloading…';
  updateOcrControls(s);
  const res = await ocrCall({ cmd: 'load', script: s.ocrScript, device: s.listenDevice });
  ocrBusy = '';
  $('ocrProgress').hidden = true;
  if (res && res.ok) ocrStored = new Set(res.stored);
  updateOcrControls(s);
  if (!res || !res.ok) $('ocrNote').textContent = `Download failed: ${(res && res.error) || 'unknown error'}`;
}

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg || msg.type !== 'ytlt:ocrProgress' || msg.script !== ocrBusy || !msg.total) return;
  $('ocrProgress').value = Math.min(1, msg.loaded / msg.total);
  $('ocrNote').textContent = `Downloading… ${mb(msg.loaded)} of ${mb(msg.total)}`;
});

async function initOcr(s) {
  const select = $('ocrScript');
  for (const [key, label] of OCR_SCRIPTS) select.add(new Option(label, key));
  select.value = s.ocrScript || 'ch';
  select.addEventListener('change', () => { s.ocrScript = select.value; save({ ocrScript: select.value }); updateOcrControls(s); });
  $('ocrLine').value = s.ocrLine || 'all';
  $('ocrLine').addEventListener('change', () => { s.ocrLine = $('ocrLine').value; save({ ocrLine: s.ocrLine }); });
  $('ocrDownload').addEventListener('click', () => downloadOcr(s));
  $('ocrRemove').addEventListener('click', async () => {
    const res = await ocrCall({ cmd: 'remove', script: s.ocrScript });
    if (res && res.ok) ocrStored = new Set(res.stored);
    updateOcrControls(s);
  });
  updateOcrControls(s);
  const res = await ocrCall({ cmd: 'stored' });
  if (res && res.ok) ocrStored = new Set(res.stored);
  updateOcrControls(s);
}

async function initListen(s) {
  const lang = $('listenLang');
  lang.add(new Option('Detect automatically', ''));
  for (const [code, name] of LANGUAGES) if (whisperLang(code)) lang.add(new Option(name, code));
  lang.value = s.listenLang || '';
  lang.addEventListener('change', () => { s.listenLang = lang.value; save({ listenLang: lang.value }); });
  const model = $('listenModel');
  for (const [key, label] of LISTEN_MODELS) model.add(new Option(label, key));
  model.value = s.listenModel;
  model.addEventListener('change', () => { s.listenModel = model.value; save({ listenModel: model.value }); updateListenControls(s); });
  $('listenVoiceTips').addEventListener('click', () => {
    s.voiceEngine = 'system';
    s.voiceMaxRate = Math.max(1.5, Number(s.voiceMaxRate) || 1.5);
    save({ voiceEngine: s.voiceEngine, voiceMaxRate: s.voiceMaxRate });
    for (const radio of document.querySelectorAll('input[name="voiceEngine"]')) radio.checked = radio.value === 'system';
    $('voiceMaxRate').value = s.voiceMaxRate;
    $('voiceMaxRateOut').textContent = RANGES.voiceMaxRate(s.voiceMaxRate);
    reflect(s);
    $('listenVoiceTips').textContent = 'Applied ✓';
  });
  const device = $('listenDevice');
  device.value = s.listenDevice || '';
  device.addEventListener('change', () => { s.listenDevice = device.value; save({ listenDevice: device.value }); updateListenControls(s); });
  $('openGpuSettings').addEventListener('click', () => {
    const edge = navigator.userAgent.includes(' Edg/');
    chrome.tabs.create({ url: edge ? 'edge://settings/system' : 'chrome://settings/system' });
  });
  $('listenDownload').addEventListener('click', () => downloadListen(s));
  $('listenRemove').addEventListener('click', () => removeListen(s));
  updateListenControls(s);
  const res = await listenCall({ cmd: 'stored' });
  if (res && res.ok) { listenStored = new Set(res.stored); listenGpu = !!res.webgpu; listenGpuWhy = res.gpuWhy || ''; listenGpuName = res.gpuName || ''; }
  updateListenControls(s);
}

// ---- Settings ------------------------------------------------------------------
function save(patch) {
  chrome.storage.sync.set(patch);
}

function reflect(s) {
  document.body.classList.toggle('off', !s.enabled);
  $('voiceOpts').hidden = !s.voice;
  $('listenOpts').hidden = !s.listen;
  $('ocrOpts').hidden = !s.ocr;
  $('systemBox').hidden = s.voiceEngine === 'piper';
  $('voiceVolumeNote').hidden = !(s.voiceEngine !== 'piper' && Number(s.voiceVolume) > 1 && $('voiceName').value !== GOOGLE_VOICE);
  $('piperBox').hidden = s.voiceEngine !== 'piper';
}

async function init() {
  const select = $('targetLang');
  for (const [code, name] of LANGUAGES) select.add(new Option(name, code));

  const s = await chrome.storage.sync.get(DEFAULTS);
  if (!s.targetLang) s.targetLang = resolveLang(chrome.i18n.getUILanguage()) || 'en';

  $('enabled').checked = s.enabled;
  select.value = s.targetLang;
  for (const radio of document.querySelectorAll('input[name="display"]')) {
    radio.checked = radio.value === s.display;
    radio.addEventListener('change', () => radio.checked && save({ display: radio.value }));
  }
  for (const [key, format] of Object.entries(RANGES)) {
    const input = $(key);
    input.value = s[key];
    $(key + 'Out').textContent = format(s[key]);
    input.addEventListener('input', () => {
      s[key] = Number(input.value);
      $(key + 'Out').textContent = format(input.value);
      save({ [key]: s[key] });
      if (key === 'voiceVolume') reflect(s);
    });
  }
  fillFonts(s);
  $('font').addEventListener('change', () => { s.font = $('font').value; save({ font: s.font }); });
  s.voiceNames = { ...(s.voiceNames || {}) };
  $('voiceName').addEventListener('change', () => {
    s.voiceNames[langKey(s.targetLang)] = $('voiceName').value;
    save({ voiceNames: s.voiceNames });
    reflect(s);
  });
  $('testVoice').addEventListener('click', () => testVoice(s));
  fillVoices(s);

  for (const radio of document.querySelectorAll('input[name="voiceEngine"]')) {
    radio.checked = radio.value === s.voiceEngine;
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      s.voiceEngine = radio.value;
      save({ voiceEngine: s.voiceEngine });
      reflect(s);
    });
  }
  $('piperVoice').addEventListener('change', () => { savePiperChoice(s); updatePiperControls(s); });
  $('piperSpeaker').addEventListener('change', () => savePiperChoice(s));
  $('randomSpeaker').addEventListener('click', () => {
    const v = selectedCatalogVoice();
    if (!v) return;
    $('piperSpeaker').value = 1 + Math.floor(Math.random() * v.speakers);
    savePiperChoice(s);
    testPiper(s);
  });
  $('piperDownload').addEventListener('click', () => downloadPiper(s));
  $('piperRemove').addEventListener('click', () => removePiper(s));
  $('piperTest').addEventListener('click', () => testPiper(s));
  initPiper(s);
  initListen(s);
  initOcr(s);
  for (const key of ['enabled', 'autoCC', 'voice', 'listen', 'ocr']) {
    $(key).checked = s[key];
    $(key).addEventListener('change', () => {
      s[key] = $(key).checked;
      save({ [key]: s[key] });
      reflect(s);
      refreshStatus();
    });
  }
  select.addEventListener('change', () => {
    s.targetLang = select.value;
    save({ targetLang: select.value });
    fillFonts(s);
    fillVoices(s);
    fillPiper(s);
    refreshStatus();
  });
  reflect(s);

  for (const [id, url] of [['donateLink', YTLT.LINKS.donate], ['sourceLink', YTLT.LINKS.source], ['thanksDonate', YTLT.LINKS.donate]]) {
    if (/^https:\/\//.test(url || '')) { $(id).href = url; $(id).hidden = false; }
  }
  $('thanks').hidden = !/^https:\/\//.test(YTLT.LINKS.donate || '');

  chrome.commands.getAll((commands) => {
    const cmd = commands.find((c) => c.name === 'toggle-translation');
    $('shortcut').textContent = (cmd && cmd.shortcut) || 'not set';
  });

  refreshStatus();
  setInterval(refreshStatus, 1000);
}

function setStatus(tone, text) {
  $('status').dataset.tone = tone;
  $('statusText').textContent = text;
}

function describe(st) {
  if (!st) return ['idle', 'Open a YouTube video. If the tab was already open before installing, refresh it.'];
  if (!st.enabled) return ['idle', 'Translation is off.'];
  const to = languageName(st.target);
  if (st.mode === 'track') {
    if (st.cc === false) return ['idle', 'Captions are off — press CC on the player to see translations.'];
    if (st.error) return ['warn', `Translation service problem, retrying… (${st.error})`];
    const from = languageName(st.source) || 'Captions';
    if (st.passthrough) return ['ok', `Captions are already in ${to}.`];
    let text = `${from}${st.auto ? ' (auto-generated)' : ''} → ${to} · ${st.translated}/${st.total} lines ready`;
    if (st.voice && st.voiceMissing) text += ` · No ${to} voice in Chrome, so voice-over is silent (Edge has more voices)`;
    if (st.voice && st.voiceFallback === 'not-downloaded') text += ' · Neural voice not downloaded yet, using the system voice';
    else if (st.voice && st.voiceFallback) text += ` · Neural voice problem (${st.voiceFallback}), using the system voice`;
    return ['ok', text];
  }
  if (st.mode === 'live') {
    if (st.error) return ['warn', `Translation service problem (${st.error})`];
    return ['ok', `Live mode: translating on-screen captions to ${to}.`];
  }
  if (st.mode === 'ocr' && st.ocr) {
    const o = st.ocr;
    if (o.state === 'missing') return ['warn', 'Hard-coded subtitles: download the reader below to start.'];
    if (st.error) return ['warn', `Hard-coded subtitles: ${st.error}`];
    if (o.state !== 'ready') return ['idle', 'Hard-coded subtitles: starting…'];
    let text = `Reading the hard-coded subtitles → ${to}`;
    if (o.lines) text += ` · ${o.lines} lines`;
    if (o.ms) text += ` · ${(o.ms / 1000).toFixed(2)} s per frame on ${o.device === 'webgpu' ? 'GPU' : 'CPU'}`;
    return ['ok', text];
  }
  if (st.mode === 'listen' && st.listen) {
    const l = st.listen;
    if (l.state === 'missing') return ['warn', 'Listen mode: download a speech model below to start.'];
    if (st.error) return ['warn', `Listen mode problem: ${st.error}`];
    if (l.state !== 'ready') return ['idle', 'Listen mode: starting…'];
    let text = `Listen mode: no captions, listening to the video → ${to}`;
    if (l.lines) text += ` · ${l.lines} lines`;
    if (l.ms) text += ` · ${(l.ms / 1000).toFixed(1)} s per line on ${l.device === 'webgpu' ? 'GPU' : 'CPU'}`;
    if (l.lag && l.lag.n >= 3) text += ` · captions ${(l.lag.fromLastWord / 1000).toFixed(1)} s behind`;
    if (l.lag && l.lag.voiceN >= 3) text += ` · voice ${(l.lag.voiceAfterSentence / 1000).toFixed(1)} s after each phrase ends`;
    if (l.skipped) text += ' · falling behind, try a smaller model';
    if (l.device === 'wasm' && listenGpu === false) text += ' · turn on graphics acceleration (below) for faster captions';
    return ['ok', text];
  }
  if (st.hasCaptions === false) {
    return ['warn', 'This video has no captions. Turn on Listen mode below to make them from the sound.'];
  }
  if (st.cc === false) return ['idle', 'Press CC on the player to start translating.'];
  return ['idle', 'Waiting for captions…'];
}

async function refreshStatus() {
  let st = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab) st = await chrome.tabs.sendMessage(tab.id, { type: 'ytlt:status' });
  } catch {
    st = null; // not a YouTube tab, or the content script isn't loaded there
  }
  const [tone, text] = describe(st);
  setStatus(tone, text);
}

init();
