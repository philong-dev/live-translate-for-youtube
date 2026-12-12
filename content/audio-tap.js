/* Listens to the YouTube video's own sound (video.captureStream) and keeps the last ~40 s
   as 16 kHz mono, stamped with the video's playback time, so we can cut out "the audio of
   caption line N". Audio stays in the page; only short clips go to the local voice engine.
   The video plays exactly as before. */
(function (root) {
  'use strict';

  const RATE = 16000;
  const KEEP_MS = 40000;

  function createAudioTap() {
    let video = null;
    let stream = null;
    let ctx = null;
    let source = null;
    let node = null;
    let chunks = []; // { start, end, data } in media milliseconds
    let failed = '';

    const onSeek = () => { chunks = []; };
    const onPlay = () => { if (ctx && ctx.state === 'suspended') ctx.resume().catch(() => {}); };

    function connectSource() {
      if (!stream || !ctx) return;
      if (!stream.getAudioTracks().length) return; // tracks appear once playback starts
      try {
        if (source) source.disconnect();
        source = ctx.createMediaStreamSource(stream);
        source.connect(node);
      } catch (e) {
        failed = String(e && e.message || e);
      }
    }

    function onAudio(e) {
      if (!video || video.paused || video.seeking) return;
      const data = new Float32Array(e.inputBuffer.getChannelData(0));
      const end = video.currentTime * 1000;
      const span = (data.length / RATE) * 1000 * (video.playbackRate || 1);
      chunks.push({ start: end - span, end, data });
      while (chunks.length && chunks[0].end < end - KEEP_MS) chunks.shift();
    }

    return {
      get error() { return failed; },
      get debug() {
        return { ctx: ctx ? ctx.state : 'none', chunks: chunks.length, tracks: stream ? stream.getAudioTracks().length : -1,
          from: chunks.length ? Math.round(chunks[0].start) : 0, to: chunks.length ? Math.round(chunks[chunks.length - 1].end) : 0 };
      },

      /** Start listening to `v` (no-op if already). Returns false if the browser refuses. */
      attach(v) {
        if (v === video && ctx) return !failed;
        this.detach();
        video = v;
        failed = '';
        try {
          stream = v.captureStream ? v.captureStream() : null;
          if (!stream) throw new Error('captureStream is not supported');
          ctx = new AudioContext({ sampleRate: RATE });
          // ScriptProcessor is old but needs no extra module file; 4096 samples = 256 ms.
          node = ctx.createScriptProcessor(4096, 1, 1);
          node.onaudioprocess = onAudio;
          const mute = ctx.createGain();
          mute.gain.value = 0; // we only listen; nothing is played twice
          node.connect(mute);
          mute.connect(ctx.destination);
          stream.addEventListener('addtrack', connectSource);
          connectSource();
          v.addEventListener('seeking', onSeek);
          v.addEventListener('play', onPlay);
          onPlay();
        } catch (e) {
          failed = String(e && e.message || e);
        }
        return !failed;
      },

      detach() {
        if (video) {
          video.removeEventListener('seeking', onSeek);
          video.removeEventListener('play', onPlay);
        }
        if (stream) stream.removeEventListener('addtrack', connectSource);
        try { if (source) source.disconnect(); } catch {}
        try { if (node) node.disconnect(); } catch {}
        if (ctx) ctx.close().catch(() => {});
        video = stream = ctx = source = node = null;
        chunks = [];
      },

      /** Media time (ms) of the oldest audio we still have, or null. */
      earliest() {
        return chunks.length ? Math.max(0, chunks[0].start) : null;
      },

      /** Audio between two media times (ms), or null if we don't have enough of it. */
      extract(fromMs, toMs, minMs = 600) {
        const parts = [];
        let total = 0;
        for (const c of chunks) {
          if (c.end <= fromMs || c.start >= toMs) continue;
          const perSample = (c.end - c.start) / c.data.length;
          const a = Math.max(0, Math.floor((fromMs - c.start) / perSample));
          const b = Math.min(c.data.length, Math.ceil((toMs - c.start) / perSample));
          if (b > a) { parts.push(c.data.subarray(a, b)); total += b - a; }
        }
        if ((total / RATE) * 1000 < minMs) return null;
        const out = new Float32Array(total);
        let o = 0;
        for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
      }
    };
  }

  /** Float audio -> base64 16-bit PCM (compact enough to pass in extension messages). */
  function encodePcm(pcm) {
    const bytes = new Uint8Array(pcm.length * 2);
    for (let i = 0; i < pcm.length; i++) {
      const v = Math.max(-32768, Math.min(32767, Math.round(pcm[i] * 32767)));
      bytes[2 * i] = v & 0xff;
      bytes[2 * i + 1] = (v >> 8) & 0xff;
    }
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(bin);
  }

  root.YTLTAudio = { createAudioTap, encodePcm, RATE };
})(typeof globalThis !== 'undefined' ? globalThis : this);
