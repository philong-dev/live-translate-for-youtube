const test = require('node:test');
const assert = require('node:assert');
require('../content/ocr.js');
const { similarity, scriptOf, createTracker } = globalThis.YTLTOcr;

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

test('two-line subtitles: read only the upper or the lower line when asked', () => {
  const both = [line('Second line', { y: 0.92 }), line('第一行字幕')];
  assert.strictEqual(createTracker().update(both, 0, 'upper').text, '第一行字幕');
  const lower = createTracker().update(both, 0, 'lower');
  assert.strictEqual(lower.text, 'Second line');
  assert.ok(Math.abs(lower.top - 0.92) < 1e-9);
  assert.strictEqual(createTracker().update(both, 0, 'all').text, '第一行字幕\nSecond line');
  assert.strictEqual(createTracker().update([line('只有一行')], 0, 'lower').text, '只有一行');
});

test('two-language subtitles: read the Chinese or the English line, wherever it is', () => {
  assert.strictEqual(scriptOf('今天我们去市场'), 'cjk');
  assert.strictEqual(scriptOf('Today we went to the market'), 'latin');
  assert.strictEqual(scriptOf('ОК, поехали'), 'other');
  assert.strictEqual(scriptOf('iPhone 15 发布会'), 'cjk');
  assert.strictEqual(scriptOf('Welcome to 北京'), 'latin');
  const both = [line('English on top', { y: 0.8 }), line('中文在下面', { y: 0.9 })];
  assert.strictEqual(createTracker().update(both, 0, 'cjk').text, '中文在下面');
  assert.strictEqual(createTracker().update(both, 0, 'latin').text, 'English on top');
  // A Chinese subtitle wrapped onto two lines stays whole.
  const wrapped = [line('这是很长的一句话', { y: 0.78 }), line('分成了两行', { y: 0.85 }), line('This is a long sentence', { y: 0.92 })];
  assert.deepStrictEqual(createTracker().update(wrapped, 0, 'cjk').lines, ['这是很长的一句话', '分成了两行']);
  // No line in that language: nothing to show.
  assert.strictEqual(createTracker().update([line('Only English here')], 0, 'cjk'), null);
});
