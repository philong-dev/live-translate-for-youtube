// End-to-end check of Listen mode on real YouTube: loads the extension into headless Chrome
// (CDP pipe; branded Chrome ignores --load-extension), downloads a speech model, plays a video
// that has no captions and prints the captions Listen mode makes from its sound.
// Runs speech recognition on the CPU (headless Chrome has no WebGPU).
// Usage: node tools/e2e-listen.mjs [videoId|search words] [--model tiny|base|small] [--to vi] [--seconds 90]
import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const args = process.argv.slice(2);
const opt = (name, def) => { const i = args.indexOf('--' + name); return i >= 0 ? args.splice(i, 2)[1] : def; };
const model = opt('model', 'tiny');
const target = opt('to', 'vi');
const seconds = Number(opt('seconds', 90));
const listenOn = opt('listen', 'on') !== 'off';
const ocrOn = process.argv.includes('--ocr');
const voiceOn = opt('voice', 'off') === 'on';
const audioFile = opt('audio', 'speech.wav');
const fixture = args.includes('--fixture') ? (args.splice(args.indexOf('--fixture'), 1), true) : false;
const headed = args.includes('--headed') ? (args.splice(args.indexOf('--headed'), 1), true) : false;
const query = args.join(' ') || 'short story told aloud';

const chrome = ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe']
  .find(existsSync);
const proc = spawn(chrome, [
  ...(headed ? ['--window-position=-2000,0'] : ['--headless=new']), '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  `--user-data-dir=${mkdtempSync(join(tmpdir(), 'ytlt-listen-'))}`,
  '--autoplay-policy=no-user-gesture-required', '--window-size=1280,800',
  '--disable-background-media-suspend', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows', '--disable-features=MediaSessionService', '--disable-gpu-vsync', '--disable-frame-rate-limit',
  '--no-first-run', '--no-default-browser-check', '--lang=en-US', 'about:blank'
], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });

let seq = 0;
const pending = new Map();
const logs = [];
let buf = '';
proc.stdio[4].on('data', (chunk) => {
  buf += chunk.toString('utf8');
  let at;
  while ((at = buf.indexOf('\0')) >= 0) {
    const msg = JSON.parse(buf.slice(0, at));
    buf = buf.slice(at + 1);
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
    } else if (msg.method === 'Runtime.consoleAPICalled' || msg.method === 'Runtime.exceptionThrown') {
      const text = msg.params.exceptionDetails
        ? msg.params.exceptionDetails.exception?.description || msg.params.exceptionDetails.text
        : msg.params.args.map((a) => a.value ?? a.description).join(' ');
      logs.push(text);
    }
  }
});
const send = (method, params = {}, sessionId) => {
  const msg = { id: ++seq, method, params, ...(sessionId ? { sessionId } : {}) };
  proc.stdio[3].write(JSON.stringify(msg) + '\0');
  return new Promise((resolve, reject) => pending.set(msg.id, { resolve, reject, method }));
};
const evaluate = async (sessionId, expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result.value;
};
const waitFor = async (fn, what, timeout = 60000) => {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn().catch(() => null);
    if (v) return v;
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await sleep(300);
  }
};
const targets = async () => (await send('Target.getTargets')).targetInfos;
const attach = async (targetId) => {
  const s = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Runtime.enable', {}, s).catch(() => {});
  return s;
};

// --fixture: YouTube stalls playback for automated browsers, so play local speech in a page
// shaped like YouTube's player (served at /watch?v=…) and let a test copy of the extension run there.
let base = 'https://www.youtube.com';
let extPath = root;
if (fixture) {
  const page = `<!doctype html><title>fixture</title><div id="movie_player" class="html5-video-player" style="position:relative;width:854px;height:480px;background:#000">
    <video src="/media" style="width:100%;height:100%" playsinline></video></div>
    <script>document.querySelector('#movie_player').playVideo = () => document.querySelector('video').play();
      document.querySelector('#movie_player').unMute = () => {};</script>`;
  const server = createServer((req, res) => {
    if (req.url.startsWith('/media')) {
      res.writeHead(200, { 'content-type': audioFile.endsWith('.mp4') ? 'video/mp4' : 'audio/wav' });
      res.end(readFileSync(join(root, 'test', 'fixtures', audioFile)));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(page);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  base = `http://127.0.0.1:${server.address().port}`;
  extPath = mkdtempSync(join(tmpdir(), 'ytlt-ext-'));
  for (const item of ['manifest.json', 'background.js', 'content', 'popup', 'shared', 'offscreen', 'icons', 'vendor', 'help']) {
    cpSync(join(root, item), join(extPath, item), { recursive: true });
  }
  const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
  for (const cs of manifest.content_scripts) cs.matches.push('http://127.0.0.1/*');
  writeFileSync(join(extPath, 'manifest.json'), JSON.stringify(manifest, null, 2));
}

try {
  const { id: extId } = await send('Extensions.loadUnpacked', { path: extPath });
  const swT = await waitFor(async () => (await targets()).find((t) => t.type === 'service_worker' && t.url.includes(extId)), 'service worker');
  const sw = await attach(swT.targetId);
  console.log('extension loaded', extId);

  await evaluate(sw, `chrome.storage.sync.set({ listen: ${listenOn}, listenModel: '${model}', listenDevice: 'wasm', targetLang: '${target}', autoCC: true, voice: ${voiceOn}, voiceVolume: ${Number(opt('voice-volume', '1'))}, ocr: ${ocrOn}, ocrScript: 'ch', ocrLine: '${opt('ocr-line', 'all')}' })`);
  await evaluate(sw, `ensureOffscreen()`);
  const offT = (await targets()).find((t) => t.url.includes('offscreen.html'));
  const offS = offT ? await attach(offT.targetId) : null;
  globalThis.__offS = offS;
  const workers = async () => (await targets()).filter((t) => t.type === 'worker');
  setTimeout(async () => { for (const w of await workers()) await attach(w.targetId).catch(() => {}); }, 1500);
  if (ocrOn) {
    const to = Date.now();
    const r = await evaluate(sw, `toOffscreen({ cmd: 'ocr-load', script: 'ch', device: 'wasm' })`);
    console.log('subtitle reader:', JSON.stringify(r), ((Date.now() - to) / 1000).toFixed(1) + ' s');
  }
  if (process.argv.includes('--piper')) {
    const piper = { key: 'en_GB-southern_english_female-low', model: 'en/en_GB/southern_english_female/low/en_GB-southern_english_female-low.onnx',
      config: 'en/en_GB/southern_english_female/low/en_GB-southern_english_female-low.onnx.json', speakers: 1, speaker: 0 };
    const tp = Date.now();
    const r = await evaluate(sw, `toOffscreen({ cmd: 'download', voice: ${JSON.stringify(piper)} })`);
    console.log('neural voice:', r && r.ok, ((Date.now() - tp) / 1000).toFixed(1) + ' s');
    await evaluate(sw, `chrome.storage.sync.set({ voiceEngine: 'piper', piperVoices: { en: ${JSON.stringify(piper)} } })`);
  }
  const t0 = Date.now();
  const loaded = await evaluate(sw, `toOffscreen({ cmd: 'listen-load', model: '${model}', device: 'wasm' })`);
  console.log(`model ${model}: ${JSON.stringify(loaded)} in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const off = (await targets()).find((t) => t.url.includes('offscreen.html'));
  if (off) await attach(off.targetId);

  // A page to search from, then find a video without captions.
  const { targetId } = await send('Target.createTarget', { url: fixture ? base + '/watch?v=fixture0001' : 'https://www.youtube.com/' });
  const page = await attach(targetId);
  await send('Target.activateTarget', { targetId });
  await waitFor(async () => (await evaluate(page, 'location.origin + document.readyState')) === base + 'complete', 'page');
  let videoId = fixture ? 'fixture0001' : /^[\w-]{11}$/.test(query) ? query : '';
  if (!videoId) {
    videoId = await evaluate(page, `(async () => {
      const html = await (await fetch('/results?search_query=' + encodeURIComponent(${JSON.stringify(query)}) + '&sp=EgIYAQ%253D%253D')).text();
      const ids = [...new Set([...html.matchAll(/"videoId":"([\\w-]{11})"/g)].map((m) => m[1]))].slice(0, 25);
      for (const id of ids) {
        const w = await (await fetch('/watch?v=' + id)).text();
        if (!w.includes('"captionTracks"') && w.includes('"playabilityStatus":{"status":"OK"')) return id;
      }
      return '';
    })()`);
    if (!videoId) throw new Error('no captionless video found for: ' + query);
  }
  console.log('video without captions:', `${base}/watch?v=${videoId}`);
  if (!fixture) await send('Page.navigate', { url: `${base}/watch?v=${videoId}` }, page);
  await sleep(fixture ? 500 : 4000);
  const info = await waitFor(() => evaluate(page, `(() => { const v = document.querySelector('video'); const p = document.querySelector('#movie_player'); if (v && p && p.playVideo) { p.unMute(); p.playVideo(); } return v ? location.href : ''; })()`), 'video element', 30000)
    .catch(async () => { throw new Error('no video on ' + await evaluate(page, 'location.href + " | " + document.title + " | " + document.body.innerText.slice(0, 300)')); });
  console.log('playing', info);

  // --second: a second YouTube-like tab in front with its own captions/voice, paused after a few seconds,
  // to check that it doesn't stop the first tab's reading or voice.
  await evaluate(sw, `(async () => { globalThis.__ytltTab = (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0].id; })()`);
  const second = args.includes('--second');
  let page2 = null;
  if (second) {
    const t2 = await send('Target.createTarget', { url: base + '/watch?v=fixture0002' });
    page2 = await attach(t2.targetId);
    await send('Target.activateTarget', { targetId: t2.targetId });
    await waitFor(async () => (await evaluate(page2, 'document.readyState')) === 'complete', 'second page');
    await sleep(500);
    await evaluate(page2, `document.querySelector('#movie_player').playVideo()`);
    console.log('second tab playing in front; first tab hidden:', await evaluate(page, 'document.visibilityState'));
    setTimeout(() => { evaluate(page2, `document.querySelector('video').pause()`).then(() => console.log('second tab paused')).catch(() => {}); }, 9000);
  }

  const seen = new Set();
  const until = Date.now() + seconds * 1000;
  let lastStatus = '';
  while (Date.now() < until) {
    await sleep(1000);
    const st = await evaluate(sw, `(async () => {
      const tab = (await chrome.tabs.query({})).find((t) => t.id === globalThis.__ytltTab) || (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0];
      return tab ? chrome.tabs.sendMessage(tab.id, { type: 'ytlt:status' }).catch((e) => ({ err: String(e) })) : null;
    })()`);
    const view = await evaluate(page, `(() => {
      const v = document.querySelector('video');
      window.__minVol = Math.min(window.__minVol ?? 1, v ? v.volume : 1);
      const rows = [...document.querySelectorAll('.ytlt-row:not([hidden]) .ytlt-text')].map((e) => e.textContent);
      return { pr: v && v.playbackRate, ps: v && v.paused, n: document.querySelectorAll('video').length, st: (document.querySelector('#movie_player')||{}).className?.match(/(ad-showing|buffering-mode|paused-mode|playing-mode|unstarted-mode)/g)?.join(','), buf: v && v.buffered.length ? v.buffered.end(v.buffered.length - 1).toFixed(1) : '-', rs: v && v.readyState, q: v && v.getVideoPlaybackQuality ? v.getVideoPlaybackQuality().droppedVideoFrames + '/' + v.getVideoPlaybackQuality().totalVideoFrames : '', t: v ? v.currentTime.toFixed(1) : '-', paused: v ? v.paused : null, ended: v ? v.ended : false, ad: !!document.querySelector('.ad-showing'), rows };
    })()`);
    const l = st && st.listen;
    const o = st && st.ocr;
    const s = JSON.stringify({ mode: st && st.mode, ocr: o && { state: o.state, device: o.device, ms: o.ms, lines: o.lines }, state: l && l.state, device: l && l.device, threads: l && l.threads, ms: l && l.ms, lines: l && l.lines, skipped: l && l.skipped, error: st && st.error });
    if (s !== lastStatus) { console.log(`[${view.t}s] status ${s} ${st && st.err || ""}`); lastStatus = s; }
    if (Math.round((until - Date.now()) / 1000) % 15 === 0) console.log(`[${view.t}s] player ${view.st || ''} buffered ${view.buf} debug ${JSON.stringify(st && st.listen && st.listen.debug)}`);
    if (process.argv.includes('--shot') && !globalThis.__noticeShot && view.rows.length > 1 && /^(🎧|📝)/.test(view.rows[0])) {
      globalThis.__noticeShot = true;
      const { data } = await send('Page.captureScreenshot', { format: 'png', clip: { x: 0, y: 0, width: 870, height: 500, scale: 1 } }, page);
      writeFileSync(join(root, 'dist', 'overlay-notice.png'), Buffer.from(data, 'base64'));
      console.log('overlay screenshot: dist/overlay-notice.png');
    }
    if (voiceOn && globalThis.__offS) {
      const v = await evaluate(globalThis.__offS, `typeof current !== 'undefined' && current && current.audio ? (current.audio.boost || current.audio.volume) : null`).catch(() => null);
      if (v != null) globalThis.__voiceVols = [...new Set([...(globalThis.__voiceVols || []), v])];
    }
    const key = view.rows.join(' || ');
    if (key && !seen.has(key)) { seen.add(key); console.log(`[${view.t}s]  ${view.rows.join('\n         -> ')}`); }
    if (view.paused && !view.ad && !view.ended) await evaluate(page, `document.querySelector('#movie_player').playVideo()`).catch(() => {});
  }
  console.log(`\n${seen.size} caption lines shown`);
  console.log('caption delay (ms):', JSON.stringify((await evaluate(sw, `(async () => { const tab = (await chrome.tabs.query({})).find((t) => t.id === globalThis.__ytltTab) || (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0]; const st = await chrome.tabs.sendMessage(tab.id, { type: 'ytlt:status' }); return st.listen && st.listen.debug.lag; })()`))));
  if (voiceOn) console.log('voice playback volumes seen:', JSON.stringify(globalThis.__voiceVols || []));
  if (voiceOn) console.log('lowest video volume while speaking:', await evaluate(page, 'window.__minVol'), '| voice status:', JSON.stringify(await evaluate(sw, `(async () => { const tab = (await chrome.tabs.query({})).find((t) => t.id === globalThis.__ytltTab) || (await chrome.tabs.query({})).sort((a, b) => b.id - a.id)[0]; const st = await chrome.tabs.sendMessage(tab.id, { type: 'ytlt:status' }); return { missing: st.voiceMissing, fallback: st.voiceFallback, linesStartedSpeaking: st.voiceStarted, ends: st.voiceEnds }; })()`)));
  if (args.includes('--shot') || process.argv.includes('--shot')) {
    const { targetId: popId } = await send('Target.createTarget', { url: `chrome-extension://${extId}/popup/popup.html` });
    const pop = await attach(popId);
    await send('Emulation.setDeviceMetricsOverride', { width: 380, height: 1200, deviceScaleFactor: 1, mobile: false }, pop);
    await sleep(2500);
    if (process.argv.includes('--show-tip')) await evaluate(pop, `document.getElementById('gpuTip').hidden = false; true`);
    await evaluate(pop, `document.getElementById('listenOpts').scrollIntoView(); true`);
    const { data } = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true }, pop);
    const file = join(root, 'dist', 'popup-listen.png');
    writeFileSync(file, Buffer.from(data, 'base64'));
    console.log('popup screenshot:', file);
  }
} catch (e) {
  console.error('FAILED:', e.message);
  process.exitCode = 1;
} finally {
  const interesting = logs.filter((l) => !/Permissions-Policy|preload|Unrecognized feature/i.test(l));
  if (interesting.length) console.log('\nconsole:\n' + interesting.slice(-25).join('\n'));
  proc.kill();
}
