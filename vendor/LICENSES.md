# Third-party components

| Component | Files | License |
| --- | --- | --- |
| ONNX Runtime Web (Microsoft) | `offscreen/piper-worker.js` (part), `vendor/ort/` | MIT |
| piper-wasm (Diffusion Studio) | `offscreen/piper-worker.js` (part), `vendor/piper/` | MIT |
| espeak-ng (inside piper_phonemize.wasm/.data) | `vendor/piper/` | GPL-3.0 |
| Piper voices (downloaded at runtime from huggingface.co/rhasspy/piper-voices) | not bundled | per voice, see each MODEL_CARD |

Because espeak-ng is GPL-3.0, this extension as a whole is released under GPL-3.0 (see LICENSE).
