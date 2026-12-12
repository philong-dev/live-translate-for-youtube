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

  /**
   * Tracks subtitles across frames. update() takes OCR lines ({ text, score, box } with box in
   * 0..1 fractions of the frame) and returns null or an event:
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

    function update(lines, now) {
      for (const [t, s] of seen) if (now - s.last > 60000) seen.delete(t);
      const kept = lines.filter((l) => {
        const cx = l.box.x + l.box.w / 2;
        return l.score >= minScore && cx > 0.2 && cx < 0.8 && /[\p{L}\p{N}]/u.test(l.text) && l.text.length >= 2 &&
          !isStatic(l.text, now);
      });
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

  root.YTLTOcr = { similarity, createTracker };
})(typeof globalThis !== 'undefined' ? globalThis : this);
