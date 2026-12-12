// Builds Listen mode's speech recognition into the extension:
//   offscreen/whisper-worker.js                     bundled worker (transformers.js + ONNX Runtime Web)
//   vendor/ort-webgpu/ort-wasm-simd-threaded.asyncify.wasm   ONNX Runtime WebAssembly (WebGPU-capable build)
// Usage: npm install && npm run build
import { build } from 'esbuild';
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, '..', '..');
const nm = join(here, 'node_modules');

for (const [entry, out] of [['worker.js', 'whisper-worker.js'], ['ocr-worker.js', 'ocr-worker.js']]) await build({
  entryPoints: [join(here, 'src', entry)],
  outfile: join(ext, 'offscreen', out),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome116',
  minify: true,
  // Node-only branches of transformers.js; never reached in the browser.
  external: ['fs', 'path', 'url', 'sharp', 'onnxruntime-node', 'node:*'],
  legalComments: 'none',
  logLevel: 'info',
  banner: { js: '/* Built by tools/whisper-engine (npm run build). Do not edit. Licenses: vendor/LICENSES.md */' }
});

const to = join(ext, 'vendor', 'ort-webgpu', 'ort-wasm-simd-threaded.asyncify.wasm');
mkdirSync(dirname(to), { recursive: true });
copyFileSync(join(nm, 'onnxruntime-web', 'dist', 'ort-wasm-simd-threaded.asyncify.wasm'), to);
console.log('copied', to);
