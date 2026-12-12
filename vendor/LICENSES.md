# Third-party components

| Component | Files | License |
| --- | --- | --- |
| ONNX Runtime Web (Microsoft) | `offscreen/piper-worker.js` (part), `vendor/ort/` | MIT |
| piper-wasm (Diffusion Studio) | `offscreen/piper-worker.js` (part), `vendor/piper/` | MIT |
| espeak-ng (inside piper_phonemize.wasm/.data) | `vendor/piper/` | GPL-3.0 |
| Piper voices (downloaded at runtime from huggingface.co/rhasspy/piper-voices) | not bundled | per voice, see each MODEL_CARD |
| transformers.js (Hugging Face) | `offscreen/whisper-worker.js` (part) | Apache-2.0 |
| ONNX Runtime Web, WebGPU build (Microsoft) | `offscreen/whisper-worker.js` (part), `vendor/ort-webgpu/` | MIT |
| Whisper speech models (OpenAI; downloaded at runtime from huggingface.co/onnx-community) | not bundled | MIT |
| Silero VAD voice detector (downloaded at runtime from huggingface.co/onnx-community) | not bundled | MIT |
| PaddleOCR PP-OCRv5 models (downloaded at runtime from huggingface.co/PaddlePaddle) | not bundled | Apache-2.0 |

Because espeak-ng is GPL-3.0, this extension as a whole is released under GPL-3.0 (see LICENSE).
