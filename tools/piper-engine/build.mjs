// Builds the voice engine into the extension:
//   offscreen/piper-worker.js         bundled worker (ONNX Runtime + phonemizer glue + engine)
//   vendor/ort/*.wasm                 ONNX Runtime WebAssembly
//   vendor/piper/piper_phonemize.*    espeak-ng phonemizer + its language data
// Usage: npm install && npm run build
import { build } from 'esbuild';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const ext = join(here, '..', '..');
const nm = join(here, 'node_modules');

await build({
  entryPoints: [join(here, 'src', 'worker.js')],
  outfile: join(ext, 'offscreen', 'piper-worker.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome116',
  minify: true,
  // The phonemizer's Node-only branches require these; they never run in the browser.
  external: ['fs', 'path', 'crypto', 'url', 'worker_threads', 'module'],
  legalComments: 'none',
  logLevel: 'info',
  banner: { js: '/* Built by tools/piper-engine (npm run build). Do not edit. Licenses: vendor/LICENSES.md */' }
});

const copies = [
  ['onnxruntime-web/dist/ort-wasm-simd-threaded.wasm', 'vendor/ort/ort-wasm-simd-threaded.wasm'],
  ['@diffusionstudio/piper-wasm/build/piper_phonemize.wasm', 'vendor/piper/piper_phonemize.wasm'],
  ['@diffusionstudio/piper-wasm/build/piper_phonemize.data', 'vendor/piper/piper_phonemize.data']
];
for (const [from, to] of copies) {
  mkdirSync(dirname(join(ext, to)), { recursive: true });
  copyFileSync(join(nm, from), join(ext, to));
  console.log('copied', to);
}

writeFileSync(join(ext, 'vendor', 'LICENSES.md'), `# Third-party components

| Component | Files | License |
| --- | --- | --- |
| ONNX Runtime Web (Microsoft) | \`offscreen/piper-worker.js\` (part), \`vendor/ort/\` | MIT |
| piper-wasm (Diffusion Studio) | \`offscreen/piper-worker.js\` (part), \`vendor/piper/\` | MIT |
| espeak-ng (inside piper_phonemize.wasm/.data) | \`vendor/piper/\` | GPL-3.0 |
| Piper voices (downloaded at runtime from huggingface.co/rhasspy/piper-voices) | not bundled | per voice, see each MODEL_CARD |
| transformers.js (Hugging Face) | \`offscreen/whisper-worker.js\` (part) | Apache-2.0 |
| ONNX Runtime Web, WebGPU build (Microsoft) | \`offscreen/whisper-worker.js\` (part), \`vendor/ort-webgpu/\` | MIT |
| Whisper speech models (OpenAI; downloaded at runtime from huggingface.co/onnx-community) | not bundled | MIT |
| Silero VAD voice detector (downloaded at runtime from huggingface.co/onnx-community) | not bundled | MIT |
| PaddleOCR PP-OCRv5 models (downloaded at runtime from huggingface.co/PaddlePaddle) | not bundled | Apache-2.0 |

Because espeak-ng is GPL-3.0, this extension as a whole is released under GPL-3.0 (see LICENSE).
`);
console.log('done');
