// Run with: node --test test/
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../content/captions.js');

test('json3 uploaded subtitles are merged into sentences', () => {
  const body = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 1000 }, // window definition, no segs
      { tStartMs: 1000, dDurationMs: 1500, segs: [{ utf8: 'Hello everyone,' }] },
      { tStartMs: 2500, dDurationMs: 1500, segs: [{ utf8: 'welcome to\nthe show.' }] },
      { tStartMs: 4200, dDurationMs: 2000, segs: [{ utf8: 'Today we cook pasta.' }] },
      { tStartMs: 9000, dDurationMs: 2000, segs: [{ utf8: '[Music]' }] }
    ]
  });
  const r = C.parse(body);
  assert.equal(r.format, 'json3');
  assert.equal(r.wordLevel, false);
  assert.deepEqual(r.groups.map((g) => g.text), [
    'Hello everyone, welcome to the show.',
    'Today we cook pasta.',
    '[Music]'
  ]);
  assert.equal(r.groups[0].start, 1000);
  assert.ok(r.groups[0].end <= 4200, 'must not overlap the next sentence');
});

test('json3 auto-generated words are joined with correct spacing and split at pauses', () => {
  const body = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 9000, id: 1, wpWinPosId: 1 },
      { tStartMs: 500, dDurationMs: 3000, wWinId: 1, segs: [
        { utf8: 'so', acAsrConf: 0 }, { utf8: ' today', tOffsetMs: 300 }, { utf8: ' I', tOffsetMs: 700 },
        { utf8: ' want', tOffsetMs: 900 }, { utf8: ' to', tOffsetMs: 1100 } ] },
      { tStartMs: 1900, dDurationMs: 10, wWinId: 1, aAppend: 1, segs: [{ utf8: '\n' }] },
      { tStartMs: 1900, dDurationMs: 3000, wWinId: 1, segs: [
        { utf8: 'show' }, { utf8: ' you', tOffsetMs: 250 }, { utf8: ' something', tOffsetMs: 500 } ] },
      // long pause, then a new phrase
      { tStartMs: 6000, dDurationMs: 3000, wWinId: 1, segs: [
        { utf8: 'it' }, { utf8: ' is', tOffsetMs: 200 }, { utf8: ' really', tOffsetMs: 400 }, { utf8: ' cool', tOffsetMs: 700 } ] }
    ]
  });
  const r = C.parse(body);
  assert.equal(r.wordLevel, true);
  assert.deepEqual(r.groups.map((g) => g.text), ['so today I want to show you something', 'it is really cool']);
  assert.equal(r.groups[0].start, 500);
  assert.ok(r.groups[0].end <= 6000);
  assert.equal(C.findGroupIndex(r.groups, 2000), 0);
  assert.equal(C.findGroupIndex(r.groups, 6100), 1);
});

test('long unpunctuated auto captions are split into readable pieces', () => {
  const segs = [];
  const words = 'this is a very long stream of words without any punctuation at all and it keeps going on and on so the grouping must cut it somewhere sensible'.split(' ');
  // steady speech with one slightly longer pause before word 14
  words.forEach((w, i) => segs.push(i === 0 ? { utf8: w } : { utf8: ' ' + w, tOffsetMs: i * 250 + (i >= 14 ? 300 : 0) }));
  const r = C.parse(JSON.stringify({ events: [{ tStartMs: 0, dDurationMs: 9000, segs }] }));
  assert.ok(r.groups.length >= 2, 'should split');
  for (const g of r.groups) assert.ok(g.text.length <= 115, `too long: ${g.text}`);
  assert.equal(r.groups.map((g) => g.text).join(' '), words.join(' '));
});

test('Japanese auto captions are joined without spaces', () => {
  const body = JSON.stringify({
    events: [
      { tStartMs: 0, dDurationMs: 2000, segs: [{ utf8: '今日は' }, { utf8: 'いい', tOffsetMs: 300 }] },
      { tStartMs: 700, dDurationMs: 2000, segs: [{ utf8: '天気' }, { utf8: 'です', tOffsetMs: 200 }] }
    ]
  });
  assert.deepEqual(C.parse(body).groups.map((g) => g.text), ['今日はいい天気です']);
});

test('srv3 XML with whole cues', () => {
  const xml = '<?xml version="1.0" encoding="utf-8" ?><timedtext format="3"><body>' +
    '<p t="1000" d="2000">Tom &amp; Jerry</p>' +
    '<p t="3200" d="2000">are friends.</p>' +
    '<p t="6000" d="2000">The end.</p>' +
    '</body></timedtext>';
  const r = C.parse(xml);
  assert.equal(r.format, 'srv3');
  assert.equal(r.wordLevel, false);
  assert.deepEqual(r.groups.map((g) => g.text), ['Tom & Jerry are friends.', 'The end.']);
});

test('srv3 XML with timed words (auto-generated)', () => {
  const xml = '<timedtext format="3"><body>' +
    '<p t="6000" d="3000" w="1"><s ac="0">we</s><s t="300" ac="0"> love</s><s t="600"> cats</s></p>' +
    '<p t="7200" d="3000" w="1"><s>and</s><s t="300"> dogs</s></p>' +
    '</body></timedtext>';
  const r = C.parse(xml);
  assert.equal(r.wordLevel, true);
  assert.deepEqual(r.groups.map((g) => g.text), ['we love cats and dogs']);
});

test('srv1 XML with double-escaped entities', () => {
  const xml = '<?xml version="1.0"?><transcript><text start="1.5" dur="2">It&amp;#39;s fine.</text>' +
    '<text start="4" dur="1.5">See &amp;quot;you&amp;quot;.</text></transcript>';
  const r = C.parse(xml);
  assert.equal(r.format, 'srv1');
  assert.deepEqual(r.groups.map((g) => g.text), ["It's fine.", 'See "you".']);
  assert.equal(r.groups[0].start, 1500);
});

test('WebVTT', () => {
  const vtt = 'WEBVTT\nKind: captions\n\n00:00:01.000 --> 00:00:02.500\n<c>Hello</c> there.\n\n' +
    '00:01:02.000 --> 00:01:04.000 align:start\nSecond line.\n';
  const r = C.parse(vtt);
  assert.equal(r.format, 'vtt');
  assert.deepEqual(r.groups.map((g) => [g.start, g.text]), [[1000, 'Hello there.'], [62000, 'Second line.']]);
});

test('garbage input yields no groups', () => {
  assert.equal(C.parse('').groups.length, 0);
  assert.equal(C.parse('{not json').groups.length, 0);
  assert.equal(C.parse('<html>nope</html>').groups.length, 0);
});

test('findGroupIndex handles gaps and edges', () => {
  const groups = [{ start: 0, end: 1000, text: 'a' }, { start: 2000, end: 3000, text: 'b' }];
  assert.equal(C.findGroupIndex(groups, -5), -1);
  assert.equal(C.findGroupIndex(groups, 500), 0);
  assert.equal(C.findGroupIndex(groups, 1500), -1);
  assert.equal(C.findGroupIndex(groups, 2999), 1);
  assert.equal(C.findGroupIndex(groups, 3000), -1);
  assert.equal(C.findGroupIndex([], 10), -1);
});

test('captions that follow each other too fast are joined, none is lost', () => {
  const cue = (t, d, s) => ({ tStartMs: t, dDurationMs: d, segs: [{ utf8: s }] });
  const groups = (events) => C.parse(JSON.stringify({ events })).groups;
  const fast = groups(['One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven'].map((s, i) => cue(i * 400, 400, s)));
  assert.equal(fast.map((g) => g.text).join(' '), 'One Two Three Four Five Six Seven');
  for (let i = 1; i < fast.length; i++) assert.ok(fast[i].start - fast[i - 1].start >= 1000, 'long enough to read');
  // two speakers at once: both lines are shown
  assert.deepEqual(groups([cue(0, 2000, 'Hello there.'), cue(0, 2000, 'Good morning.'), cue(3000, 2000, 'Sit down.')]).map((g) => g.text),
    ['Hello there. Good morning.', 'Sit down.']);
  // normal speed and long lines stay as they were
  assert.equal(groups([cue(0, 1500, 'A calm line'), cue(1500, 1500, 'Another one')]).length, 2);
  assert.equal(groups([cue(0, 800, 'x'.repeat(80)), cue(800, 800, 'y'.repeat(80))]).length, 2);
});
