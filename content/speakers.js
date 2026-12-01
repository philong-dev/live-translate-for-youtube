/* Who is speaking? Groups voiceprints (unit vectors from the speaker model) into people and
   gives each person their own voice. Pure logic: no DOM or chrome APIs (tested in Node). */
(function (root) {
  'use strict';

  // Measured with the CAM++ model on ~1.2 s clips: same person 0.59-0.81, different people
  // 0.04-0.55 (mean 0.31). Merging two people is worse than briefly splitting one.
  const MATCH = 0.45;        // similarity needed to say "this is a known person"
  const SAME_AS_LAST = 0.38; // lower bar for "still the person from the previous line"
  const MAX_PEOPLE = 8;
  const MEMORY = 20;        // how many clips a voiceprint averages over (keeps adapting)

  function cosine(a, b) {
    let s = 0;
    for (let i = 0; i < a.length; i++) s += a[i] * b[i];
    return s;
  }

  function normalize(v) {
    let n = 0;
    for (const x of v) n += x * x;
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  }

  function median(a) {
    if (!a.length) return 0;
    const s = [...a].sort((x, y) => x - y);
    return s[s.length >> 1];
  }

  function createTracker() {
    const people = [];
    let last = null;

    function learn(person, vec, f0) {
      const n = Math.min(person.n, MEMORY);
      for (let i = 0; i < vec.length; i++) person.print[i] = person.print[i] * n + vec[i];
      normalize(person.print);
      person.n++;
      if (f0 > 0) { person.f0s.push(f0); if (person.f0s.length > 30) person.f0s.shift(); }
    }

    return {
      people,
      get last() { return last; },

      /** Match a clip to a person (creating one if it's someone new). */
      classify(vec, f0) {
        // A person created during silence gets the first real voiceprint we hear.
        if (last && !last.print) {
          last.print = normalize(Float32Array.from(vec));
          last.n = 1;
          if (f0 > 0) last.f0s.push(f0);
          return { person: last, similarity: 1, isNew: false };
        }
        let best = null;
        let bestSim = -1;
        for (const p of people) {
          if (!p.print) continue;
          // Voiceprint similarity, nudged down when the pitch clearly doesn't fit this person
          // (one person stays within ~±10%; two similar-sounding men can be 25% apart).
          const known = median(p.f0s);
          const off = f0 > 0 && known > 0 ? Math.abs(Math.log(f0 / known)) : 0;
          const sim = cosine(p.print, vec) - Math.min(0.2, Math.max(0, (off - 0.12) * 1.2));
          if (sim > bestSim) { bestSim = sim; best = p; }
        }
        const known = best && (bestSim >= MATCH || (best === last && bestSim >= SAME_AS_LAST) || people.length >= MAX_PEOPLE);
        if (known) {
          learn(best, vec, f0);
          last = best;
          return { person: best, similarity: bestSim, isNew: false };
        }
        const person = { id: people.length, print: normalize(Float32Array.from(vec)), n: 1, f0s: f0 > 0 ? [f0] : [], voice: null };
        people.push(person);
        last = person;
        return { person, similarity: bestSim, isNew: true };
      },

      /** Improve a person's voiceprint with a longer clip once their line has finished. */
      refine(person, vec, f0) {
        if (cosine(person.print, vec) >= SAME_AS_LAST) learn(person, vec, f0);
      },

      /** A person to use when a clip was silent/unclear: whoever spoke last. */
      fallback() {
        if (last) return last;
        const person = { id: people.length, print: null, n: 0, f0s: [], voice: null };
        people.push(person);
        last = person;
        return person;
      },

      pitchOf(person) {
        return median(person.f0s);
      }
    };
  }

  /** "deep" / "medium" / "high" voice, for the popup. */
  function pitchLabel(f0) {
    if (!f0) return 'unknown';
    if (f0 < 145) return 'deep';
    if (f0 < 190) return 'medium';
    return 'high';
  }

  /**
   * Pick a speaker number from a multi-speaker neural voice for a person.
   * pool: [{ sid, f0 }] (f0 may be 0 if not profiled yet); used: Set of sids already taken.
   * Prefers an unused speaker whose pitch is closest to the person's; `skip` lets the
   * popup's "try another" button walk through the next-best matches.
   */
  function pickVoice(pool, f0, used, skip = 0) {
    if (!pool.length) return null;
    let candidates = pool.filter((p) => !used.has(p.sid));
    if (!candidates.length) candidates = pool.slice();
    if (f0 > 0 && candidates.some((p) => p.f0 > 0)) {
      const dist = (p) => (p.f0 > 0 ? Math.abs(Math.log(p.f0 / f0)) : 9);
      candidates.sort((a, b) => dist(a) - dist(b));
    }
    return candidates[skip % candidates.length].sid;
  }

  /** Spread speaker numbers across a model when no pitch profile is available yet. */
  function spreadPool(numSpeakers, preferred, count = 24) {
    const sids = [preferred % numSpeakers];
    const step = Math.max(1, Math.floor(numSpeakers / count));
    for (let k = 1; sids.length < Math.min(count, numSpeakers); k++) {
      const sid = (preferred + k * step + Math.floor(k / count)) % numSpeakers;
      if (!sids.includes(sid)) sids.push(sid);
      if (k > numSpeakers * 2) break;
    }
    return sids;
  }

  const api = { createTracker, pitchLabel, pickVoice, spreadPool, cosine, MATCH, SAME_AS_LAST };
  root.YTLTSpeakers = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
