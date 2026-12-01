/* Popup: edit settings (saved to chrome.storage.sync, applied live) and show tab status. */
const { DEFAULTS, LANGUAGES, resolveLang, languageName, langKey, voiceScore } = YTLT;
const $ = (id) => document.getElementById(id);

const RANGES = {
  fontScale: (v) => Math.round(v * 100) + '%',
  position: (v) => Math.round(v) + '%',
  voiceDuck: (v) => Math.round(v * 100) + '%',
  voiceRate: (v) => Number(v).toFixed(2) + '×',
  voiceMaxRate: (v) => Number(v).toFixed(2) + '×'
};

// ---- Voice picker ----------------------------------------------------------
const getVoices = () => new Promise((resolve) => chrome.tts.getVoices((v) => resolve(v || [])));

async function fillVoices(s) {
  const select = $('voiceName');
  const matching = (await getVoices())
    .map((v) => ({ v, score: voiceScore(v, s.targetLang) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.v.voiceName.localeCompare(b.v.voiceName));
  select.textContent = '';
  if (!matching.length) {
    select.add(new Option(`No ${languageName(s.targetLang)} voice installed`, ''));
    select.disabled = true;
    $('testVoice').disabled = true;
    return;
  }
  select.disabled = false;
  $('testVoice').disabled = false;
  select.add(new Option('Automatic (best match)', ''));
  for (const { v } of matching) {
    const where = v.remote ? 'online' : 'on this PC';
    select.add(new Option(`${v.voiceName} · ${v.lang} · ${where}`, v.voiceName));
  }
  const chosen = (s.voiceNames || {})[langKey(s.targetLang)] || '';
  select.value = matching.some(({ v }) => v.voiceName === chosen) ? chosen : '';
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
    type: 'ytlt:speak', id: 0, text, lang: s.targetLang, rate: s.voiceRate, voiceName: $('voiceName').value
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

function voicesFor(lang) {
  const key = langKey(lang);
  return catalog
    .filter((v) => langKey(v.family) === key)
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
    select.add(new Option(`No neural voices for ${languageName(s.targetLang)} yet`, ''));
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
    rate: s.voiceRate, baseRate: s.voiceRate, piper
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
  const [voices, stored] = await Promise.all([loadCatalog(), piperCall({ cmd: 'stored' })]);
  catalog = voices;
  storedVoices = new Set((stored && stored.stored) || []);
  fillPiper(s);
}

// ---- Settings ------------------------------------------------------------------
function save(patch) {
  chrome.storage.sync.set(patch);
}

function reflect(s) {
  document.body.classList.toggle('off', !s.enabled);
  $('voiceOpts').hidden = !s.voice;
  $('systemBox').hidden = s.voiceEngine === 'piper';
  $('piperBox').hidden = s.voiceEngine !== 'piper';
  $('peopleBox').hidden = !s.multiVoice;
  settingsRef = s;
}

// ---- People detected in the current video ------------------------------------------
let settingsRef = null;
let peopleShown = '';
let activeTabId = null;

function renderPeople(st) {
  const s = settingsRef;
  if (!s || !s.multiVoice) return;
  const chosen = chosenPiper(s);
  const list = (st && st.people) || [];
  let note;
  if (!st || !st.multiVoice) note = 'Starts when voice-over is reading a video with captions.';
  else if (st.peopleError) note = `Can’t listen to this video: ${st.peopleError}`;
  else if (!list.length) note = 'Listening… people appear here as they speak.';
  else note = `${list.length} ${list.length === 1 ? 'person' : 'people'} so far. 🎲 gives someone a different voice.`;
  if (s.voiceEngine === 'piper' && chosen && !(chosen.speakers > 1)) {
    note += ' Tip: choose a neural voice with many speakers (e.g. Libritts_r) so each person sounds different.';
  }
  const key = note + JSON.stringify(list);
  if (key === peopleShown) return;
  peopleShown = key;
  $('peopleNote').textContent = note;
  const ul = $('peopleList');
  ul.textContent = '';
  for (const p of list) {
    const li = document.createElement('li');
    const who = document.createElement('span');
    who.className = 'who';
    who.textContent = `Person ${p.id + 1} · ${p.pitch} voice`;
    const small = document.createElement('small');
    small.textContent = `${p.lines} ${p.lines === 1 ? 'line' : 'lines'} · reads as ${p.voice}`;
    who.appendChild(small);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.textContent = '🎲 Other voice';
    btn.addEventListener('click', async () => {
      if (activeTabId == null) return;
      const next = await chrome.tabs.sendMessage(activeTabId, { type: 'ytlt:reroll', id: p.id }).catch(() => null);
      if (next) renderPeople(next);
    });
    li.append(who, btn);
    ul.appendChild(li);
  }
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
    });
  }
  s.voiceNames = { ...(s.voiceNames || {}) };
  $('voiceName').addEventListener('change', () => {
    s.voiceNames[langKey(s.targetLang)] = $('voiceName').value;
    save({ voiceNames: s.voiceNames });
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
  for (const key of ['enabled', 'autoCC', 'voice', 'multiVoice']) {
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
    fillVoices(s);
    fillPiper(s);
    refreshStatus();
  });
  reflect(s);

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
    if (st.voice && st.voiceMissing) text += ` · No ${to} voice installed for voice-over`;
    if (st.voice && st.voiceFallback === 'not-downloaded') text += ' · Neural voice not downloaded yet, using the system voice';
    else if (st.voice && st.voiceFallback) text += ` · Neural voice problem (${st.voiceFallback}), using the system voice`;
    return ['ok', text];
  }
  if (st.mode === 'live') {
    if (st.error) return ['warn', `Translation service problem (${st.error})`];
    return ['ok', `Live mode: translating on-screen captions to ${to}.`];
  }
  if (st.hasCaptions === false) return ['warn', 'This video has no captions, so there is nothing to translate.'];
  if (st.cc === false) return ['idle', 'Press CC on the player to start translating.'];
  return ['idle', 'Waiting for captions…'];
}

async function refreshStatus() {
  let st = null;
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab ? tab.id : null;
    if (tab) st = await chrome.tabs.sendMessage(tab.id, { type: 'ytlt:status' });
  } catch {
    st = null; // not a YouTube tab, or the content script isn't loaded there
  }
  const [tone, text] = describe(st);
  setStatus(tone, text);
  renderPeople(st);
}

init();
