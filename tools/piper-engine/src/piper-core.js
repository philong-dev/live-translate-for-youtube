/* Piper text-to-speech core, shared by the extension's worker and the Node test.
   Text -> phoneme ids (espeak-ng compiled to WASM) -> audio (Piper VITS model in ONNX Runtime).
   Everything runs on the CPU. */

/** The phonemizer only recognises a worker by `importScripts`, which module workers lack. */
function shimImportScripts() {
  const isModuleWorker = typeof importScripts !== 'function' && typeof window === 'undefined' &&
    typeof WorkerGlobalScope !== 'undefined';
  if (!isModuleWorker) return () => {};
  globalThis.importScripts = () => { throw new Error('importScripts is not available'); };
  return () => { delete globalThis.importScripts; };
}

export function createPiper({ ort, createPhonemize, loadAssets }) {
  let assets = null;
  const getAssets = async () => (assets = assets || (await loadAssets()));

  async function phonemize(text, espeakVoice) {
    const { wasmBinary, data } = await getAssets();
    const lines = [];
    let lastError = '';
    const restore = shimImportScripts();
    let ready;
    try {
      ready = createPhonemize({
        wasmBinary,
        getPreloadedPackage: () => data,
        locateFile: (p) => p,
        print: (line) => lines.push(line),
        printErr: (line) => { lastError = line; }
      });
    } finally {
      restore();
    }
    const mod = await ready;
    try {
      mod.callMain(['-l', espeakVoice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
    } catch (e) {
      // Emscripten reports a normal exit by throwing ExitStatus(0).
      if (!(e && typeof e === 'object' && 'status' in e && e.status === 0)) throw e;
    }
    const phonemes = [];
    const defaultIds = [];
    for (const line of lines) {
      try {
        const r = JSON.parse(line);
        phonemes.push(...(r.phonemes || []));
        defaultIds.push(...(r.phoneme_ids || []));
      } catch { /* not a result line */ }
    }
    if (!phonemes.length && !defaultIds.length) throw new Error(lastError || 'Could not turn the text into phonemes');
    return { phonemes, defaultIds };
  }

  /** Same as Piper's phonemes_to_ids: ^ _ (phoneme _)* $ using the voice's own id table. */
  function phonemesToIds({ phonemes, defaultIds }, config) {
    const map = config.phoneme_id_map;
    if (!map || !map['^'] || !map['$']) return defaultIds;
    const remap = config.phoneme_map || {};
    const pad = map._ || [];
    const ids = [...map['^'], ...pad];
    for (const p of phonemes) {
      for (const q of remap[p] || [p]) {
        const id = map[q];
        if (!id) continue; // phoneme this voice doesn't know
        ids.push(...id, ...pad);
      }
    }
    ids.push(...map.$);
    return ids;
  }

  async function loadVoice(modelBuffer, config) {
    if (config.phoneme_type && config.phoneme_type !== 'espeak') {
      throw new Error(`This voice needs the "${config.phoneme_type}" phonemizer, which isn't supported yet`);
    }
    const session = await ort.InferenceSession.create(new Uint8Array(modelBuffer), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all'
    });
    return { session, config };
  }

  const int64 = (values) => BigInt64Array.from(values, (v) => BigInt(v));

  /** speed > 1 talks faster (shorter phoneme durations), without changing pitch. */
  async function synthesize(voice, text, { speaker = 0, speed = 1 } = {}) {
    const { session, config } = voice;
    const ids = phonemesToIds(await phonemize(text, (config.espeak && config.espeak.voice) || 'en-us'), config);
    const inf = config.inference || {};
    const lengthScale = (inf.length_scale ?? 1) / Math.min(3, Math.max(0.3, speed));
    const feeds = {
      input: new ort.Tensor('int64', int64(ids), [1, ids.length]),
      input_lengths: new ort.Tensor('int64', int64([ids.length]), [1]),
      scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale ?? 0.667, lengthScale, inf.noise_w ?? 0.8]), [3])
    };
    const speakers = config.num_speakers || 1;
    if (speakers > 1) {
      const sid = Math.max(0, Math.min(speakers - 1, Math.floor(speaker) || 0));
      feeds.sid = new ort.Tensor('int64', int64([sid]), [1]);
    }
    const out = await session.run(feeds);
    const tensor = out.output || out[session.outputNames[0]];
    return { pcm: new Float32Array(tensor.data), sampleRate: config.audio.sample_rate };
  }

  return { phonemize, loadVoice, synthesize };
}

/** 16-bit mono WAV from float samples. */
export function encodeWav(pcm, sampleRate) {
  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) view.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); view.setUint32(4, 36 + pcm.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true); view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  str(36, 'data'); view.setUint32(40, pcm.length * 2, true);
  for (let i = 0, p = 44; i < pcm.length; i++, p += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(p, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return view.buffer;
}
