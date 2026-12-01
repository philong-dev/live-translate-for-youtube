/* Speaker "voiceprints" (embeddings) and pitch, shared by the extension worker and Node tests.
   Audio (16 kHz mono) -> Kaldi-style 80-band log-mel features -> CAM++ speaker model (ONNX)
   -> normalized vector. Two clips of the same person give vectors pointing the same way
   (cosine similarity close to 1). Runs on the CPU. */

export const SAMPLE_RATE = 16000;
const FRAME = 400; // 25 ms
const SHIFT = 160; // 10 ms
const NFFT = 512;
const MELS = 80;

// ---- Kaldi fbank (dither 0, povey window, preemph 0.97, snip_edges, power, log) ----
const povey = Float64Array.from({ length: FRAME }, (_, n) => Math.pow(0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (FRAME - 1)), 0.85));

const melBanks = (() => {
  const mel = (f) => 1127 * Math.log(1 + f / 700);
  const lowMel = mel(20);
  const highMel = mel(SAMPLE_RATE / 2);
  const delta = (highMel - lowMel) / (MELS + 1);
  const banks = [];
  for (let m = 0; m < MELS; m++) {
    const left = lowMel + m * delta;
    const center = left + delta;
    const right = center + delta;
    const weights = [];
    for (let i = 0; i < NFFT / 2; i++) {
      const f = mel((SAMPLE_RATE * i) / NFFT);
      if (f > left && f < right) weights.push([i, f <= center ? (f - left) / (center - left) : (right - f) / (right - center)]);
    }
    banks.push(weights);
  }
  return banks;
})();

// In-place radix-2 FFT.
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) { [re[i], re[j]] = [re[j], re[i]]; [im[i], im[j]] = [im[j], im[i]]; }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
}

/** Log-mel features [frames x 80], mean-normalized over time. */
export function fbank(pcm) {
  const frames = pcm.length < FRAME ? 0 : 1 + Math.floor((pcm.length - FRAME) / SHIFT);
  const out = new Float32Array(frames * MELS);
  const re = new Float64Array(NFFT);
  const im = new Float64Array(NFFT);
  for (let t = 0; t < frames; t++) {
    const off = t * SHIFT;
    let mean = 0;
    for (let i = 0; i < FRAME; i++) mean += pcm[off + i];
    mean /= FRAME;
    re.fill(0); im.fill(0);
    for (let i = 0; i < FRAME; i++) re[i] = (pcm[off + i] - mean) * 32768;
    for (let i = FRAME - 1; i > 0; i--) re[i] -= 0.97 * re[i - 1];
    re[0] -= 0.97 * re[0];
    for (let i = 0; i < FRAME; i++) re[i] *= povey[i];
    fft(re, im);
    for (let m = 0; m < MELS; m++) {
      let e = 0;
      for (const [i, w] of melBanks[m]) e += w * (re[i] * re[i] + im[i] * im[i]);
      out[t * MELS + m] = Math.log(Math.max(e, 1.1920929e-7));
    }
  }
  for (let m = 0; m < MELS; m++) {
    let mean = 0;
    for (let t = 0; t < frames; t++) mean += out[t * MELS + m];
    mean /= frames || 1;
    for (let t = 0; t < frames; t++) out[t * MELS + m] -= mean;
  }
  return { data: out, frames };
}

/** Speaker embedding (unit length) for 16 kHz mono audio, or null if too short. */
export async function embed(ort, session, pcm) {
  const { data, frames } = fbank(pcm);
  if (frames < 50) return null; // < 0.5 s
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', data, [1, frames, MELS]) });
  const v = new Float32Array(out[session.outputNames[0]].data);
  let norm = 0;
  for (const x of v) norm += x * x;
  norm = Math.sqrt(norm) || 1;
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export function cosine(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Root-mean-square level. */
export function rms(pcm) {
  let s = 0;
  for (const x of pcm) s += x * x;
  return Math.sqrt(s / (pcm.length || 1));
}

/** Median speaking pitch in Hz (autocorrelation), or 0 if no voiced speech found. */
export function pitch(pcm, sampleRate = SAMPLE_RATE) {
  const win = Math.round(sampleRate * 0.04);
  const hop = Math.round(sampleRate * 0.02);
  const minLag = Math.floor(sampleRate / 400);
  const maxLag = Math.ceil(sampleRate / 60);
  const level = rms(pcm);
  const found = [];
  for (let off = 0; off + win + maxLag < pcm.length; off += hop) {
    let e0 = 0;
    for (let i = 0; i < win; i++) e0 += pcm[off + i] * pcm[off + i];
    if (Math.sqrt(e0 / win) < level * 0.5) continue; // quiet frame
    let best = 0;
    let bestLag = 0;
    for (let lag = minLag; lag <= maxLag; lag++) {
      let c = 0;
      let e1 = 0;
      for (let i = 0; i < win; i++) {
        c += pcm[off + i] * pcm[off + i + lag];
        e1 += pcm[off + i + lag] * pcm[off + i + lag];
      }
      const r = c / Math.sqrt(e0 * e1 || 1);
      if (r > best) { best = r; bestLag = lag; }
    }
    if (best > 0.6) found.push(sampleRate / bestLag);
  }
  if (found.length < 3) return 0;
  found.sort((a, b) => a - b);
  return found[found.length >> 1];
}

/** Linear-interpolation resampler (good enough for speaker features). */
export function resample(pcm, from, to = SAMPLE_RATE) {
  if (from === to) return pcm;
  const out = new Float32Array(Math.floor((pcm.length * to) / from));
  const step = from / to;
  for (let i = 0; i < out.length; i++) {
    const x = i * step;
    const j = Math.floor(x);
    const f = x - j;
    out[i] = (pcm[j] || 0) * (1 - f) + (pcm[j + 1] || 0) * f;
  }
  return out;
}
