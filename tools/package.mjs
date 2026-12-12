// Builds the Chrome Web Store upload: dist/live-translate-for-youtube-<version>.zip
// Only runtime files go in (no tests, build tools or docs). No dependencies needed.
// Usage: node tools/package.mjs
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const INCLUDE = ['manifest.json', 'background.js', 'LICENSE', 'content', 'popup', 'shared', 'offscreen', 'icons', 'vendor', 'help'];

const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));

// ---- collect files -------------------------------------------------------------
const files = [];
const walk = (p) => {
  if (statSync(p).isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
  else files.push(relative(root, p).split(sep).join('/'));
};
for (const item of INCLUDE) walk(join(root, item));
files.sort();

// ---- sanity checks -------------------------------------------------------------
const referenced = [
  manifest.background.service_worker,
  manifest.action.default_popup,
  ...Object.values(manifest.icons),
  ...Object.values(manifest.action.default_icon),
  ...manifest.content_scripts.flatMap((c) => [...(c.js || []), ...(c.css || [])]),
  'offscreen/offscreen.html', 'offscreen/offscreen.js', 'offscreen/piper-worker.js', 'offscreen/whisper-worker.js', 'offscreen/ocr-worker.js',
  'help/help.html', 'help/help.js', 'help/help.css',
  'help/img/screenshot-1-dual-subtitles.webp', 'help/img/screenshot-2-settings.webp', 'help/img/screenshot-3-voice-over.webp',
  'vendor/ort/ort-wasm-simd-threaded.wasm', 'vendor/piper/piper_phonemize.wasm', 'vendor/piper/piper_phonemize.data',
  'vendor/ort-webgpu/ort-wasm-simd-threaded.asyncify.wasm'
];
const missing = referenced.filter((f) => !files.includes(f));
if (missing.length) throw new Error('Missing files: ' + missing.join(', '));
const bad = files.filter((f) => f.split('/').some((part) => part.startsWith('_') || part.startsWith('.')));
if (bad.length) throw new Error('Reserved/hidden names not allowed: ' + bad.join(', '));
for (const f of files.filter((f) => f.endsWith('.js'))) {
  const src = readFileSync(join(root, f), 'utf8');
  if (/https?:\/\/[^"'\s]*\.js\b/.test(src.replace(/\/\/.*$/gm, '')) && !/^offscreen\/(piper|whisper|ocr)-worker/.test(f)) {
    console.warn(`note: ${f} mentions a remote .js URL`);
  }
}

// ---- write zip (deflate) ---------------------------------------------------------
const local = [];
const central = [];
let offset = 0;
const dosTime = (() => {
  const d = new Date(2026, 0, 1, 0, 0, 0); // fixed timestamp -> reproducible zip
  return { time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
    date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate() };
})();
for (const name of files) {
  const data = readFileSync(join(root, name));
  const packed = deflateRawSync(data, { level: 9 });
  const useDeflate = packed.length < data.length;
  const body = useDeflate ? packed : data;
  const crc = crc32(data) >>> 0;
  const nameBuf = Buffer.from(name, 'utf8');
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(0x0800, 6); // UTF-8 names
  header.writeUInt16LE(useDeflate ? 8 : 0, 8);
  header.writeUInt16LE(dosTime.time, 10);
  header.writeUInt16LE(dosTime.date, 12);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(body.length, 18);
  header.writeUInt32LE(data.length, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  local.push(header, nameBuf, body);
  const entry = Buffer.alloc(46);
  entry.writeUInt32LE(0x02014b50, 0);
  entry.writeUInt16LE(20, 4);
  entry.writeUInt16LE(20, 6);
  entry.writeUInt16LE(0x0800, 8);
  entry.writeUInt16LE(useDeflate ? 8 : 0, 10);
  entry.writeUInt16LE(dosTime.time, 12);
  entry.writeUInt16LE(dosTime.date, 14);
  entry.writeUInt32LE(crc, 16);
  entry.writeUInt32LE(body.length, 20);
  entry.writeUInt32LE(data.length, 24);
  entry.writeUInt16LE(nameBuf.length, 28);
  entry.writeUInt32LE(offset, 42);
  central.push(entry, nameBuf);
  offset += header.length + nameBuf.length + body.length;
}
const centralBuf = Buffer.concat(central);
const end = Buffer.alloc(22);
end.writeUInt32LE(0x06054b50, 0);
end.writeUInt16LE(files.length, 8);
end.writeUInt16LE(files.length, 10);
end.writeUInt32LE(centralBuf.length, 12);
end.writeUInt32LE(offset, 16);
const zip = Buffer.concat([...local, centralBuf, end]);

const outDir = join(root, 'dist');
if (!existsSync(outDir)) mkdirSync(outDir);
const out = join(outDir, `live-translate-for-youtube-${manifest.version}.zip`);
writeFileSync(out, zip);
console.log(`${files.length} files -> ${relative(root, out)} (${(zip.length / 1e6).toFixed(1)} MB)`);
console.log('sha256', createHash('sha256').update(zip).digest('hex'));
