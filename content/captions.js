/* Caption parsing + sentence grouping. Pure functions, no DOM or chrome APIs
   (also loaded by the Node tests in /test).

   YouTube caption tracks come either as whole cues (uploaded subtitles) or as single
   words with timestamps (auto-generated). Translating fragments gives poor results, so
   both are regrouped into sentence-sized "groups" that get translated and shown as a unit. */
(function (root) {
  'use strict';

  const SENTENCE_END = /[.!?…。！？؟।][\s"'”’)\]»」』]*$/;
  const CLAUSE_END = /[,;:，、；：][\s"'”’)\]»」』]*$/;
  // Scripts written without spaces between words (Chinese, Japanese, Thai, Lao, Burmese).
  const NO_SPACE = /[぀-ヿ㐀-鿿豈-﫿฀-໿က-႟]/;
  // Characters that take roughly twice the width of a Latin letter.
  const WIDE = /[ᄀ-ᇿ぀-ヿ㐀-鿿豈-﫿가-힯]/;

  const WORD = { maxW: 110, maxMs: 6500, softW: 42, softGap: 400, hardGap: 1300, wordMs: 800, linger: 1200 };
  const CUE = { maxW: 170, maxMs: 9000, hardGap: 1000, linger: 300 };
  const MIN_SHOW_MS = 1200;
  // Captions replaced sooner than this can't be read (or read aloud): they are joined with the next one.
  const QUICK = { ms: 1000, gap: 500, maxW: 110 };

  function decodeEntities(s) {
    return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos|nbsp);/gi, (m, e) => {
      const l = e.toLowerCase();
      if (l === 'amp') return '&';
      if (l === 'lt') return '<';
      if (l === 'gt') return '>';
      if (l === 'quot') return '"';
      if (l === 'apos') return "'";
      if (l === 'nbsp') return ' ';
      const n = l[1] === 'x' ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10);
      try { return String.fromCodePoint(n); } catch { return m; }
    });
  }

  const stripTags = (s) => s.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]*>/g, '');

  function attr(attrs, name) {
    const m = attrs.match(new RegExp('(?:^|\\s)' + name + '="([^"]*)"'));
    return m ? m[1] : null;
  }

  function weight(text) {
    let n = 0;
    for (const ch of text) n += WIDE.test(ch) ? 2 : 1;
    return n;
  }

  // ---------------------------------------------------------------------------
  // Format parsers -> { units: [{start, end, text, sep}], wordLevel }
  // `sep` = a space may be needed before this unit (start of a line / cue).
  // ---------------------------------------------------------------------------

  function parseJson3(data) {
    const units = [];
    let events = 0;
    let timedEvents = 0;
    for (const ev of (data && data.events) || []) {
      if (!ev || !Array.isArray(ev.segs)) continue;
      const segs = ev.segs.filter((s) => s && typeof s.utf8 === 'string' && s.utf8.trim());
      if (!segs.length) continue;
      events++;
      const t0 = Number(ev.tStartMs) || 0;
      const dur = Number(ev.dDurationMs) || 0;
      if (segs.length > 1 && segs.some((s, k) => k > 0 && s.tOffsetMs != null)) {
        timedEvents++;
        segs.forEach((s, k) => units.push({
          start: t0 + (Number(s.tOffsetMs) || 0), end: 0, text: s.utf8, sep: k === 0
        }));
      } else {
        units.push({ start: t0, end: t0 + dur, text: segs.map((s) => s.utf8).join(''), sep: true });
      }
    }
    return { units, wordLevel: events > 0 && timedEvents / events >= 0.3 };
  }

  function parseSrv3(xml) {
    const units = [];
    let events = 0;
    let timedEvents = 0;
    const pRe = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
    let m;
    while ((m = pRe.exec(xml))) {
      const t0 = Number(attr(m[1], 't')) || 0;
      const dur = Number(attr(m[1], 'd')) || 0;
      const segs = [];
      const sRe = /<s\b([^>]*)>([\s\S]*?)<\/s>/g;
      let s;
      while ((s = sRe.exec(m[2]))) {
        const text = decodeEntities(stripTags(s[2]));
        if (text.trim()) segs.push({ off: attr(s[1], 't'), text });
      }
      if (segs.length > 1 && segs.some((x, k) => k > 0 && x.off != null)) {
        events++;
        timedEvents++;
        segs.forEach((x, k) => units.push({ start: t0 + (Number(x.off) || 0), end: 0, text: x.text, sep: k === 0 }));
      } else {
        const text = decodeEntities(stripTags(m[2]));
        if (!text.trim()) continue;
        events++;
        units.push({ start: t0, end: t0 + dur, text, sep: true });
      }
    }
    return { units, wordLevel: events > 0 && timedEvents / events >= 0.3 };
  }

  function parseSrv1(xml) {
    const units = [];
    const re = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
    let m;
    while ((m = re.exec(xml))) {
      const start = Math.round((parseFloat(attr(m[1], 'start')) || 0) * 1000);
      const dur = Math.round((parseFloat(attr(m[1], 'dur')) || 0) * 1000);
      // srv1 text is often escaped twice (&amp;#39;)
      const text = decodeEntities(decodeEntities(stripTags(m[2])));
      if (text.trim()) units.push({ start, end: start + dur, text, sep: true });
    }
    return { units, wordLevel: false };
  }

  function vttTime(s) {
    let sec = 0;
    for (const part of s.trim().split(':')) sec = sec * 60 + (parseFloat(part) || 0);
    return Math.round(sec * 1000);
  }

  function parseVtt(text) {
    const units = [];
    for (const block of text.replace(/\r/g, '').split(/\n{2,}/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((l) => l.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->');
      const start = vttTime(a);
      const end = vttTime(b.trim().split(/\s+/)[0]);
      const cue = decodeEntities(stripTags(lines.slice(i + 1).join(' ')));
      if (!cue.trim()) continue;
      const prev = units[units.length - 1];
      if (prev && prev.text.trim() === cue.trim()) { prev.end = Math.max(prev.end, end); continue; }
      units.push({ start, end, text: cue, sep: true });
    }
    return { units, wordLevel: false };
  }

  // ---------------------------------------------------------------------------
  // Grouping into sentence-sized pieces
  // ---------------------------------------------------------------------------

  function joinUnits(units) {
    let out = '';
    for (const u of units) {
      const t = u.text.replace(/\s*\n\s*/g, ' ');
      if (out && u.sep && !/\s$/.test(out) && !/^\s/.test(t)) {
        const a = out.slice(-1);
        const b = t.trimStart().charAt(0);
        if (!(NO_SPACE.test(a) && NO_SPACE.test(b))) out += ' ';
      }
      out += t;
    }
    return out.replace(/[​‎‏]/g, '').replace(/\s+/g, ' ').trim();
  }

  /** Join captions that follow each other too fast, or that start together (two speakers). */
  function joinQuickGroups(groups) {
    for (let i = 0; i < groups.length - 1;) {
      const g = groups[i];
      const next = groups[i + 1];
      const quick = next.start - g.start < QUICK.ms && next.start - g.end < QUICK.gap;
      if (quick && weight(g.text) + weight(next.text) <= QUICK.maxW) {
        g.text = joinUnits([{ text: g.text }, { text: next.text, sep: true }]);
        g.end = Math.max(g.end, next.end);
        groups.splice(i + 1, 1); // and look at the longer caption again
      } else i++;
    }
  }

  function buildGroups(rawUnits, wordLevel) {
    const units = rawUnits
      .filter((u) => u && typeof u.text === 'string' && u.text.trim())
      .map((u) => ({ ...u }))
      .sort((a, b) => a.start - b.start);
    if (!units.length) return [];

    for (const u of units) u.w = weight(u.text.trim()) + 1;
    if (wordLevel) {
      // Word timestamps only mark the start; estimate each word's end.
      for (let i = 0; i < units.length; i++) {
        const next = units[i + 1];
        const cap = units[i].start + WORD.wordMs;
        units[i].end = next ? Math.max(units[i].start, Math.min(next.start, cap)) : cap;
      }
    } else {
      for (const u of units) if (!(u.end > u.start)) u.end = u.start + 2000;
    }

    const punctuated = !wordLevel &&
      units.filter((u) => SENTENCE_END.test(u.text.trim())).length >= units.length * 0.2;

    const groups = [];
    const cut = (s, e) => {
      const part = units.slice(s, e + 1);
      const text = joinUnits(part);
      if (!text) return;
      groups.push({ start: part[0].start, end: Math.max(...part.map((u) => u.end)), text });
    };
    const pauseAfter = (j) => units[j + 1].start - units[j].end +
      (CLAUSE_END.test(units[j].text.trim()) ? 300 : 0);

    let s = 0;
    let w = 0;
    for (let i = 0; i < units.length; i++) {
      w += units[i].w;
      const next = units[i + 1];
      if (!next) break;
      const gap = next.start - units[i].end;
      const endsSentence = SENTENCE_END.test(units[i].text.trim());
      const span = next.end - units[s].start;

      if (wordLevel) {
        if (gap >= WORD.hardGap || endsSentence || (gap >= WORD.softGap && w >= WORD.softW)) {
          cut(s, i); s = i + 1; w = 0;
        } else if (w + next.w > WORD.maxW || span > WORD.maxMs) {
          // Too long: split at the longest pause in the back half of the group.
          let best = i;
          let bestPause = pauseAfter(i);
          for (let j = s + Math.floor((i - s) * 0.45); j < i; j++) {
            const p = pauseAfter(j);
            if (p > bestPause) { best = j; bestPause = p; }
          }
          cut(s, best);
          s = best + 1;
          w = 0;
          for (let j = s; j <= i; j++) w += units[j].w;
        }
      } else if (!punctuated || endsSentence || gap >= CUE.hardGap ||
                 w + next.w > CUE.maxW || span > CUE.maxMs) {
        cut(s, i); s = i + 1; w = 0;
      }
    }
    cut(s, units.length - 1);

    joinQuickGroups(groups);

    // Keep each group on screen a little longer (until the next one starts).
    const linger = wordLevel ? WORD.linger : CUE.linger;
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i];
      const next = groups[i + 1];
      const cap = next ? Math.max(next.start, g.end) : Infinity;
      g.end = Math.round(Math.min(Math.max(g.end + linger, g.start + MIN_SHOW_MS), cap));
      g.start = Math.round(g.start);
    }
    return groups;
  }

  /** Parse a timedtext response body (json3, srv3, srv1 or WebVTT). */
  function parse(body) {
    const empty = { groups: [], wordLevel: false, format: '' };
    if (typeof body !== 'string' || !body.trim()) return empty;
    const s = body.trim();
    let r;
    let format;
    if (s[0] === '{') {
      let data;
      try { data = JSON.parse(s); } catch { return empty; }
      r = parseJson3(data); format = 'json3';
    } else if (/^WEBVTT/.test(s)) {
      r = parseVtt(s); format = 'vtt';
    } else if (/<p\b[^>]*\bt="/.test(s)) {
      r = parseSrv3(s); format = 'srv3';
    } else if (/<text\b/.test(s)) {
      r = parseSrv1(s); format = 'srv1';
    } else {
      return empty;
    }
    return { groups: buildGroups(r.units, r.wordLevel), wordLevel: r.wordLevel, format };
  }

  /** Index of the group showing at time `t` (ms), or -1. Groups are sorted by start. */
  function findGroupIndex(groups, t) {
    let lo = 0;
    let hi = groups.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (groups[mid].start <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    for (let i = ans; i >= 0 && i >= ans - 3; i--) if (t < groups[i].end) return i;
    return -1;
  }

  const api = { parse, buildGroups, findGroupIndex, joinUnits, decodeEntities };
  root.YTLTCaptions = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
