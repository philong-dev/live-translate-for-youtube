const test = require('node:test');
const assert = require('node:assert');
require('../content/ocr.js');
const { similarity, createTracker } = globalThis.YTLTOcr;

const line = (text, { score = 0.95, x = 0.3, y = 0.85, w = 0.4, h = 0.06 } = {}) => ({ text, score, box: { x, y, w, h } });

test('similarity', () => {
  assert.strictEqual(similarity('我们今天去市场', '我们今天去市场'), 1);
  assert.ok(similarity('我们今天去市场买一些新鲜的水果', '我们今天去市场买些新鮮的水果') > 0.8);
  assert.ok(similarity('Hello there', 'Goodbye now') < 0.4);
  assert.strictEqual(similarity('', ''), 1);
});

test('a new subtitle is shown once, OCR noise does not repeat it, and it hides after two empty frames', () => {
  const t = createTracker();
  const e1 = t.update([line('我们今天去市场买一些新鲜的水果')], 0);
  assert.strictEqual(e1.type, 'show');
  assert.strictEqual(e1.text, '我们今天去市场买一些新鲜的水果');
  assert.ok(Math.abs(e1.top - 0.85) < 1e-9);
  assert.strictEqual(t.update([line('我们今天去市场买些新鮮的水果')], 300), null);
  assert.strictEqual(t.update([], 600), null);
  assert.deepStrictEqual(t.update([], 900), { type: 'hide' });
  assert.strictEqual(t.update([line('下一句话来了')], 1200).type, 'show');
});

test('two-line subtitles are kept together, top is the upper line', () => {
  const t = createTracker();
  const e = t.update([line('第一行字幕'), line('Second line', { y: 0.92 })], 0);
  assert.strictEqual(e.text, '第一行字幕\nSecond line');
  assert.deepStrictEqual(e.lines, ['第一行字幕', 'Second line']);
  assert.ok(Math.abs(e.top - 0.85) < 1e-9);
});

test('ignores off-centre text, low confidence and a logo that never changes', () => {
  const t = createTracker({ staticMs: 1000 });
  assert.strictEqual(t.update([line('频道LOGO', { x: 0.85, w: 0.1 })], 0), null); // corner
  assert.strictEqual(t.update([line('模糊', { score: 0.4 })], 100), null);
  // Centred watermark: shown at first, then recognised as static and ignored.
  assert.strictEqual(t.update([line('某某频道出品')], 0).type, 'show');
  const events = [600, 1200, 1500, 1800, 2100].map((ms) => t.update([line('某某频道出品')], ms)).filter(Boolean);
  assert.deepStrictEqual(events, [{ type: 'hide' }]); // hidden once it counts as static, never shown again
});
