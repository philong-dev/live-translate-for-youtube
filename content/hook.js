/* Runs in the page's MAIN world at document_start.
   YouTube's player downloads caption tracks from /api/timedtext (signed with tokens we
   can't produce ourselves), so we listen in on those responses and hand the caption data
   to the extension's content script via window.postMessage. Nothing is modified. */
(() => {
  'use strict';
  if (window.__ytltHook) return;
  window.__ytltHook = true;

  const TAG = '__ytlt';
  const IS_CAPTIONS = /\/api\/timedtext\b/;
  const recent = []; // last few captured tracks, replayed when the content script asks

  function publish(rawUrl, body) {
    if (!body || typeof body !== 'string') return;
    let url;
    try { url = new URL(rawUrl, location.href); } catch { return; }
    const p = url.searchParams;
    const msg = {
      [TAG]: 'captions',
      videoId: p.get('v') || '',
      lang: p.get('lang') || '',
      tlang: p.get('tlang') || '',
      kind: p.get('kind') || '',
      name: p.get('name') || '',
      fmt: p.get('fmt') || '',
      body
    };
    const same = recent.findIndex((r) => r.videoId === msg.videoId && r.lang === msg.lang &&
      r.tlang === msg.tlang && r.kind === msg.kind && r.name === msg.name);
    if (same >= 0) recent.splice(same, 1);
    recent.push(msg);
    if (recent.length > 4) recent.shift();
    window.postMessage(msg, '*');
  }

  async function readXhr(xhr) {
    const type = xhr.responseType;
    if (type === '' || type === 'text') return xhr.responseText;
    const r = xhr.response;
    if (r == null) return null;
    if (typeof r === 'string') return r;
    if (type === 'json') return JSON.stringify(r);
    if (r instanceof ArrayBuffer) return new TextDecoder().decode(r);
    if (typeof Blob !== 'undefined' && r instanceof Blob) return r.text();
    return null;
  }

  // --- XMLHttpRequest ---------------------------------------------------------
  const proto = XMLHttpRequest.prototype;
  const origOpen = proto.open;
  const origSend = proto.send;
  proto.open = function (method, url) {
    try { this.__ytltUrl = typeof url === 'string' ? url : String(url); } catch { this.__ytltUrl = ''; }
    return origOpen.apply(this, arguments);
  };
  proto.send = function () {
    const url = this.__ytltUrl;
    if (url && IS_CAPTIONS.test(url)) {
      this.addEventListener('load', () => {
        if (this.status < 200 || this.status >= 300) return;
        readXhr(this).then((text) => publish(url, text), () => {});
      });
    }
    return origSend.apply(this, arguments);
  };

  // --- fetch ------------------------------------------------------------------
  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input) {
      const pending = origFetch.apply(this, arguments);
      let url = '';
      try { url = typeof input === 'string' ? input : (input && (input.url || input.href)) || ''; } catch {}
      if (url && IS_CAPTIONS.test(url)) {
        pending.then((res) => {
          if (res && res.ok) res.clone().text().then((text) => publish(url, text), () => {});
        }, () => {});
      }
      return pending;
    };
  }

  // The content script may load after the captions were fetched: replay on request.
  window.addEventListener('message', (e) => {
    if (e.source !== window || !e.data || e.data[TAG] !== 'replay') return;
    for (const msg of recent) window.postMessage(msg, '*');
  });
})();
