/* YouTube Live Translate – content script (isolated world).

   Two ways of getting captions:
   - "track" mode (preferred): hook.js hands us the full caption track YouTube's player
     downloaded. We regroup it into sentences, translate ahead of the playhead in batches
     and show each translation exactly in sync with the video.
   - "live" mode (fallback, e.g. live streams): read the captions YouTube is currently
     drawing on screen and translate them as they change. */
(() => {
  'use strict';
  if (window.__ytltContent) return;
  window.__ytltContent = true;

  const { DEFAULTS, resolveLang, sameLanguage, langKey } = globalThis.YTLT;
  const Captions = globalThis.YTLTCaptions;
  const Speakers = globalThis.YTLTSpeakers;
  const AudioLib = globalThis.YTLTAudio;

  const TICK_MS = 120;
  const CHUNK_MAX_LINES = 30;
  const CHUNK_MAX_CHARS = 2500;
  const LOOKAHEAD_MS = 10 * 60 * 1000; // translate up to 10 minutes ahead
  const MAX_PARALLEL = 2;
  const CC_ATTEMPT_MS = 15000;

  const browserLang = () => resolveLang(navigator.language) || 'en';

  let settings = { ...DEFAULTS, targetLang: browserLang() };
  let alive = true;
  let timer = 0;

  // Page / player
  let videoId = null;
  let videoSince = 0;
  let player = null;
  let video = null;
  let overlay = null;
  let rows = null;
  let resizeObs = null;

  // Caption data
  const captured = new Map(); // videoId -> latest message from hook.js
  let track = null;
  let mode = 'idle';          // 'idle' | 'track' | 'live'
  let shownIdx = -1;
  let ccDoneFor = null;

  // Live mode
  const live = { text: '', changedAt: 0, shown: '', shownAt: 0, trans: '', busy: false, next: null, error: '' };
  const liveCache = new Map();

  // Voice-over
  const voice = { id: 0, spokenIdx: -1, pending: new Set(), ducked: false, saved: 1, duckedTo: -1,
    releaseTimer: 0, safetyTimer: 0, missing: false, fallback: '' };

  // ---------------------------------------------------------------------------
  // Messaging
  // ---------------------------------------------------------------------------
  function contextOk() {
    try { return alive && !!chrome.runtime && !!chrome.runtime.id; } catch { return false; }
  }

  function send(msg) {
    return new Promise((resolve) => {
      if (!contextOk()) { shutdown(); resolve(null); return; }
      try {
        chrome.runtime.sendMessage(msg, (res) => {
          const err = chrome.runtime.lastError;
          resolve(err ? { ok: false, error: err.message } : res);
        });
      } catch {
        shutdown();
        resolve(null);
      }
    });
  }

  // Extension reloaded or removed: clean up and stop.
  function shutdown() {
    if (!alive) return;
    alive = false;
    clearInterval(timer);
    unduck(true);
    if (overlay) overlay.remove();
    if (player) player.classList.remove('ytlt-hide-native');
  }

  // ---------------------------------------------------------------------------
  // Settings
  // ---------------------------------------------------------------------------
  function applySettings(next) {
    const prev = settings;
    settings = { ...DEFAULTS, ...next };
    if (!settings.targetLang) settings.targetLang = browserLang();
    styleOverlay();
    if (prev.targetLang !== settings.targetLang) onTargetChanged();
    if (!settings.enabled || !settings.voice) stopVoice(true);
    if (settings.enabled && !prev.enabled) { ccDoneFor = null; videoSince = Date.now(); }
    render();
  }

  chrome.storage.sync.get(DEFAULTS, (stored) => applySettings(stored || {}));
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync' || !alive) return;
    const next = { ...settings };
    for (const [key, change] of Object.entries(changes)) {
      next[key] = change.newValue === undefined ? DEFAULTS[key] : change.newValue;
    }
    applySettings(next);
  });

  function onTargetChanged() {
    stopVoice(true);
    voice.missing = false;
    voice.fallback = '';
    if (track) resetTranslations(track);
    live.shown = '';
    live.trans = '';
  }

  // ---------------------------------------------------------------------------
  // Captions captured by hook.js
  // ---------------------------------------------------------------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.__ytlt !== 'captions' || typeof d.body !== 'string') return;
    const id = d.videoId || pageVideoId() || '';
    captured.delete(id);
    captured.set(id, d);
    if (captured.size > 6) captured.delete(captured.keys().next().value);
    if (id && id === videoId) loadTrack(d);
  });
  window.postMessage({ __ytlt: 'replay' }, '*');

  function loadTrack(d) {
    const key = [d.videoId, d.lang, d.tlang, d.kind, d.name, d.body.length].join('|');
    if (track && track.key === key) return;
    const parsed = Captions.parse(d.body);
    if (!parsed.groups.length) return;
    stopVoice(true);
    track = {
      key,
      lang: d.tlang || d.lang,
      auto: d.kind === 'asr',
      groups: parsed.groups,
      gen: 0,
      speakerOf: new Map() // line index -> person id
    };
    resetPeople();
    resetTranslations(track);
    mode = 'track';
    shownIdx = -1;
    live.shown = '';
    live.trans = '';
    render();
  }

  function resetTranslations(t) {
    t.gen++;
    t.target = settings.targetLang;
    t.inflight = 0;
    t.error = '';
    t.detected = '';
    t.passthrough = sameLanguage(t.lang, t.target);
    t.trans = t.passthrough ? t.groups.map((g) => g.text) : new Array(t.groups.length).fill(null);
    t.chunks = makeChunks(t.groups);
    shownIdx = -1; // force a re-render on the next tick
  }

  function makeChunks(groups) {
    const chunks = [];
    const add = (from, to) => chunks.push({
      from, to, start: groups[from].start, end: groups[to - 1].end, state: 'todo', fails: 0, retryAt: 0
    });
    let from = 0;
    let chars = 0;
    for (let i = 0; i < groups.length; i++) {
      const len = groups[i].text.length;
      if (i > from && (i - from >= CHUNK_MAX_LINES || chars + len > CHUNK_MAX_CHARS)) {
        add(from, i);
        from = i;
        chars = 0;
      }
      chars += len;
    }
    if (from < groups.length) add(from, groups.length);
    return chunks;
  }

  // ---------------------------------------------------------------------------
  // Translation scheduling (track mode): nearest-to-playhead chunks first
  // ---------------------------------------------------------------------------
  function pump(t) {
    const tr = track;
    if (!tr || tr.passthrough || !settings.enabled) return;
    const now = Date.now();
    while (tr.inflight < MAX_PARALLEL) {
      const chunk = nextChunk(tr, t, now);
      if (!chunk) break;
      runChunk(tr, chunk);
    }
  }

  function nextChunk(tr, t, now) {
    const ready = (c) => c.state === 'todo' || (c.state === 'error' && c.retryAt <= now);
    const chunks = tr.chunks;
    let i = chunks.findIndex((c) => c.end >= t - 5000);
    if (i < 0) i = chunks.length;
    for (let k = i; k < chunks.length && chunks[k].start <= t + LOOKAHEAD_MS; k++) {
      if (ready(chunks[k])) return chunks[k];
    }
    for (let k = i - 1; k >= 0 && chunks[k].end >= t - 60000; k--) {
      if (ready(chunks[k])) return chunks[k];
    }
    return null;
  }

  async function runChunk(tr, chunk) {
    const gen = tr.gen;
    chunk.state = 'loading';
    tr.inflight++;
    const texts = tr.groups.slice(chunk.from, chunk.to).map((g) => g.text);
    const res = await send({ type: 'ytlt:translate', texts, target: tr.target });
    if (tr !== track || gen !== tr.gen) return; // track or language changed meanwhile
    tr.inflight--;
    if (res && res.ok && Array.isArray(res.translations) && res.translations.length === texts.length) {
      res.translations.forEach((text, i) => { tr.trans[chunk.from + i] = text || texts[i]; });
      chunk.state = 'done';
      tr.error = '';
      if (res.detected && !tr.detected) tr.detected = res.detected;
      if (shownIdx >= chunk.from && shownIdx < chunk.to) {
        render();
        speakCurrent();
      }
    } else {
      chunk.fails++;
      chunk.state = 'error';
      chunk.retryAt = Date.now() + Math.min(60000, 2000 * 2 ** chunk.fails);
      tr.error = (res && res.error) || 'Translation request failed';
    }
    if (video) pump(video.currentTime * 1000);
  }

  // ---------------------------------------------------------------------------
  // Live mode: translate the captions YouTube is drawing right now
  // ---------------------------------------------------------------------------
  function readOnScreenCaptions() {
    if (!player) return '';
    const root = player.querySelector('.ytp-caption-window-container');
    if (!root) return '';
    const lines = root.querySelectorAll('.caption-visual-line');
    const parts = lines.length
      ? Array.from(lines, (l) => l.textContent)
      : Array.from(root.querySelectorAll('.ytp-caption-segment'), (s) => s.textContent);
    return parts.join(' ').replace(/\s+/g, ' ').trim();
  }

  function pollLiveCaptions() {
    const text = captionsState() === false || isAdShowing() ? '' : readOnScreenCaptions();
    const now = Date.now();
    if (text !== live.text) { live.text = text; live.changedAt = now; }
    if (!text) {
      if (live.shown) { live.shown = ''; live.trans = ''; render(); }
      return;
    }
    if (mode === 'idle') mode = 'live';
    if (text === live.shown) return;
    // Auto-captions grow word by word: wait until the text settles (or the shown text gets stale).
    if (now - live.changedAt < 300 && now - live.shownAt < 1200) return;
    live.shown = text;
    live.shownAt = now;
    live.trans = liveCache.get(settings.targetLang + '\u0001' + text) || '';
    render();
    if (!live.trans) translateLive(text);
  }

  async function translateLive(text) {
    if (live.busy) { live.next = text; return; }
    live.busy = true;
    const target = settings.targetLang;
    const res = await send({ type: 'ytlt:translate', texts: [text], target });
    live.busy = false;
    if (res && res.ok && res.translations && res.translations[0]) {
      live.error = '';
      liveCache.set(target + '\u0001' + text, res.translations[0]);
      if (liveCache.size > 400) liveCache.delete(liveCache.keys().next().value);
      if (live.shown === text && target === settings.targetLang) {
        live.trans = res.translations[0];
        render();
      }
    } else if (res) {
      live.error = res.error || 'Translation request failed';
    }
    const next = live.next;
    live.next = null;
    if (next && next === live.shown && !live.trans) translateLive(next);
  }

  // ---------------------------------------------------------------------------
  // Page, player and overlay
  // ---------------------------------------------------------------------------
  function pageVideoId() {
    const url = new URL(location.href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const m = url.pathname.match(/^\/(?:embed|shorts|live)\/([\w-]{6,})/);
    return m ? m[1] : null;
  }

  function findPlayer() {
    const preferred = location.pathname.startsWith('/shorts/') ? '#shorts-player' : '#movie_player';
    const p = document.querySelector(preferred) || document.querySelector('.html5-video-player');
    const v = p && p.querySelector('video');
    return v ? { p, v } : null;
  }

  function attach() {
    const found = findPlayer();
    if (!found) return false;
    if (found.p !== player) {
      if (resizeObs) resizeObs.disconnect();
      if (overlay) overlay.remove();
      if (player) player.classList.remove('ytlt-hide-native');
      player = found.p;
      buildOverlay();
      resizeObs = new ResizeObserver(styleOverlay);
      resizeObs.observe(player);
    } else if (!overlay.isConnected) {
      player.appendChild(overlay);
    }
    if (found.v !== video) {
      unbindVideo();
      video = found.v;
      bindVideo();
    }
    return true;
  }

  function buildOverlay() {
    overlay = document.createElement('div');
    overlay.className = 'ytlt-overlay';
    const makeRow = (cls) => {
      const row = document.createElement('div');
      row.className = 'ytlt-row ' + cls;
      row.hidden = true;
      const span = document.createElement('span');
      span.className = 'ytlt-text';
      row.appendChild(span);
      overlay.appendChild(row);
      return { row, span, text: '' };
    };
    rows = { orig: makeRow('ytlt-orig'), trans: makeRow('ytlt-trans') };
    player.appendChild(overlay);
    styleOverlay();
  }

  function styleOverlay() {
    if (!overlay || !player) return;
    const h = player.clientHeight || 360;
    const px = Math.max(12, Math.min(54, h * 0.043)) * (Number(settings.fontScale) || 1);
    overlay.style.setProperty('--ytlt-font', px.toFixed(1) + 'px');
    overlay.style.setProperty('--ytlt-bottom', (Number(settings.position) || 0) + '%');
  }

  function isAdShowing() {
    return !!player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting'));
  }

  /** true/false = CC button pressed or not; null = no CC button (no captions or no controls). */
  function captionsState() {
    const btn = player && player.querySelector('.ytp-subtitles-button');
    if (!btn || btn.style.display === 'none') return null;
    const pressed = btn.getAttribute('aria-pressed');
    return pressed === 'true' ? true : pressed === 'false' ? false : null;
  }

  function autoEnableCaptions() {
    if (!settings.autoCC || ccDoneFor === videoId || !video) return;
    const since = Date.now() - videoSince;
    if (since > CC_ATTEMPT_MS) { ccDoneFor = videoId; return; }
    if (since < 800 || video.readyState < 1 || isAdShowing()) return;
    const btn = player.querySelector('.ytp-subtitles-button');
    if (!btn || btn.style.display === 'none' || btn.getAttribute('aria-disabled') === 'true') return;
    if (btn.getAttribute('aria-pressed') === 'false') btn.click();
    ccDoneFor = videoId;
  }

  const norm = (s) => s.toLowerCase().replace(/[\s.,!?;:'"…。！？、，]+/g, '');

  function setRow(r, text, pending) {
    if (r.text !== text) { r.span.textContent = text; r.text = text; }
    r.row.hidden = !text;
    r.row.classList.toggle('ytlt-pending', !!pending);
  }

  function render() {
    if (!overlay || !rows) return;
    let orig = '';
    let trans = '';
    if (settings.enabled && videoId && !isAdShowing() && captionsState() !== false) {
      if (mode === 'track' && track && shownIdx >= 0) {
        orig = track.groups[shownIdx].text;
        trans = track.trans[shownIdx] || '';
      } else if (mode === 'live') {
        orig = live.shown;
        trans = live.trans;
      }
    }
    const pending = !!orig && !trans;
    const same = !!trans && norm(trans) === norm(orig);
    const showOrig = !!orig && (pending || (settings.display === 'dual' && !same));
    setRow(rows.orig, showOrig ? orig : '', pending);
    setRow(rows.trans, trans, false);
    overlay.classList.toggle('ytlt-visible', showOrig || !!trans);
    syncNativeCaptions();
  }

  function syncNativeCaptions() {
    if (!player) return;
    const hide = alive && settings.enabled && mode !== 'idle' && !isAdShowing();
    if (player.classList.contains('ytlt-hide-native') !== hide) player.classList.toggle('ytlt-hide-native', hide);
  }

  // ---------------------------------------------------------------------------
  // Voice-over
  // ---------------------------------------------------------------------------
  function estimateSpeechMs(text) {
    let ms = 250;
    for (const ch of text) {
      ms += /[぀-ヿ㐀-鿿가-힯]/.test(ch) ? 150 : /\s/.test(ch) ? 30 : 62;
    }
    return ms;
  }

  // ---------------------------------------------------------------------------
  // Different voice per person: listen to the start of each line, recognise the speaker
  // by voiceprint, and read their lines with "their" voice.
  // ---------------------------------------------------------------------------
  const LISTEN_MS = 1200;
  const tap = AudioLib.createAudioTap();
  const people = { tracker: Speakers.createTracker(), decision: null, refining: false, pool: null, poolKey: '', error: '' };

  function multiVoiceOn() {
    return !!(settings.voice && settings.multiVoice && settings.enabled && mode === 'track' && track && video);
  }

  function resetPeople() {
    people.tracker = Speakers.createTracker();
    people.decision = null;
    people.error = '';
    if (track) track.speakerOf = new Map();
  }

  function currentPiper() {
    if (settings.voiceEngine !== 'piper' || !track) return null;
    return (settings.piperVoices || {})[langKey(track.target)] || null;
  }

  /** Speaker numbers of the chosen neural voice, with how high/deep each sounds (profiled once). */
  function ensurePool(piper) {
    if (people.poolKey === piper.key) return;
    people.poolKey = piper.key;
    const sids = Speakers.spreadPool(piper.speakers, piper.speaker || 0, 24);
    people.pool = sids.map((sid) => ({ sid, f0: 0 }));
    send({ type: 'ytlt:profile', piper, sids }).then((res) => {
      if (people.poolKey === piper.key && res && res.ok && res.profile && res.profile.length) people.pool = res.profile;
    });
  }

  function giveVoice(person, piper) {
    if (piper && piper.speakers > 1) {
      ensurePool(piper);
      const used = new Set(people.tracker.people
        .filter((p) => p !== person && p.voice && p.voice.key === piper.key).map((p) => p.voice.sid));
      const sid = Speakers.pickVoice(people.pool || [], people.tracker.pitchOf(person), used, person.skip || 0);
      person.voice = { key: piper.key, sid: sid == null ? piper.speaker || 0 : sid };
    } else {
      person.voice = { key: '', index: person.id };
    }
  }

  /** What to send to the background for `person` (null = the normal single voice). */
  function voiceFor(person) {
    const piper = currentPiper();
    if (!person || !multiVoiceOn()) return { piper };
    if (piper && piper.speakers > 1) {
      if (!person.voice || person.voice.key !== piper.key) giveVoice(person, piper);
      return { piper: { ...piper, speaker: person.voice.sid } };
    }
    // System voices rotate per person; a single-speaker neural voice stays the same for all.
    return { piper, voiceIndex: person.id + (person.skip || 0) };
  }

  function listenThenSpeak(idx) {
    const g = track.groups[idx];
    const listen = Math.min(LISTEN_MS, Math.max(700, (g.end - g.start) * 0.5));
    people.decision = { idx, from: g.start, to: g.start + listen, at: g.start + listen + 300 };
    // Meanwhile prepare the line with the likeliest voice (whoever spoke last).
    const v = voiceFor(people.tracker.last);
    if (v.piper && track.trans[idx]) {
      send({ type: 'ytlt:prepare', text: track.trans[idx], lang: track.target, baseRate: Number(settings.voiceRate) || 1, ...v });
    }
  }

  async function decide(d) {
    people.decision = null;
    const tr = track;
    let person = null;
    const pcm = tap.extract(d.from, d.to);
    if (pcm) {
      const res = await send({ type: 'ytlt:embed', audio: AudioLib.encodePcm(pcm) });
      if (tr !== track) return;
      if (res && res.ok && res.vector) {
        const r = people.tracker.classify(Float32Array.from(res.vector), res.f0 || 0);
        person = r.person;
        if (r.isNew) giveVoice(person, currentPiper());
        people.error = '';
      } else if (res && !res.ok) {
        people.error = res.error || 'voice engine error';
      }
    } else if (tap.error) {
      people.error = tap.error;
    }
    if (!person) person = people.tracker.fallback(); // silence/music: assume the last speaker
    tr.speakerOf.set(d.idx, person.id);
    if (shownIdx === d.idx) speakLine(d.idx, person, true);
  }

  /** After a line ends, use its full audio to sharpen that person's voiceprint. */
  function refineLine(idx) {
    const tr = track;
    const id = tr.speakerOf.get(idx);
    const g = tr.groups[idx];
    if (id === undefined || people.refining || g.end - g.start < 1800) return;
    const pcm = tap.extract(g.start, Math.min(g.end, g.start + 6000), 1500);
    if (!pcm) return;
    people.refining = true;
    send({ type: 'ytlt:embed', audio: AudioLib.encodePcm(pcm) }).then((res) => {
      people.refining = false;
      const person = people.tracker.people[id];
      if (tr === track && person && person.print && res && res.ok && res.vector) {
        people.tracker.refine(person, Float32Array.from(res.vector), res.f0 || 0);
      }
    });
  }

  function speakCurrent() {
    if (!settings.voice || !settings.enabled || mode !== 'track' || !track || !video ||
        video.paused || isAdShowing() || captionsState() === false) return;
    const idx = shownIdx;
    if (idx < 0 || voice.spokenIdx === idx) return;
    if (!track.trans[idx]) return;
    voice.spokenIdx = idx;
    if (multiVoiceOn()) {
      tap.attach(video);
      const known = track.speakerOf.get(idx);
      if (known === undefined) { listenThenSpeak(idx); return; }
      speakLine(idx, people.tracker.people[known], false);
      return;
    }
    speakLine(idx, null, false);
  }

  function speakLine(idx, person, late) {
    if (!video || video.paused || !track) return;
    const text = track.trans[idx];
    if (!text) return;
    const g = track.groups[idx];
    const now = video.currentTime * 1000;
    const speed = video.playbackRate || 1;
    const remaining = (g.end - now) / speed;
    const progress = (now - g.start) / Math.max(1, g.end - g.start);
    // Too late to start this line? (After listening first we accept a later start.)
    if (late ? remaining < 600 : progress > 0.5 && remaining < 1500) return;

    // Speed up for long lines, but never past the user's maximum.
    const natural = estimateSpeechMs(text);
    const base = Number(settings.voiceRate) || 1;
    const maxRate = Math.max(base, Number(settings.voiceMaxRate) || 1.4);
    const rate = Math.min(maxRate, Math.max(base, natural / Math.max(remaining, 700)));
    // If the previous line is still being read, let it finish and queue this one;
    // if we're already a line behind, cut in so the voice doesn't drift away from the video.
    const enqueue = voice.pending.size === 1;
    if (!enqueue) voice.pending.clear();
    const id = ++voice.id;
    voice.pending.add(id);
    duck();
    clearTimeout(voice.safetyTimer);
    voice.safetyTimer = setTimeout(() => { voice.pending.clear(); unduck(false); }, (natural / rate) * 2 + 4000);
    const lang = langKey(track.target);
    const voiceName = (settings.voiceNames || {})[lang] || '';
    const v = voiceFor(person);
    send({ type: 'ytlt:speak', id, text, lang: track.target, rate, baseRate: base, enqueue, voiceName, ...v }).then((res) => {
      if (res && res.ok) {
        voice.fallback = res.fallback || '';
        return;
      }
      voice.pending.delete(id);
      if (res && res.error === 'no-voice') voice.missing = true;
      if (!voice.pending.size) unduck(true);
    });
    // Neural voices take a moment to generate: prepare the next line while this one plays
    // (with its known speaker's voice, or this speaker's as the best guess).
    const nextText = track.trans[idx + 1];
    const nextKnown = track.speakerOf.get(idx + 1);
    const next = nextKnown !== undefined ? voiceFor(people.tracker.people[nextKnown]) : v;
    if (nextText && next.piper) send({ type: 'ytlt:prepare', text: nextText, lang: track.target, baseRate: base, ...next });
  }

  function stopVoice(immediate) {
    voice.id++;
    clearTimeout(voice.safetyTimer);
    if (voice.pending.size) send({ type: 'ytlt:stopSpeak' });
    voice.pending.clear();
    unduck(immediate);
  }

  function duck() {
    clearTimeout(voice.releaseTimer);
    if (!video) return;
    if (!voice.ducked) { voice.saved = video.volume; voice.ducked = true; }
    const level = Math.min(1, Math.max(0, Number(settings.voiceDuck)));
    video.volume = voice.saved * (Number.isFinite(level) ? level : 0.25);
    voice.duckedTo = video.volume;
  }

  function unduck(immediate) {
    clearTimeout(voice.releaseTimer);
    const restore = () => {
      if (!voice.ducked) return;
      voice.ducked = false;
      // Leave the volume alone if the user changed it while the voice was speaking.
      if (video && Math.abs(video.volume - voice.duckedTo) < 0.02) video.volume = voice.saved;
    };
    if (immediate) restore();
    else voice.releaseTimer = setTimeout(restore, 350);
  }

  const onSeeking = () => { stopVoice(false); voice.spokenIdx = -1; people.decision = null; };
  const onPause = () => { stopVoice(false); voice.spokenIdx = -1; };
  const onPlay = () => { voice.spokenIdx = -1; speakCurrent(); };

  function bindVideo() {
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('pause', onPause);
    video.addEventListener('play', onPlay);
  }

  function unbindVideo() {
    if (!video) return;
    stopVoice(true);
    tap.detach();
    video.removeEventListener('seeking', onSeeking);
    video.removeEventListener('pause', onPause);
    video.removeEventListener('play', onPlay);
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  function onVideoChange(id) {
    videoId = id;
    videoSince = Date.now();
    stopVoice(true);
    track = null;
    mode = 'idle';
    shownIdx = -1;
    ccDoneFor = null;
    Object.assign(live, { text: '', shown: '', trans: '', next: null, error: '' });
    resetPeople();
    tap.detach();
    render();
    if (id && captured.has(id)) loadTrack(captured.get(id));
  }

  function tick() {
    if (!contextOk()) { shutdown(); return; }
    const id = pageVideoId();
    if (id !== videoId) onVideoChange(id);
    if (!settings.enabled || !videoId || !attach()) return;
    autoEnableCaptions();
    if (mode === 'track' && track) {
      const t = video.currentTime * 1000;
      const idx = captionsState() === false || isAdShowing() ? -1 : Captions.findGroupIndex(track.groups, t);
      if (idx !== shownIdx) {
        const prev = shownIdx;
        shownIdx = idx;
        render();
        if (prev >= 0 && multiVoiceOn()) refineLine(prev);
        speakCurrent();
      }
      if (multiVoiceOn()) {
        if (!video.paused) tap.attach(video);
        if (people.decision && t >= people.decision.at) decide(people.decision);
      } else {
        tap.detach();
      }
      pump(t);
    } else {
      pollLiveCaptions();
    }
    syncNativeCaptions();
  }

  timer = setInterval(tick, TICK_MS);
  document.addEventListener('yt-navigate-finish', tick);

  // ---------------------------------------------------------------------------
  // Popup status + TTS callbacks
  // ---------------------------------------------------------------------------
  function status() {
    const btn = player && player.querySelector('.ytp-subtitles-button');
    return {
      enabled: settings.enabled,
      target: settings.targetLang,
      videoId,
      mode,
      source: track ? track.lang : '',
      detected: track ? track.detected : '',
      auto: !!(track && track.auto),
      passthrough: !!(track && track.passthrough),
      total: track ? track.groups.length : 0,
      translated: track ? track.trans.reduce((n, x) => n + (x ? 1 : 0), 0) : 0,
      error: (mode === 'track' ? track && track.error : live.error) || '',
      cc: captionsState(),
      hasCaptions: btn ? btn.style.display !== 'none' : null,
      voice: settings.voice,
      voiceMissing: voice.missing,
      voiceFallback: voice.fallback,
      multiVoice: multiVoiceOn(),
      peopleError: people.error,
      people: multiVoiceOn() ? people.tracker.people.map((p) => ({
        id: p.id,
        pitch: Speakers.pitchLabel(people.tracker.pitchOf(p)),
        voice: p.voice && p.voice.sid != null ? `speaker ${p.voice.sid + 1}` : `system voice ${p.id + 1}`,
        lines: p.n
      })) : []
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !alive) return;
    if (msg.type === 'ytlt:ttsDone') {
      if (voice.pending.delete(msg.id) && !voice.pending.size) unduck(false);
      return;
    }
    // Only frames that are showing a video answer, so the popup hears from the right one.
    if (msg.type === 'ytlt:status' && videoId) sendResponse(status());
    // Popup: "try another voice" for one person.
    if (msg.type === 'ytlt:reroll' && videoId) {
      const person = people.tracker.people[msg.id];
      if (person) {
        person.skip = (person.skip || 0) + 1;
        giveVoice(person, currentPiper());
      }
      sendResponse(status());
    }
  });
})();
