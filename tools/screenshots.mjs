// Renders the Chrome Web Store images into store-assets/ with headless Chrome:
//   4 screenshots (1280x800) + small promo tile (440x280).
// The popup in the images is the real popup (popup/*) running on sample data, and the subtitles
// use the real overlay styles (content/overlay.css). Usage: node tools/screenshots.mjs
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'store-assets');
const work = join(tmpdir(), 'ytlt-store-shots');

const CHROME = [
  process.env.CHROME_PATH,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
].find((p) => p && existsSync(p));
if (!CHROME) throw new Error('Chrome not found; set CHROME_PATH');

// ---- workspace: copies of the real popup, settings, icons and overlay styles ----------
rmSync(work, { recursive: true, force: true });
for (const dir of ['popup', 'shared', 'icons']) cpSync(join(root, dir), join(work, dir), { recursive: true });
mkdirSync(join(work, 'content'), { recursive: true });
cpSync(join(root, 'content', 'overlay.css'), join(work, 'content', 'overlay.css'));
cpSync(join(root, 'tools', 'screenshots'), join(work, 'shots'), { recursive: true });

// ---- popup variants (real popup + stubbed chrome.* APIs) ------------------------------
const popupHtml = readFileSync(join(root, 'popup', 'popup.html'), 'utf8');
const sampleVoices = [
  ['libritts_r', 'United States', 'medium', 904, 79e6],
  ['vctk', 'Great Britain', 'medium', 109, 77e6],
  ['cori', 'Great Britain', 'high', 1, 114e6],
  ['amy', 'United States', 'medium', 1, 63e6],
  ['ryan', 'United States', 'high', 1, 120e6],
  ['lessac', 'United States', 'medium', 1, 63e6]
].map(([name, country, quality, speakers, size]) => {
  const key = `en_${country === 'Great Britain' ? 'GB' : 'US'}-${name}-${quality}`;
  return { key, name, family: 'en', country, quality, speakers, size, model: `${key}.onnx`, config: `${key}.onnx.json` };
});

function popupVariant(file, { settings, status, stored = [] }) {
  const stub = `<script>
    window.chrome = {
      storage: {
        sync: { get: async (d) => ({ ...d, ...${JSON.stringify(settings)} }), set: async () => {} },
        local: { get: async () => ({ piperCatalog: { at: Date.now(), voices: ${JSON.stringify(sampleVoices)} } }), set: async () => {} }
      },
      i18n: { getUILanguage: () => 'en-US' },
      tts: { getVoices: (cb) => cb([{ voiceName: 'Google español', lang: 'es-ES', remote: true }, { voiceName: 'Microsoft Helena', lang: 'es-ES' }, { voiceName: 'Google US English', lang: 'en-US', remote: true }]), stop() {} },
      commands: { getAll: (cb) => cb([{ name: 'toggle-translation', shortcut: 'Alt+T' }]) },
      runtime: { onMessage: { addListener() {} }, sendMessage: async () => ({ ok: true, stored: ${JSON.stringify(stored)} }) },
      tabs: { query: async () => [{ id: 1 }], sendMessage: async () => (${JSON.stringify(status)}) }
    };
    document.documentElement.style.background = '#1b1b21';
  </script>`;
  // Force the dark theme for the images regardless of the PC's setting, and skip animations
  // (headless screenshots can catch the on/off switch mid-slide).
  const dark = '<style>*,*::after{transition:none!important}:root{--bg:#1b1b21;--surface:#26262e;--text:#f1f1f4;--muted:#a3a3b0;--border:#34343e;--accent:#8b80ff;--accent-soft:#2e2a52;--ok:#4ade80;--warn:#fbbf24;--idle:#80808c;color-scheme:dark}</style>';
  const html = popupHtml
    .replace('</head>', `${dark}</head>`)
    .replace('<script src="../shared/config.js"></script>', `${stub}\n  <script src="../shared/config.js"></script>`);
  writeFileSync(join(work, 'popup', file), html);
}

const statusEs = { enabled: true, target: 'es', mode: 'track', source: 'en', auto: true, total: 312, translated: 120, cc: true, voice: true };
popupVariant('v-settings.html', {
  settings: { targetLang: 'es', voice: true, voiceEngine: 'system', voiceNames: { es: 'Google español' } },
  status: statusEs
});
popupVariant('v-neural.html', {
  settings: { targetLang: 'en', voice: true, voiceEngine: 'piper', display: 'translation',
    piperVoices: { en: { ...sampleVoices[0], speaker: 241 } } },
  status: { ...statusEs, target: 'en', source: 'ja', translated: 205 },
  stored: [sampleVoices[0].key]
});

// ---- scenes ---------------------------------------------------------------------------
const overlay = (orig, trans) => `
  <div class="ytlt-overlay ytlt-visible">
    ${orig ? `<div class="ytlt-row ytlt-orig"><span class="ytlt-text">${orig}</span></div>` : ''}
    <div class="ytlt-row ytlt-trans"><span class="ytlt-text">${trans}</span></div>
  </div>`;
const player = (cls, orig, trans, time = '7:42 / 18:20') => `
  <div class="player ${cls}">
    <img class="frame" src="frame.svg" alt="">
    ${overlay(orig, trans)}
    <div class="bar"><i></i></div>
    <div class="controls"><span class="play"></span><span>${time}</span><span class="cc">CC</span></div>
  </div>`;
const page = (body, extraCss = '') => `<!doctype html><html><head><meta charset="utf-8">
  <link rel="stylesheet" href="../content/overlay.css"><link rel="stylesheet" href="scenes.css">
  <style>${extraCss}</style></head><body>${body}</body></html>`;
const brand = '<div class="brand"><img src="../icons/icon128.png" alt="">Live Translate for YouTube</div>';

const scenes = {
  'screenshot-1-dual-subtitles': page(`
    <div class="copy">${brand}
      <h1>Watch any video <em>in your language</em></h1>
      <p>Captions are translated as you watch, perfectly in sync.</p>
      <ul><li>Original + translation together</li><li>Whole sentences, not fragments</li><li>Works in fullscreen</li></ul>
    </div>
    ${player('', 'The journey matters more than the destination.', 'El viaje importa más que el destino.')}`),

  'screenshot-2-settings': page(`
    <div class="copy">${brand}
      <h1>Set up in <em>seconds</em></h1>
      <p>Pick your language once. It works on every video with captions, even auto-generated ones.</p>
      <ul><li>Dual or translation-only subtitles</li><li>Text size and position</li><li>Shortcut: Alt+T</li></ul>
    </div>
    <div class="stage">${player('small', 'So today I want to show you something.', 'Hoy quiero mostrarles algo.')}
      <iframe class="popup" src="../popup/v-settings.html"></iframe></div>`),

  'screenshot-3-voice-over': page(`
    <div class="copy">${brand}
      <h1>Hear it read aloud, <em>offline</em></h1>
      <p>Optional voice-over reads each translated line while the video plays more quietly underneath.</p>
      <ul><li>190 natural neural voices</li><li>Generated on your computer</li><li>Some voices have hundreds of speakers</li></ul>
    </div>
    <div class="stage">${player('small', '', 'The weather will be beautiful tomorrow.', '2:15 / 9:48')}
      <iframe class="popup tall" src="../popup/v-neural.html"></iframe></div>`),

  'screenshot-4-languages': page(`
    <div class="copy">${brand}
      <h1><em>130+</em> languages</h1>
      <p>From English and Spanish to Hindi, Vietnamese, Arabic and Japanese.</p>
      <div class="langs">${['English', 'Español', 'Français', 'Deutsch', 'Português', 'Tiếng Việt', 'हिन्दी', 'বাংলা', 'العربية', '中文', '日本語', 'Русский', 'Türkçe', 'Bahasa']
        .map((l) => `<span>${l}</span>`).join('')}</div>
    </div>
    ${player('', 'Learning a new language opens new worlds.', '新しい言語を学ぶと、新しい世界が開けます。', '12:03 / 25:40')}`),

  'promo-small-440x280': page(`
    <div class="tile"><img src="../icons/icon128.png" alt="">
      <div><strong>Live Translate</strong><span>for YouTube</span><em>Dual subtitles · 130+ languages</em></div></div>`,
  `body{width:440px;height:280px;padding:0 30px;justify-content:center}
   .tile{display:flex;align-items:center;gap:20px}.tile img{width:96px;height:96px}
   .tile strong{display:block;font-size:30px;line-height:1.1}.tile span{display:block;font-size:20px;color:var(--muted);margin-bottom:10px}
   .tile em{font-style:normal;font-size:15px;color:var(--accent)}`)
};

// ---- render -----------------------------------------------------------------------------
mkdirSync(out, { recursive: true });
const profile = join(work, 'chrome-profile');
for (const [name, html] of Object.entries(scenes)) {
  const file = join(work, 'shots', `${name}.html`);
  writeFileSync(file, html);
  const [w, h] = name.startsWith('promo') ? [440, 280] : [1280, 800];
  // Store images as PNG; the in-extension help page uses small WebP copies of the screenshots.
  const targets = [join(out, `${name}.png`)];
  if (/^screenshot-[123]-/.test(name)) targets.push(join(root, 'help', 'img', `${name}.webp`));
  for (const target of targets) {
    mkdirSync(dirname(target), { recursive: true });
    execFileSync(CHROME, [
      '--headless=new', '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=1',
      '--allow-file-access-from-files', `--user-data-dir=${profile}`, '--no-first-run',
      `--window-size=${w},${h}`, '--virtual-time-budget=5000', `--screenshot=${target}`,
      pathToFileURL(file).href
    ], { stdio: 'pipe' });
    console.log('rendered', target.slice(root.length + 1).split('\\').join('/'));
  }
}
rmSync(work, { recursive: true, force: true });
