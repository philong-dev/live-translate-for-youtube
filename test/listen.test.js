const test = require('node:test');
const assert = require('node:assert');
require('../content/listen.js');
require('../shared/config.js');
const { findCut, hasSpeech, isSilent, endsQuiet, quietBetween, cleanText } = globalThis.YTLTListen;

const RATE = 16000;

/** Build audio from [ms, loudness] parts: loudness 0 = silence, else a tone that loud. */
function audio(parts) {
  const total = parts.reduce((n, [ms]) => n + Math.round((ms * RATE) / 1000), 0);
  const out = new Float32Array(total);
  let o = 0;
  for (const [ms, amp] of parts) {
    const n = Math.round((ms * RATE) / 1000);
    for (let i = 0; i < n; i++) out[o + i] = amp * Math.sin((2 * Math.PI * 220 * (o + i)) / RATE) + (Math.random() - 0.5) * 0.001;
    o += n;
  }
  return out;
}
const ms = (samples) => (samples / RATE) * 1000;

test('waits while there is too little audio', () => {
  assert.strictEqual(findCut(audio([[1000, 0.3]]), RATE), -1);
});

test('cuts in the first pause after the minimum length', () => {
  const cut = findCut(audio([[2500, 0.3], [500, 0], [1500, 0.3]]), RATE);
  assert.ok(ms(cut) > 2500 && ms(cut) < 3000, `cut at ${ms(cut)} ms`);
});

test('ignores short pauses and pauses before the minimum length', () => {
  const a = audio([[600, 0.3], [400, 0], [2000, 0.3], [100, 0], [800, 0.3]]);
  assert.strictEqual(findCut(a, RATE), -1);
});

test('still waits for a pause before the maximum length', () => {
  assert.strictEqual(findCut(audio([[5000, 0.3]]), RATE), -1);
});

test('forces a cut at the quietest moment once a piece is too long', () => {
  const a = audio([[4500, 0.3], [100, 0.02], [2000, 0.3]]);
  const cut = findCut(a, RATE);
  assert.ok(ms(cut) > 4400 && ms(cut) <= 4700, `cut at ${ms(cut)} ms`);
});

test('pauses are judged relative to the loudness (ducked or quiet videos)', () => {
  const cut = findCut(audio([[2500, 0.03], [400, 0.001], [1000, 0.03]]), RATE);
  assert.ok(ms(cut) > 2500 && ms(cut) < 2900, `cut at ${ms(cut)} ms`);
});

test('speech detection', () => {
  assert.strictEqual(hasSpeech(audio([[2000, 0.002]]), RATE), false);
  assert.strictEqual(hasSpeech(audio([[1500, 0.2], [500, 0]]), RATE), true);
  assert.strictEqual(isSilent(audio([[3000, 0.001]]), RATE), true);
  assert.strictEqual(isSilent(audio([[3000, 0.2]]), RATE), false);
});

test('endsQuiet notices a pause at the end', () => {
  assert.strictEqual(endsQuiet(audio([[1500, 0.3], [250, 0]]), RATE), true);
  assert.strictEqual(endsQuiet(audio([[1500, 0.3]]), RATE), false);
  assert.strictEqual(endsQuiet(audio([[1000, 0.3], [400, 0], [600, 0.3]]), RATE), false);
});

test('quietBetween: only quiet between two points', () => {
  const a = audio([[1500, 0.3], [400, 0], [1000, 0.3]]);
  const s = (ms) => Math.round((ms * RATE) / 1000);
  assert.strictEqual(quietBetween(a, RATE, s(1520), s(1880)), true);
  assert.strictEqual(quietBetween(a, RATE, s(1200), s(1700)), false);
  assert.strictEqual(quietBetween(a, RATE, s(1700), s(2100)), false);
});

test('cleanText removes Whisper noise and stock phrases', () => {
  assert.strictEqual(cleanText(' [Music] '), '');
  assert.strictEqual(cleanText('♪ ♪'), '');
  assert.strictEqual(cleanText('Thanks for watching!'), '');
  assert.strictEqual(cleanText('Subtitles by the Amara.org community'), '');
  assert.strictEqual(cleanText('ご視聴ありがとうございました'), '');
  assert.strictEqual(cleanText('...'), '');
  assert.strictEqual(cleanText('(laughs) So we went to the market.'), 'So we went to the market.');
  assert.strictEqual(cleanText('no no no no no no no'), 'no');
  assert.strictEqual(cleanText('Thank you for the help, really.'), 'Thank you for the help, really.');
});

test('whisperLang maps our codes to Whisper codes', () => {
  const { whisperLang } = globalThis.YTLT;
  assert.strictEqual(whisperLang('zh-TW'), 'zh');
  assert.strictEqual(whisperLang('iw'), 'he');
  assert.strictEqual(whisperLang('vi'), 'vi');
  assert.strictEqual(whisperLang('zu'), '');
  assert.strictEqual(whisperLang(''), '');
});
