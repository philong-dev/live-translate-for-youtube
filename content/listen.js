/* Listen mode helpers (no DOM): where to cut the video's sound into sentence-sized pieces
   for speech recognition, whether a piece has speech in it, and cleaning up what Whisper
   returns (it "hears" stock phrases in silence and music). */
(function (root) {
  'use strict';

  const FRAME_MS = 20;

  /** Loudness (RMS) per 20 ms frame. */
  function frameLevels(pcm, rate) {
    const size = Math.round((rate * FRAME_MS) / 1000);
    const n = Math.floor(pcm.length / size);
    const out = new Float32Array(n);
    for (let f = 0; f < n; f++) {
      let sum = 0;
      for (let i = f * size, end = i + size; i < end; i++) sum += pcm[i] * pcm[i];
      out[f] = Math.sqrt(sum / size);
    }
    return out;
  }

  function percentile(levels, p) {
    if (!levels.length) return 0;
    const sorted = Array.from(levels).sort((a, b) => a - b);
    return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
  }

  /** Quiet threshold relative to how loud this stretch is (the video may be ducked or quiet). */
  function quietLevel(levels) {
    return Math.max(0.003, percentile(levels, 0.9) * 0.18);
  }

  /**
   * Where to end the next piece of audio, in samples from the start of `pcm`, or -1 to wait for more.
   * Prefers a pause of `pauseMs` after at least `minMs`; forces a cut at the quietest moment once
   * the piece reaches `maxMs`.
   */
  function findCut(pcm, rate, { minMs = 2200, maxMs = 6000, pauseMs = 220 } = {}) {
    const levels = frameLevels(pcm, rate);
    const size = Math.round((rate * FRAME_MS) / 1000);
    const minF = Math.ceil(minMs / FRAME_MS);
    const maxF = Math.floor(maxMs / FRAME_MS);
    const pauseF = Math.ceil(pauseMs / FRAME_MS);
    if (levels.length < minF) return -1;
    const quiet = quietLevel(levels);

    // First pause after the minimum length (earliest = shortest delay).
    let run = 0;
    const limit = Math.min(levels.length, maxF);
    for (let f = 0; f < limit; f++) {
      run = levels[f] < quiet ? run + 1 : 0;
      if (run >= pauseF && f - run + 1 >= minF) return (f - Math.floor(run / 2)) * size;
    }
    if (levels.length < maxF) return -1;

    // Too long without a pause: cut at the quietest frame in the last 2.5 s before the limit.
    let best = maxF - 1;
    for (let f = Math.max(minF, maxF - Math.ceil(2500 / FRAME_MS)); f < maxF; f++) {
      if (levels[f] < levels[best]) best = f;
    }
    return (best + 1) * size;
  }

  /** True if a piece of audio probably has someone talking in it (not just silence/hiss). */
  function hasSpeech(pcm, rate) {
    const levels = frameLevels(pcm, rate);
    if (!levels.length) return false;
    const loud = percentile(levels, 0.9);
    if (loud < 0.008) return false;
    const quiet = quietLevel(levels);
    let active = 0;
    for (const l of levels) if (l > quiet * 2) active++;
    return active / levels.length >= 0.12;
  }

  /** True if the last `ms` of `pcm` are quiet compared with the rest (the speaker is pausing). */
  function endsQuiet(pcm, rate, ms = 160) {
    const levels = frameLevels(pcm, rate);
    const n = Math.max(1, Math.round(ms / FRAME_MS));
    if (levels.length <= n) return false;
    const quiet = quietLevel(levels);
    for (let f = levels.length - n; f < levels.length; f++) if (levels[f] >= quiet) return false;
    return true;
  }

  /** True if samples [from, to) of `pcm` hold no speech-level sound (judged against all of `pcm`). */
  function quietBetween(pcm, rate, from, to) {
    const levels = frameLevels(pcm, rate);
    const size = Math.round((rate * FRAME_MS) / 1000);
    const quiet = quietLevel(levels);
    const a = Math.floor(Math.min(from, to) / size);
    const b = Math.min(levels.length, Math.ceil(Math.max(from, to) / size));
    for (let f = a; f < b; f++) if (levels[f] >= quiet) return false;
    return true;
  }

  /** True if a piece is silent from start to end (safe to skip). */
  function isSilent(pcm, rate) {
    return percentile(frameLevels(pcm, rate), 0.95) < 0.006;
  }

  // Phrases Whisper is known to invent in silence, music and applause.
  const JUNK = [
    'thank you for watching', 'thanks for watching', 'thank you so much for watching', 'please subscribe',
    'subscribe to my channel', 'like and subscribe', 'see you next time', 'see you in the next video',
    'subtitles by the amara.org community', 'amara.org', 'transcribed by', 'translated by', 'subtitles by',
    'ご視聴ありがとうございました', 'ご清聴ありがとうございました', 'продолжение следует', 'субтитры',
    '字幕', 'thank you', 'thanks', 'bye', 'you', 'untertitel', 'sous-titres', 'sottotitoli'
  ];
  const squash = (s) => s.toLowerCase().replace(/[\s.,!?;:'"…。！？、，\-–—]+/g, ' ').trim();
  const JUNK_SET = new Set(JUNK.map(squash));

  /** Whisper output -> caption text, or '' if it's noise/a stock phrase. */
  function cleanText(text) {
    let t = String(text || '')
      .replace(/\[[^\]]*\]|\([^)]*\)|[♪♫♬]+|\*[^*]*\*/g, ' ') // [Music], (applause), ♪, *laughs*
      .replace(/\s+/g, ' ')
      .trim();
    if (!t) return '';
    // "word word word word word ..." loops
    t = t.replace(/(\b[\p{L}\p{N}'’]+\b)(?:[\s,]+\1\b){3,}/giu, '$1');
    const sq = squash(t);
    if (!sq || JUNK_SET.has(sq)) return '';
    for (const j of JUNK) {
      if (j.length > 12 && sq.includes(squash(j))) return '';
    }
    if (!/[\p{L}\p{N}]/u.test(t)) return '';
    return t;
  }

  root.YTLTListen = { frameLevels, findCut, hasSpeech, isSilent, endsQuiet, quietBetween, cleanText };
})(typeof globalThis !== 'undefined' ? globalThis : this);
