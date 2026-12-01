// Run with: node --test test/*.test.js
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../content/speakers.js');

// Fake voiceprints: a base direction per person plus a little noise.
function person(seed, dims = 64) {
  let x = seed * 9301 + 49297;
  const rnd = () => ((x = (x * 9301 + 49297) % 233280) / 233280) - 0.5;
  const base = Array.from({ length: dims }, rnd);
  return (noise = 0.25) => {
    const v = Float32Array.from(base, (b) => b + noise * rnd());
    const n = Math.hypot(...v);
    return v.map((y) => y / n);
  };
}

test('the same person is recognised again; new people get new ids', () => {
  const t = S.createTracker();
  const alice = person(1);
  const bob = person(2);
  const ids = [alice(), bob(), alice(), alice(), bob(), alice()].map((v) => t.classify(v, 0).person.id);
  assert.deepEqual(ids, [0, 1, 0, 0, 1, 0]);
  assert.equal(t.people.length, 2);
});

test('a silent first line becomes whoever speaks first', () => {
  const t = S.createTracker();
  const quiet = t.fallback();
  const carol = person(3);
  const r = t.classify(carol(), 210);
  assert.equal(r.person, quiet);
  assert.equal(r.isNew, false);
  assert.equal(t.classify(carol(), 205).person, quiet);
  assert.equal(t.pitchOf(quiet), 210);
});

test('pitch labels', () => {
  assert.equal(S.pitchLabel(0), 'unknown');
  assert.equal(S.pitchLabel(110), 'deep');
  assert.equal(S.pitchLabel(160), 'medium');
  assert.equal(S.pitchLabel(220), 'high');
});

test('voices are matched by pitch and not shared', () => {
  const pool = [{ sid: 5, f0: 95 }, { sid: 9, f0: 120 }, { sid: 14, f0: 205 }, { sid: 30, f0: 230 }];
  assert.equal(S.pickVoice(pool, 210, new Set()), 14);
  assert.equal(S.pickVoice(pool, 210, new Set([14])), 30);
  assert.equal(S.pickVoice(pool, 100, new Set()), 5);
  assert.equal(S.pickVoice(pool, 100, new Set(), 1), 9); // "other voice" = next-best match
  assert.equal(S.pickVoice([], 100, new Set()), null);
  // all taken -> reuse rather than fail
  assert.ok([5, 9, 14, 30].includes(S.pickVoice(pool, 100, new Set([5, 9, 14, 30]))));
});

test('spreadPool starts with the chosen speaker and stays in range without repeats', () => {
  const sids = S.spreadPool(904, 12, 24);
  assert.equal(sids[0], 12);
  assert.equal(sids.length, 24);
  assert.equal(new Set(sids).size, 24);
  assert.ok(sids.every((s) => s >= 0 && s < 904));
  assert.deepEqual(S.spreadPool(3, 1, 24).sort(), [0, 1, 2]);
});
