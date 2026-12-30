/* Live Translate for YouTube – content script (isolated world).

   Two ways of getting captions:
   - "track" mode (preferred): hook.js hands us the full caption track YouTube's player
     downloaded. We regroup it into sentences, translate ahead of the playhead in batches
     and show each translation exactly in sync with the video.
   - "live" mode (fallback, e.g. live streams): read the captions YouTube is currently
     drawing on screen and translate them as they change.
   - "listen" mode (opt-in, videos without any captions): listen to the video's sound,
     turn speech into text on this computer (Whisper, in the offscreen page) and translate
     that. Lines appear a few seconds after they are spoken.
   - "ocr" mode (opt-in, subtitles burned into the picture): read the bottom of the video
     picture a few times a second (PaddleOCR, in the offscreen page) and translate the
     subtitles it finds. Also used instead of YouTube's auto-generated captions when the
     picture has subtitles, since those are usually better. */
(() => {
  'use strict';
  if (window.__ytltContent) return;
  window.__ytltContent = true;

  const { DEFAULTS, resolveLang, sameLanguage, langKey, whisperLang, fontStack } = globalThis.YTLT;
  const Captions = globalThis.YTLTCaptions;
  const Listen = globalThis.YTLTListen;
  const Audio16 = globalThis.YTLTAudio;
  const Ocr = globalThis.YTLTOcr;

  const TICK_MS = 120;
  const CHUNK_MAX_LINES = 30;
  const CHUNK_MAX_CHARS = 2500;
  const LOOKAHEAD_MS = 10 * 60 * 1000; // translate up to 10 minutes ahead
  const MAX_PARALLEL = 2;
  const CC_ATTEMPT_MS = 15000;
  const MAX_BEHIND_MS = 20000; // the voice may run this far behind before it skips lines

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
  let mode = 'idle';          // 'idle' | 'track' | 'live' | 'listen' | 'ocr'
  let shownIdx = -1;
  let shownUntil = 0; // keep a brief caption on screen until then
  let ccDoneFor = null;

  // Live mode
  const live = { text: '', changedAt: 0, shown: '', shownAt: 0, trans: '', busy: false, next: null, error: '' };
  const liveCache = new Map();

  // Listen mode
  const LISTEN_AFTER_MS = 3500;   // no CC button this long after the video starts -> listen
  const LISTEN_FALLBACK_MS = 9000; // CC button but still no captions after this long -> listen
  const LISTEN_NOTICE = '🎧 No captions: listening to the video (experimental). Captions will run a few seconds behind the speaker.';
  const listen = {
    tap: null, model: '', state: '', error: '', device: '', ms: 0, checkedAt: 0,
    cursor: null, busy: false, gen: 0, lines: [], shown: -1, skipped: 0, next: 0, since: 0,
    interim: null, interimLen: 0, transCache: new Map()
  };

  // Burned-in subtitles (OCR)
  const OCR_BAND = 0.38;       // bottom part of the picture that is read
  const OCR_EVERY_MS = 250;    // at most this often
  const OCR_AFTER_MS = 2000;   // no CC button this long after the video starts -> read the picture
  const OCR_PROBE_MS = 30000;  // with auto-generated captions: look for subtitles in the picture this long
  const OCR_NOTICE = '📝 Reading the hard-coded subtitles (experimental).';
  const ocr = {
    tracker: null, busy: false, lastAt: 0, sig: null, sigAt: 0, gen: 0, state: '', checkedAt: 0, script: '',
    error: '', ms: 0, device: '', cur: null, held: null, holdUntil: 0, total: 0, since: 0, found: 0, canvas: null, small: null,
    noticeUntil: 0
  };

  // Voice-over
  const voice = { id: 0, ends: {}, lines: new Map(), spokenIdx: -1, pending: new Map(), ducked: false, saved: 1, duckedTo: -1,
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
    if (prev.ocrLine !== settings.ocrLine && ocr.tracker) { ocr.tracker.reset(); ocr.cur = null; ocr.sig = null; } // read the chosen line from now on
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
    for (const line of listen.lines) line.trans = '';
    if (listen.shown >= 0) translateListen(listen.lines[listen.shown]);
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
      gen: 0
    };
    resetTranslations(track);
    // The picture's subtitles took over from auto-generated captions: keep them. Real captions win otherwise.
    if (mode === 'ocr' && track.auto && ocr.found >= 2) { render(); return; }
    if (mode === 'ocr') stopOcr();
    stopListening();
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
  // Listen mode: speech recognition for videos without captions
  // ---------------------------------------------------------------------------
  function shouldListen() {
    if (!(settings.listen || settings.ocr) || mode !== 'idle' || !video || video.paused || isAdShowing()) return false;
    const since = Date.now() - videoSince;
    // Subtitles in the picture can be short: start reading sooner than Listen mode would.
    if (since > (settings.ocr ? OCR_AFTER_MS : LISTEN_AFTER_MS) && captionsState() === null) return true;
    return since > LISTEN_FALLBACK_MS && !live.text;
  }

  function stopListening() {
    if (listen.tap) listen.tap.detach();
    listen.tap = null;
    listen.gen++;
    listen.busy = false;
    listen.cursor = null;
    listen.lines = [];
    listen.total = 0;
    listen.interim = null;
    listen.inflight = null;
    listen.interimLen = 0;
    listen.shown = -1;
    listen.next = 0;
    listen.error = '';
    listen.skipped = 0;
    if (mode === 'listen') mode = 'idle';
  }

  async function checkListenModel() {
    listen.checkedAt = Date.now();
    listen.model = settings.listenModel;
    listen.state = 'checking';
    const res = await send({ type: 'ytlt:listen', cmd: 'stored' });
    if (mode !== 'listen') return;
    if (!res || !res.ok) { listen.state = 'error'; listen.error = (res && res.error) || 'Speech recognition unavailable'; return; }
    listen.state = res.stored.includes(settings.listenModel) ? 'ready' : 'missing';
    if (listen.state === 'ready') listen.error = '';
  }

  function pollListen() {
    if (!listen.tap) listen.tap = Audio16.createAudioTap();
    if (!listen.tap.attach(video)) { listen.error = 'Can\'t hear this video: ' + listen.tap.error; return; }
    if (listen.model !== settings.listenModel || (listen.state !== 'ready' && listen.state !== 'checking' &&
        Date.now() - listen.checkedAt > 5000)) checkListenModel();
    if (listen.state !== 'ready' || isAdShowing()) return;
    if (listen.busy && !(listen.inflight && listen.inflight.interim)) return;

    const now = video.currentTime * 1000;
    const speed = video.playbackRate || 1;
    if (listen.cursor == null || listen.cursor > now) listen.cursor = now;
    if (now - listen.cursor > 25000) { listen.cursor = now - 2000; listen.skipped++; } // can't keep up: skip ahead
    const pcm = listen.tap.extract(listen.cursor, now, 0);
    if (!pcm) return;
    const rate = Audio16.RATE;
    // Paused or ended: whatever is left is a whole piece (e.g. the video's last sentence).
    const flush = video.paused && pcm.length >= rate * 0.6;
    if (!flush && pcm.length < rate * 1.2) return;
    if (!flush && pcm.length > rate * 3 && Listen.isSilent(pcm, rate)) { listen.cursor = now - 300; return; }
    const cut = flush ? pcm.length : Listen.findCut(pcm, rate);
    const start = listen.cursor;
    // A live-text run that heard everything up to `cut` (only quiet between) can serve as the final line:
    // no second run, so the line and its voice come sooner.
    const covers = (x) => x && x.start === start && Listen.quietBetween(pcm, rate, x.len, cut);

    if (listen.busy) {
      const f = listen.inflight;
      if (cut > 0 && covers(f)) {
        f.finalEnd = start + (cut / rate) * 1000 * speed;
        listen.cursor = f.finalEnd;
        listen.interimLen = 0;
      }
      return;
    }

    if (cut <= 0) {
      // Mid-sentence: show what has been said so far, refreshed as more is said. When the speaker
      // starts pausing, refresh at once: that run hears the whole sentence and usually becomes the final line.
      const step = Math.min(1.2, Math.max(0.4, ((listen.ms || 800) / 1000) * 1.2));
      const grown = pcm.length - listen.interimLen;
      const pausing = grown >= rate * 0.15 && Listen.endsQuiet(pcm, rate);
      if ((grown >= rate * step || pausing) && Listen.hasSpeech(pcm, rate)) {
        listen.interimLen = pcm.length;
        transcribe(pcm, start, now, true);
      }
      return;
    }
    const end = start + (cut / rate) * 1000 * speed;
    listen.cursor = end;
    listen.interimLen = 0;
    if (covers(listen.interim)) { finalizeLine(start, end, listen.interim.text, now); return; }
    const piece = pcm.subarray(0, cut);
    if (Listen.hasSpeech(piece, rate)) transcribe(piece, start, end);
  }

  async function transcribe(pcm, start, end, interim) {
    const sentAt = video ? video.currentTime * 1000 : 0;
    const gen = listen.gen;
    listen.busy = true;
    const job = { start, len: pcm.length, interim: !!interim, finalEnd: null };
    listen.inflight = job;
    const res = await send({
      type: 'ytlt:listen', cmd: 'transcribe', model: settings.listenModel, device: settings.listenDevice,
      pcm: Audio16.encodePcm(pcm), language: whisperLang(settings.listenLang)
    });
    if (gen !== listen.gen) return;
    listen.busy = false;
    listen.inflight = null;
    if (!res || !res.ok) { listen.error = (res && res.error) || 'Speech recognition failed'; return; }
    listen.error = '';
    listen.ms = res.ms || 0;
    listen.device = res.device || '';
    listen.threads = res.threads || 1;
    listen.lastText = res.text;
    const text = Listen.cleanText(res.text);
    const prev = listen.interim && listen.interim.start === start ? listen.interim : null;

    // The sentence ended while this live-text run was going, and the run heard all of it.
    if (job.finalEnd != null) { finalizeLine(start, job.finalEnd, text, sentAt); return; }

    if (interim) {
      if (listen.cursor !== start || !text) return; // the sentence was finished meanwhile, or nothing yet
      const line = { start, end, len: pcm.length, text, trans: prev ? prev.trans : '', interim: true, lagged: !!(prev && prev.lagged) };
      listen.interim = line;
      noteLag(line);
      translateListen(line);
      render();
      return;
    }

    finalizeLine(start, end, text, sentAt);
  }

  /** A finished line: replaces the live text for the same sentence, then is translated (and spoken). */
  function finalizeLine(start, end, text, sentAt) {
    const prev = listen.interim && listen.interim.start === start ? listen.interim : null;
    if (prev) listen.interim = null;
    if (!text) { if (prev) render(); return; }
    const line = { start, end, text, trans: '', at: Date.now(), spoken: false, lagged: !!(prev && prev.lagged),
      t: { sent: sentAt, final: video ? video.currentTime * 1000 : 0 } };
    listen.lines.push(line);
    listen.total = (listen.total || 0) + 1;
    if (listen.lines.length > 60) { listen.lines.shift(); listen.next = Math.max(0, listen.next - 1); }
    if (prev) { listen.next = listen.lines.length; listen.since = Date.now(); } // replaces the live text in place
    translateListen(line);
  }

  async function translateListen(line) {
    const target = settings.targetLang;
    const cached = listen.transCache.get(target + '\u0001' + line.text);
    if (settings.listenLang && sameLanguage(settings.listenLang, target)) {
      line.trans = line.text;
    } else if (cached) {
      line.trans = cached;
    } else {
      const res = await send({ type: 'ytlt:translate', texts: [line.text], target });
      if (target !== settings.targetLang) return;
      if (!res || !res.ok || !res.translations || !res.translations[0]) {
        listen.error = (res && res.error) || 'Translation request failed';
        if (!line.trans) line.trans = line.text;
      } else {
        line.trans = res.translations[0];
        listen.transCache.set(target + '\u0001' + line.text, line.trans);
        if (listen.transCache.size > 300) listen.transCache.delete(listen.transCache.keys().next().value);
      }
    }
    if (line.interim) {
      if (listen.interim === line) render();
      // Live text is never spoken, but a neural voice can already make its audio: when the final line
      // reads the same (usual), the voice starts at once.
      const piper = settings.voice && currentPiper();
      if (piper && listen.interim === line && line.trans && line.trans !== line.prepared) {
        line.prepared = line.trans;
        send({ type: 'ytlt:prepare', text: line.trans, lang: settings.targetLang, baseRate: Number(settings.voiceRate) || 1, piper });
      }
      return;
    }
    if (listen.lines[listen.shown] === line) render();
    // Speak it only while it is the newest line; older ones are already out of date.
    if (listen.lines[listen.lines.length - 1] === line && !line.spoken) {
      line.spoken = true;
      if (line.t) line.t.speak = video ? video.currentTime * 1000 : 0;
      if (settings.voice && video && !video.paused) {
        speakText(line.trans, Math.max(1200, (line.end - line.start) / (video.playbackRate || 1)), null, line);
      }
    }
  }

  // How late captions appear (video time), for the status/debug view: from a line's first and last word.
  const lags = [];
  function noteLag(line) {
    if (!video || !line || line.lagged) return;
    line.lagged = true;
    const t = video.currentTime * 1000;
    lags.push([t - line.start, t - line.end]);
    if (lags.length > 20) lags.shift();
  }
  const voiceLags = [];
  const steps = []; // [wait before final run, final run, translate, voice start] per line
  function noteVoiceLag(line) {
    if (!video || !line) return;
    const now = video.currentTime * 1000;
    voiceLags.push([now - line.end, now - line.start]); // from the end / start of the spoken phrase to our voice starting
    if (line.t) {
      const t = line.t;
      steps.push([t.sent - line.end, t.final - t.sent, (t.speak || now) - t.final, now - (t.speak || now)]);
      if (steps.length > 20) steps.shift();
    }
    if (voiceLags.length > 20) voiceLags.shift();
  }
  function lagSummary() {
    if (!lags.length) return null;
    const avg = (k) => Math.round(lags.reduce((n, l) => n + l[k], 0) / lags.length);
    const vavg = (k) => (voiceLags.length ? Math.round(voiceLags.reduce((a, b) => a + b[k], 0) / voiceLags.length) : null);
    const voiceAfterSentence = vavg(0);
    const voiceAfterStart = vavg(1);
    const step = (k) => (steps.length ? Math.round(steps.reduce((n, x) => n + x[k], 0) / steps.length) : null);
    return { fromFirstWord: avg(0), fromLastWord: avg(1), n: lags.length, voiceAfterSentence, voiceAfterStart, voiceN: voiceLags.length,
      voiceSteps: { waitForFinalRun: step(0), finalRun: step(1), translate: step(2), voiceStart: step(3) } };
  }

  /** Which listened line to show now. Lines are shown in order, each for about as long as it took
      to say; when several arrive at once each still gets a moment, and we jump ahead if far behind. */
  function listenIndex() {
    const lines = listen.lines;
    const now = Date.now();
    const cur = listen.next - 1; // line currently (or last) on screen
    if (listen.next < lines.length && (cur < 0 || now - listen.since >= 1500)) {
      if (lines.length - listen.next > 2) listen.next = lines.length - 2; // far behind: skip to the recent ones
      listen.next++;
      listen.since = now;
      noteLag(lines[listen.next - 1]);
    }
    const i = listen.next - 1;
    if (i < 0 || i >= lines.length) return -1;
    const line = lines[i];
    const speed = (video && video.playbackRate) || 1;
    const showFor = Math.max(2500, (line.end - line.start) / speed + 1500);
    return now - listen.since < showFor || (video && video.paused) ? i : -1;
  }

  // ---------------------------------------------------------------------------
  // OCR mode: subtitles burned into the video picture
  // ---------------------------------------------------------------------------
  function stopOcr() {
    ocr.gen++;
    ocr.busy = false;
    ocr.cur = null;
    ocr.found = 0;
    ocr.sig = null;
    ocr.error = '';
    ocr.total = 0;
    ocr.tracker = null;
    if (mode === 'ocr') mode = 'idle';
  }

  async function checkOcrModel() {
    ocr.checkedAt = Date.now();
    ocr.script = settings.ocrScript;
    ocr.state = 'checking';
    const res = await send({ type: 'ytlt:ocr', cmd: 'stored' });
    if (!res || !res.ok) { ocr.state = 'error'; ocr.error = (res && res.error) || 'Subtitle reader unavailable'; return; }
    ocr.state = res.stored.includes(settings.ocrScript) ? 'ready' : 'missing';
    if (ocr.state === 'ready') ocr.error = '';
  }

  /** The bottom of the current video frame as a JPEG data: URL, plus a tiny grey thumbnail to spot changes. */
  function grabBand() {
    const vw = video.videoWidth, vh = video.videoHeight;
    if (!vw || !vh) return null;
    const scale = Math.min(1, 1280 / vw);
    const w = Math.round(vw * scale), h = Math.round(vh * OCR_BAND * scale);
    if (!ocr.canvas) {
      ocr.canvas = document.createElement('canvas');
      ocr.small = document.createElement('canvas');
      ocr.small.width = 96;
      ocr.small.height = 24;
    }
    const c = ocr.canvas;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(video, 0, vh * (1 - OCR_BAND), vw, vh * OCR_BAND, 0, 0, w, h);
    const sg = ocr.small.getContext('2d', { willReadFrequently: true });
    sg.drawImage(c, 0, 0, 96, 24);
    const px = sg.getImageData(0, 0, 96, 24).data;
    const sig = new Uint8Array(96 * 24);
    for (let i = 0; i < sig.length; i++) sig[i] = (px[4 * i] * 3 + px[4 * i + 1] * 6 + px[4 * i + 2]) / 10;
    return { url: c.toDataURL('image/jpeg', 0.92), sig };
  }

  /** Read the picture. `probe`: only looking for subtitles (YouTube's auto captions still show). */
  function pollOcr(probe) {
    if (ocr.script !== settings.ocrScript || (ocr.state !== 'ready' && ocr.state !== 'checking' &&
        Date.now() - ocr.checkedAt > 5000)) checkOcrModel();
    if (ocr.state !== 'ready' || ocr.busy || isAdShowing() || !video || video.seeking) return;
    const now = Date.now();
    if (now - ocr.lastAt < (probe ? 1000 : OCR_EVERY_MS)) return;
    let grab;
    try {
      grab = grabBand();
    } catch (e) {
      ocr.error = 'Can\'t read this video\'s picture: ' + ((e && e.message) || e);
      return;
    }
    if (!grab) return;
    // Same picture as last time (paused, or a still scene): nothing new to read, but look again now and then.
    if (ocr.sig && now - ocr.sigAt < 2000) {
      let diff = 0;
      for (let i = 0; i < grab.sig.length; i++) diff += Math.abs(grab.sig[i] - ocr.sig[i]);
      if (diff / grab.sig.length < 1.5) return;
    }
    ocr.sig = grab.sig;
    ocr.sigAt = now;
    ocr.lastAt = now;
    readPicture(grab.url, probe);
  }

  async function readPicture(image, probe) {
    const gen = ocr.gen;
    ocr.busy = true;
    const res = await send({ type: 'ytlt:ocr', cmd: 'read', script: settings.ocrScript, device: settings.listenDevice, image });
    if (gen !== ocr.gen) return;
    ocr.busy = false;
    if (!res || !res.ok) { ocr.error = (res && res.error) || 'Subtitle reading failed'; return; }
    ocr.error = '';
    ocr.ms = res.ms || 0;
    ocr.device = res.device || '';
    if (!ocr.tracker) ocr.tracker = Ocr.createTracker();
    // Boxes -> fractions of the whole frame.
    const lines = (res.lines || []).map((l) => ({
      text: l.text,
      score: l.score,
      box: {
        x: l.box.x / res.width, w: l.box.w / res.width,
        y: 1 - OCR_BAND + (l.box.y / res.height) * OCR_BAND, h: (l.box.h / res.height) * OCR_BAND
      }
    }));
    const ev = ocr.tracker.update(lines, Date.now(), settings.ocrLine);
    if (!ev) return;
    if (ev.type === 'show') {
      ocr.found++;
      if (probe) {
        // Subtitles in the picture (two different ones seen): use them instead of auto-generated captions.
        if (ocr.found >= 2 && mode === 'track') { mode = 'ocr'; ocr.noticeUntil = Date.now() + 5000; stopVoice(true); }
        if (mode !== 'ocr') return;
      }
      ocr.total++;
      ocr.cur = { text: ev.lines.join(' '), lines: ev.lines, top: ev.top, trans: '', at: Date.now(), spoken: false };
      translateOcr(ocr.cur);
    } else {
      // Gone: keep a quick subtitle's translation up long enough to read (until the next one appears).
      const cur = ocr.cur;
      ocr.cur = null;
      if (cur) { ocr.held = cur; ocr.holdUntil = cur.at + minShowMs(cur.trans || cur.text); }
    }
    render();
  }

  /** How long a caption should stay on screen at least: time to read it, 1.5 s minimum. */
  function minShowMs(text) {
    return Math.max(1500, Math.min(5000, estimateSpeechMs(text || '') * 0.8));
  }

  async function translateOcr(cur) {
    const target = settings.targetLang;
    const res = await send({ type: 'ytlt:translate', texts: cur.lines, target });
    if (target !== settings.targetLang) return;
    if (!res || !res.ok || !res.translations) {
      ocr.error = (res && res.error) || 'Translation request failed';
      cur.trans = cur.text;
    } else {
      // Bilingual subtitles: drop lines that are already in the target language (their translation is the same).
      const out = res.translations.filter((t, i) => t && norm(t) !== norm(cur.lines[i]));
      cur.trans = out.length ? out.join(' ') : cur.text;
    }
    if (ocr.cur === cur || ocr.held === cur) render();
    // Read every subtitle, also one that was already replaced by the next (it is queued and read faster).
    if (!cur.spoken && settings.voice && video && !video.paused) {
      cur.spoken = true;
      speakText(cur.trans, Math.max(1500, estimateSpeechMs(cur.trans) * 0.9), null, null);
    }
  }

  /** Overlay height (% from the player's bottom) that puts our lines just above the picture's subtitles. */
  function ocrBottomPercent(top) {
    if (!player || !video || !video.videoWidth) return null;
    const pr = player.getBoundingClientRect(), vr = video.getBoundingClientRect();
    if (!pr.height || !vr.height) return null;
    const contentH = Math.min(vr.height, (vr.width * video.videoHeight) / video.videoWidth);
    const offsetY = vr.top - pr.top + (vr.height - contentH) / 2;
    const y = offsetY + top * contentH;
    return Math.max(0, Math.min(80, ((pr.height - y) / pr.height) * 100 + 1));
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
    rows = { notice: makeRow('ytlt-notice'), orig: makeRow('ytlt-orig'), trans: makeRow('ytlt-trans') };
    player.appendChild(overlay);
    styleOverlay();
  }

  function styleOverlay() {
    if (!overlay || !player) return;
    const h = player.clientHeight || 360;
    const px = Math.max(12, Math.min(54, h * 0.043)) * (Number(settings.fontScale) || 1);
    overlay.style.setProperty('--ytlt-font', px.toFixed(1) + 'px');
    overlay.style.setProperty('--ytlt-bottom', (Number(settings.position) || 0) + '%');
    if (!rows) return;
    // The original and the translation can be in different scripts, so each gets its own fonts.
    setFont(rows.orig.row, mode === 'track' && track ? track.lang : mode === 'listen' ? settings.listenLang : '');
    setFont(rows.trans.row, settings.targetLang);
  }

  function setFont(row, lang) {
    const stack = fontStack(settings.font, lang);
    if (row.dataset.font === stack) return;
    row.dataset.font = stack;
    row.style.fontFamily = stack;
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
    if (settings.enabled && videoId && !isAdShowing() && mode === 'listen') {
      const line = listen.interim || listen.lines[listen.shown];
      if (line) { orig = line.text; trans = line.trans; }
    } else if (settings.enabled && videoId && !isAdShowing() && mode === 'ocr') {
      const cur = ocr.cur || (Date.now() < ocr.holdUntil ? ocr.held : null);
      if (cur) trans = cur.trans; // the original is already in the picture
    } else if (settings.enabled && videoId && !isAdShowing() && captionsState() !== false) {
      if (mode === 'track' && track && shownIdx >= 0) {
        orig = track.groups[shownIdx].text;
        trans = track.trans[shownIdx] || '';
      } else if (mode === 'live') {
        orig = live.shown;
        trans = live.trans;
      }
    }
    // Once per video in Listen mode: where these captions come from, and that they run behind.
    const notice = !settings.enabled || isAdShowing() ? ''
      : mode === 'listen' && Date.now() < listen.noticeUntil ? LISTEN_NOTICE
        : mode === 'ocr' && Date.now() < ocr.noticeUntil ? OCR_NOTICE : '';
    setRow(rows.notice, notice, false);
    // OCR mode: sit just above the subtitles in the picture, so both can be read.
    const shownOcr = mode === 'ocr' && (ocr.cur || (Date.now() < ocr.holdUntil ? ocr.held : null));
    const above = shownOcr ? ocrBottomPercent(shownOcr.top) : null;
    if (above != null) {
      overlay.style.setProperty('--ytlt-bottom', above.toFixed(1) + '%');
      overlay.style.setProperty('--ytlt-controls', '0px'); // the picture's subtitles don't move with the controls
    } else {
      overlay.style.removeProperty('--ytlt-controls');
      styleOverlay();
    }
    const pending = !!orig && !trans;
    const same = !!trans && norm(trans) === norm(orig);
    const showOrig = !!orig && (pending || (settings.display === 'dual' && !same));
    setRow(rows.orig, showOrig ? orig : '', pending);
    setRow(rows.trans, trans, false);
    overlay.classList.toggle('ytlt-visible', showOrig || !!trans || !!notice);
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

  function currentPiper() {
    if (settings.voiceEngine !== 'piper') return null;
    return (settings.piperVoices || {})[langKey(settings.targetLang)] || null;
  }

  function speakCurrent() {
    if (!settings.voice || !settings.enabled || mode !== 'track' || !track || !video ||
        video.paused || isAdShowing() || captionsState() === false) return;
    const idx = shownIdx;
    if (idx < 0 || idx <= voice.spokenIdx) return; // also not again when an overlapping caption ends
    if (!track.trans[idx]) return;
    voice.spokenIdx = idx;
    speakLine(idx);
  }

  function speakLine(idx) {
    if (!video || video.paused || !track) return;
    const text = track.trans[idx];
    if (!text) return;
    const g = track.groups[idx];
    const now = video.currentTime * 1000;
    const speed = video.playbackRate || 1;
    const remaining = (g.end - now) / speed;
    // Short or late lines are still read (faster), never skipped.
    speakText(text, Math.max(remaining, 600), track.trans[idx + 1]);
  }

  /** Read `text` aloud within about `remaining` ms; `nextText` (neural voices) is prepared meanwhile. */
  function speakText(text, remaining, nextText, line) {
    // Speed up for long lines, but never past the user's maximum.
    const natural = estimateSpeechMs(text);
    // Still reading earlier lines: this one waits, so read it faster to catch up.
    remaining *= 0.75 ** Math.min(3, voice.pending.size);
    const base = Number(settings.voiceRate) || 1;
    // The maximum is for normal playback: on a sped-up video the voice may speed up as much.
    const speed = Math.max(1, (video && video.playbackRate) || 1);
    // Above 2x, Chrome's own voices can stay silent.
    const userMax = Math.max(base, Number(settings.voiceMaxRate) || 1.4);
    const maxRate = Math.max(userMax, Math.min(2, userMax * speed));
    const rate = Math.min(maxRate, Math.max(base, natural / Math.max(remaining, 700)));
    // Lines queue behind the one being read, so none is lost. Only when the voice is very far behind
    // does it cut in, so it doesn't drift away from the video for good.
    let behind = 0;
    for (const ms of voice.pending.values()) behind += ms;
    const enqueue = voice.pending.size > 0 && behind <= MAX_BEHIND_MS;
    if (!enqueue) { voice.pending.clear(); voice.busyUntil = 0; }
    const id = ++voice.id;
    if (line) voice.lines.set(id, line);
    if (voice.lines.size > 20) voice.lines.delete(voice.lines.keys().next().value);
    voice.pending.set(id, natural / rate);
    duck();
    clearTimeout(voice.safetyTimer);
    voice.busyUntil = Math.max(Date.now(), voice.busyUntil || 0) + (natural / rate) * 1.5;
    voice.safetyTimer = setTimeout(() => { voice.pending.clear(); voice.busyUntil = 0; unduck(false); }, voice.busyUntil - Date.now() + 4000);
    const target = settings.targetLang;
    const voiceName = (settings.voiceNames || {})[langKey(target)] || '';
    const piper = currentPiper();
    const volume = settings.voiceVolume;
    send({ type: 'ytlt:speak', id, text, lang: target, rate, baseRate: base, enqueue, voiceName, piper, volume }).then((res) => {
      if (res && res.ok) {
        voice.fallback = res.fallback || '';
        return;
      }
      voice.pending.delete(id);
      if (res && res.error === 'no-voice') voice.missing = true;
      if (!voice.pending.size) unduck(true);
    });
    // Neural voices take a moment to generate: prepare the next line while this one plays.
    if (nextText && piper) send({ type: 'ytlt:prepare', text: nextText, lang: target, baseRate: base, piper });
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

  const onSeeking = () => {
    stopVoice(false);
    voice.spokenIdx = -1;
    listen.gen++; // whatever is being recognised now belongs to the old position
    listen.busy = false;
    listen.cursor = null;
    listen.interim = null;
    listen.inflight = null;
    listen.interimLen = 0;
    ocr.gen++;
    ocr.busy = false;
    ocr.cur = null;
    ocr.held = null;
    ocr.sig = null;
    shownUntil = 0;
    if (ocr.tracker) ocr.tracker.reset();
  };
  const onPause = () => {
    if (video && video.ended) return; // the video is over: let the voice finish its last lines
    stopVoice(false);
    voice.spokenIdx = -1;
  };
  const onPlay = () => { voice.spokenIdx = -1; speakCurrent(); };

  function bindVideo() {
    video.addEventListener('seeking', onSeeking);
    video.addEventListener('pause', onPause);
    video.addEventListener('play', onPlay);
  }

  function unbindVideo() {
    if (!video) return;
    stopVoice(true);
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
    stopListening();
    stopOcr();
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
      let idx = captionsState() === false || isAdShowing() ? -1 : Captions.findGroupIndex(track.groups, t);
      // A caption that was on screen only briefly stays until it could be read (or the next one starts).
      if (idx < 0 && shownIdx >= 0 && Date.now() < shownUntil && !video.seeking) idx = shownIdx;
      if (idx !== shownIdx) {
        shownIdx = idx;
        if (idx >= 0) shownUntil = Date.now() + minShowMs(track.trans[idx] || track.groups[idx].text);
        render();
        speakCurrent();
      }
      pump(t);
      // Auto-generated captions: check whether the picture has (better) subtitles of its own.
      if (settings.ocr && track.auto && Date.now() - videoSince < OCR_PROBE_MS && !video.paused) pollOcr(true);
    } else if (mode === 'ocr') {
      if (!settings.ocr) { stopOcr(); if (track) mode = 'track'; render(); return; }
      pollOcr(false);
      if (ocr.noticeUntil && Date.now() > ocr.noticeUntil) { ocr.noticeUntil = 0; render(); }
      if (ocr.held && Date.now() >= ocr.holdUntil) { ocr.held = null; render(); }
      // No subtitles in the picture after a while: fall back to Listen mode if it is on.
      if (!track && settings.listen && !ocr.found && Date.now() - ocr.since > 20000) {
        stopOcr();
        mode = 'listen';
        listen.noticeUntil = Date.now() + 6000;
        listen.state = '';
        listen.cursor = listen.tap ? listen.tap.earliest() : null;
      }
    } else if (mode === 'listen') {
      if (!settings.listen) { stopListening(); render(); return; }
      pollListen();
      const idx = listenIndex();
      if (idx !== listen.shown) { listen.shown = idx; render(); }
      if (listen.noticeUntil && Date.now() > listen.noticeUntil) { listen.noticeUntil = 0; render(); }
    } else {
      pollLiveCaptions();
      if (settings.listen && mode === 'idle') {
        // Record from the start, so the first words aren't lost while we wait to see if captions come.
        if (!listen.tap) listen.tap = Audio16.createAudioTap();
        listen.tap.attach(video);
      }
      if (shouldListen()) {
        if (settings.ocr) {
          // Subtitles in the picture first; Listen mode only if none turn up (see above).
          mode = 'ocr';
          ocr.since = Date.now();
          ocr.noticeUntil = Date.now() + 5000;
        } else {
          mode = 'listen';
          listen.noticeUntil = Date.now() + 6000;
          listen.state = '';
          listen.cursor = listen.tap ? listen.tap.earliest() : null;
        }
      }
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
      error: (mode === 'track' ? track && track.error : mode === 'listen' ? listen.error : mode === 'ocr' ? ocr.error : live.error) || '',
      ocr: mode === 'ocr' ? { state: ocr.state, device: ocr.device, ms: ocr.ms, lines: ocr.total, probing: false }
        : settings.ocr && mode === 'track' && track && track.auto && Date.now() - videoSince < OCR_PROBE_MS ? { probing: true } : null,
      listen: mode === 'listen'
        ? { state: listen.state, device: listen.device, threads: listen.threads, ms: listen.ms, lines: listen.total || 0, lag: lagSummary(), skipped: listen.skipped,
          debug: { busy: listen.busy, cursor: listen.cursor == null ? null : Math.round(listen.cursor), at: video ? Math.round(video.currentTime * 1000) : 0,
            last: listen.lastText || '', lag: lagSummary(), tap: listen.tap ? listen.tap.debug : null } }
        : null,
      cc: captionsState(),
      hasCaptions: btn ? btn.style.display !== 'none' : null,
      voice: settings.voice,
      voiceStarted: voice.started || 0,
      voiceEnds: voice.ends,
      voiceMissing: voice.missing,
      voiceFallback: voice.fallback
    };
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !alive) return;
    if (msg.type === 'ytlt:ttsDone') {
      if (msg.reason === 'start') { voice.started = (voice.started || 0) + 1; noteVoiceLag(voice.lines.get(msg.id)); return; }
      if (voice.lines.has(msg.id) || voice.pending.has(msg.id)) voice.ends[msg.reason] = (voice.ends[msg.reason] || 0) + 1;
      if (voice.pending.delete(msg.id) && !voice.pending.size) unduck(false);
      return;
    }
    // Only frames that are showing a video answer, so the popup hears from the right one.
    if (msg.type === 'ytlt:status' && videoId) sendResponse(status());
  });
})();
