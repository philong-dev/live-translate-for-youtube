// Loads background.js with a stubbed `chrome` and exercises the translate message
// against the real Google endpoint. Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');

function loadBackground(voices = [], spoken = [], offscreen = null) {
  const listeners = {};
  const on = (name) => ({ addListener: (fn) => { listeners[name] = fn; } });
  const contexts = [];
  const chrome = {
    runtime: {
      id: 'test-ext', onInstalled: on('installed'), onMessage: on('message'),
      getContexts: async () => contexts,
      sendMessage: async (msg) => (offscreen ? offscreen(msg) : undefined)
    },
    offscreen: { createDocument: async () => { contexts.push({ contextType: 'OFFSCREEN_DOCUMENT' }); } },
    commands: { onCommand: on('command') },
    storage: { sync: { get: async () => ({}), set: async () => {} } },
    i18n: { getUILanguage: () => 'de-DE' },
    tts: { getVoices: (cb) => cb(voices), speak: (text, opts) => spoken.push({ text, ...opts }), stop: () => {} },
    tabs: {
      sendMessage: async (...args) => { (chrome.tabs.sent ||= []).push(args); },
      create: (opts) => { (chrome.tabs.created ||= []).push(opts.url); }
    }
  };
  chrome.runtime.getURL = (p) => 'chrome-extension://test-ext/' + p;
  const ctx = vm.createContext({ chrome, fetch, URLSearchParams, console, setTimeout, clearTimeout });
  ctx.self = ctx;
  ctx.globalThis = ctx;
  ctx.importScripts = (file) => vm.runInContext(fs.readFileSync(path.join(root, file), 'utf8'), ctx);
  vm.runInContext(fs.readFileSync(path.join(root, 'background.js'), 'utf8'), ctx);
  const send = (msg, sender = {}) => new Promise((resolve) => {
    const keepOpen = listeners.message(msg, { id: 'test-ext', ...sender }, resolve);
    if (keepOpen !== true) resolve(undefined);
  });
  return { send, chrome, listeners };
}

test('the help page opens once on first install, not on updates', async () => {
  const { chrome, listeners } = loadBackground();
  await listeners.installed({ reason: 'update' });
  assert.equal((chrome.tabs.created || []).length, 0);
  await listeners.installed({ reason: 'install' });
  assert.deepEqual(chrome.tabs.created, ['chrome-extension://test-ext/help/help.html?welcome=1']);
});

const PIPER = { key: 'en_GB-vctk-medium', model: 'en/en_GB/vctk/medium/en_GB-vctk-medium.onnx',
  config: 'en/en_GB/vctk/medium/en_GB-vctk-medium.onnx.json', speaker: 12 };

test('neural voice lines go to the offscreen engine with speed split into base + extra', async () => {
  const toOffscreen = [];
  const { send } = loadBackground([], [], (msg) => { toOffscreen.push(msg); return { ok: true }; });
  const res = await send({ type: 'ytlt:speak', id: 7, text: 'hello', lang: 'en', rate: 1.5, baseRate: 1, piper: PIPER, enqueue: true },
    { tab: { id: 42 }, frameId: 3 });
  assert.deepEqual({ ...res }, { ok: true, engine: 'piper' });
  const item = toOffscreen[0].item;
  assert.equal(toOffscreen[0].target, 'offscreen');
  assert.equal(toOffscreen[0].cmd, 'speak');
  assert.equal(item.speaker, 12);
  assert.equal(item.extraSpeed, 1.5);
  assert.equal(item.enqueue, true);
  assert.equal(item.tabId, 42);
  assert.equal(item.frameId, 3);
});

test('a neural voice that is not downloaded falls back to a system voice', async () => {
  const spoken = [];
  const { send } = loadBackground([{ voiceName: 'Google US English', lang: 'en-US' }], spoken,
    () => ({ ok: false, error: 'not-downloaded' }));
  const res = await send({ type: 'ytlt:speak', id: 8, text: 'hello', lang: 'en', rate: 1, piper: PIPER });
  assert.equal(res.ok, true);
  assert.equal(res.fallback, 'not-downloaded');
  assert.equal(spoken[0].voiceName, 'Google US English');
});

test('no system voice: Google online voice is used where it exists, else "no-voice"', async () => {
  const toOffscreen = [];
  const { send } = loadBackground([{ voiceName: 'Google US English', lang: 'en-US' }], [],
    (msg) => { toOffscreen.push(msg); return { ok: true }; });
  const am = await send({ type: 'ytlt:speak', id: 1, text: 'ሰላም', lang: 'am', rate: 1.3 }, { tab: { id: 5 }, frameId: 0 });
  assert.deepEqual({ ...am }, { ok: true, engine: 'google' });
  const item = toOffscreen.find((m) => m.cmd === 'speak').item;
  assert.equal(item.engine, 'google');
  assert.equal(item.lang, 'am');
  assert.equal(item.extraSpeed, 1.3);
  assert.equal(item.tabId, 5);
  const zu = await send({ type: 'ytlt:speak', id: 2, text: 'Sawubona', lang: 'zu', rate: 1 });
  assert.deepEqual({ ...zu }, { ok: false, error: 'no-voice' });
});

test('choosing the Google voice skips system voices', async () => {
  const spoken = [];
  const toOffscreen = [];
  const { send } = loadBackground([{ voiceName: 'Google US English', lang: 'en-US' }], spoken,
    (msg) => { toOffscreen.push(msg); return { ok: true }; });
  const res = await send({ type: 'ytlt:speak', id: 3, text: 'hello', lang: 'en', rate: 1, voiceName: '__google__' });
  assert.equal(res.engine, 'google');
  assert.equal(spoken.length, 0);
  // ...while the default still uses the system voice
  const sys = await send({ type: 'ytlt:speak', id: 4, text: 'hello', lang: 'en', rate: 1 });
  assert.equal(sys.ok, true);
  assert.equal(spoken.length, 1);
});

test('engine "finished" events are forwarded to the right tab and frame', async () => {
  const { send, chrome } = loadBackground();
  await send({ type: 'ytlt:piperEvent', id: 9, tabId: 42, frameId: 3, reason: 'end' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(JSON.parse(JSON.stringify(chrome.tabs.sent[0])), [42, { type: 'ytlt:ttsDone', id: 9, reason: 'end' }, { frameId: 3 }]);
});

test('popup voice management is validated before reaching the engine', async () => {
  const { send } = loadBackground([], [], (msg) => ({ ok: true, stored: [], echo: msg.cmd }));
  assert.equal((await send({ type: 'ytlt:piper', cmd: 'download', voice: { key: 'x' } })).ok, false);
  assert.equal((await send({ type: 'ytlt:piper', cmd: 'format-disk' })).ok, false);
  assert.equal((await send({ type: 'ytlt:piper', cmd: 'stored' })).echo, 'stored');
});

test('translates a batch of lines, one result per line', async () => {
  const { send } = loadBackground();
  const texts = ['good morning', 'see you later', 'Tom & Jerry say 5 < 6'];
  const res = await send({ type: 'ytlt:translate', texts, target: 'de' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.translations.length, 3);
  assert.match(res.translations[0], /morgen/i);
  assert.equal(res.detected, 'en');
  // second call is served from cache
  const again = await send({ type: 'ytlt:translate', texts: texts.slice(0, 1), target: 'de' });
  assert.equal(again.translations[0], res.translations[0]);
});

test('single line and non-Latin target', async () => {
  const { send } = loadBackground();
  const res = await send({ type: 'ytlt:translate', texts: ['the weather is nice today'], target: 'vi' });
  assert.equal(res.ok, true, res.error);
  assert.equal(res.translations.length, 1);
  assert.ok(res.translations[0].length > 5);
});

test('voice-over uses the chosen voice, else the best match, and passes enqueue', async () => {
  const voices = [
    { voiceName: 'Microsoft David', lang: 'en-US' },
    { voiceName: 'Google UK English Female', lang: 'en-GB' },
    { voiceName: 'Google US English', lang: 'en-US' },
    { voiceName: 'Google Deutsch', lang: 'de-DE' }
  ];
  const spoken = [];
  const { send } = loadBackground(voices, spoken);
  let res = await send({ type: 'ytlt:speak', id: 1, text: 'hi', lang: 'en', rate: 1, voiceName: 'Google UK English Female', enqueue: true });
  assert.equal(res.voice, 'Google UK English Female');
  assert.equal(spoken[0].enqueue, true);
  res = await send({ type: 'ytlt:speak', id: 2, text: 'hi', lang: 'en', rate: 1, voiceName: 'Removed Voice' });
  assert.equal(res.voice, 'Google UK English Female'); // first Google English voice (score tie → first)
  assert.equal(spoken[1].enqueue, false);
  res = await send({ type: 'ytlt:speak', id: 3, text: 'hallo', lang: 'de', rate: 9 });
  assert.equal(res.voice, 'Google Deutsch');
  assert.equal(spoken[2].rate, 2); // clamped
});

test('voice-over reports a missing voice instead of failing', async () => {
  const { send } = loadBackground();
  // Zulu: no system voice and no Google voice
  const res = await send({ type: 'ytlt:speak', id: 1, text: 'Sawubona', lang: 'zu', rate: 1 });
  assert.deepEqual({ ...res }, { ok: false, error: 'no-voice' });
});

test('voice lines go out in order even while the voices are still loading', async () => {
  const spoken = [];
  const { send } = loadBackground([{ voiceName: 'Google US English', lang: 'en-US' }], spoken);
  await Promise.all([
    send({ type: 'ytlt:speak', id: 1, text: 'first', lang: 'en', rate: 1 }),
    send({ type: 'ytlt:speak', id: 2, text: 'second', lang: 'en', rate: 1, enqueue: true }),
    send({ type: 'ytlt:speak', id: 3, text: 'third', lang: 'en', rate: 1, enqueue: true })
  ]);
  assert.deepEqual(spoken.map((x) => x.text), ['first', 'second', 'third']);
  // a pause also drops the lines that have not gone out yet
  const late = send({ type: 'ytlt:speak', id: 4, text: 'late', lang: 'en', rate: 1 });
  await send({ type: 'ytlt:stopSpeak' });
  assert.equal((await late).error, 'stopped');
  assert.equal(spoken.length, 3);
});
