// Writes test/fixtures/music-then-speech.wav: 10 s of synthetic music (chords, melody, drums),
// then the speech from speech.wav, at 16 kHz. Listen mode should make no lines from the music.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');
const R = 16000;
const wav = readFileSync(join(dir, 'speech.wav'));
const srcRate = wav.readUInt32LE(24);
const data = wav.subarray(wav.indexOf('data') + 8);
const src = new Int16Array(data.buffer, data.byteOffset, data.length >> 1);
const speechLen = Math.floor((src.length * R) / srcRate);
const out = new Int16Array(R * 10 + speechLen);
const chords = [[220, 277, 330], [196, 247, 294], [175, 220, 262], [196, 247, 294]];
for (let i = 0; i < R * 10; i++) {
  const t = i / R;
  let v = 0;
  for (const f of chords[Math.floor(t / 2) % 4]) for (let h = 1; h <= 4; h++) v += Math.sin(2 * Math.PI * f * h * t) / (h * 6);
  const mel = 440 * 2 ** ([0, 2, 4, 7, 9, 7, 4, 2][Math.floor(t * 2) % 8] / 12);
  v += (0.25 * Math.sin(2 * Math.PI * mel * t + 3 * Math.sin(2 * Math.PI * 5.5 * t)) * (1 + Math.sin(2 * Math.PI * 2 * t))) / 2;
  const beat = (t * 2) % 1;
  if (beat < 0.05) v += (Math.random() - 0.5) * 0.8 * (1 - beat / 0.05);
  out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 0.3 * 32767)));
}
for (let i = 0; i < speechLen; i++) out[R * 10 + i] = src[Math.floor((i * srcRate) / R)];
const head = Buffer.alloc(44);
head.write('RIFF', 0); head.writeUInt32LE(36 + out.length * 2, 4); head.write('WAVE', 8);
head.write('fmt ', 12); head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22);
head.writeUInt32LE(R, 24); head.writeUInt32LE(R * 2, 28); head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34);
head.write('data', 36); head.writeUInt32LE(out.length * 2, 40);
writeFileSync(join(dir, 'music-then-speech.wav'), Buffer.concat([head, Buffer.from(out.buffer)]));
console.log('wrote music-then-speech.wav', (out.length / R).toFixed(1), 's');
