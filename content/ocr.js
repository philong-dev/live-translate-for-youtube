/* Burned-in subtitle helpers (no DOM): turn OCR results of successive video frames into
   subtitle events. OCR of the same subtitle varies a little between frames, logos and
   watermarks never change, and a subtitle has ended once a couple of frames show none. */
(function (root) {
  'use strict';

  /** 0..1 similarity of two strings (1 - edit distance / longer length), ignoring spaces and punctuation. */
  function similarity(a, b) {
    const clean = (s) => String(s || '').toLowerCase().replace(/[\s.,!?;:'"…。！？、，·\-–—]+/g, '');
    a = clean(a); b = clean(b);
    if (!a && !b) return 1;
    if (!a || !b) return 0;
    const prev = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      let diag = prev[0];
      prev[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const up = prev[j];
        prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
        diag = up;
      }
    }
    return 1 - prev[b.length] / Math.max(a.length, b.length);
  }

  /** 'cjk' if most of the text is Chinese/Japanese/Korean characters (each counts like a short word), 'latin' if most are a–z (with accents), else 'other'. */
  function scriptOf(text) {
    let cjk = 0, latin = 0, other = 0;
    for (const ch of text) {
      if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(ch)) cjk += 3; // one character is about a word
      else if (/\p{Script=Latin}/u.test(ch)) latin++;
      else if (/\p{L}/u.test(ch)) other++;
    }
    const most = Math.max(cjk, latin, other);
    if (!most) return 'other';
    return most === cjk ? 'cjk' : most === latin ? 'latin' : 'other';
  }

  /**
   * Tracks subtitles across frames. update() takes OCR lines ({ text, score, box } with box in
   * 0..1 fractions of the frame) and `pick`, which line(s) of two-language subtitles to read:
   * 'all', 'cjk' (Chinese/Japanese/Korean characters), 'latin' (English etc.), 'upper' or 'lower'.
   * Returns null or an event:
   *   { type: 'show', text, lines, top }  a new subtitle (top = its top edge, fraction of frame height)
   *   { type: 'hide' }                    the subtitle is gone
   */
  function createTracker({ minScore = 0.75, sameAs = 0.7, hideAfter = 2, staticMs = 15000 } = {}) {
    let current = null;
    let empty = 0;
    const seen = new Map(); // text -> { first, last } to spot watermarks/logos

    function isStatic(text, now) {
      const s = seen.get(text);
      if (!s) { seen.set(text, { first: now, last: now }); return false; }
      if (now - s.last > 3000) s.first = now; // was gone for a while: starts over
      s.last = now;
      return now - s.first > staticMs;
    }

    function update(lines, now, pick = 'all') {
      for (const [t, s] of seen) if (now - s.last > 60000) seen.delete(t);
      const kept = lines.filter((l) => {
        const cx = l.box.x + l.box.w / 2;
        return l.score >= minScore && cx > 0.2 && cx < 0.8 && /[\p{L}\p{N}]/u.test(l.text) && l.text.length >= 2 &&
          !isStatic(l.text, now);
      });
      kept.sort((a, b) => a.box.y - b.box.y); // top to bottom
      if (pick === 'cjk' || pick === 'latin') {
        // By writing system, so a subtitle wrapped onto two lines in one language is still read whole.
        for (let i = kept.length - 1; i >= 0; i--) if (scriptOf(kept[i].text) !== pick) kept.splice(i, 1);
      } else if (pick !== 'all' && kept.length > 1) {
        kept.splice(0, kept.length, pick === 'upper' ? kept[0] : kept[kept.length - 1]);
      }
      if (!kept.length) {
        if (current && ++empty >= hideAfter) { current = null; empty = 0; return { type: 'hide' }; }
        return null;
      }
      empty = 0;
      const text = kept.map((l) => l.text).join('\n');
      const top = Math.min(...kept.map((l) => l.box.y));
      const score = kept.reduce((n, l) => n + l.score, 0) / kept.length;
      if (current && similarity(text, current.text) >= sameAs) {
        current.top = Math.min(current.top, top);
        if (score > current.score + 0.05) { current.score = score; current.better = text; }
        return null;
      }
      current = { text, score, top };
      return { type: 'show', text, lines: kept.map((l) => l.text), top };
    }

    return { update, get current() { return current; }, reset() { current = null; empty = 0; } };
  }

  root.YTLTOcr = { similarity, scriptOf, createTracker };
})(typeof globalThis !== 'undefined' ? globalThis : this);
