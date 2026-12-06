// "Find a song": record from the mic and recognise it, or search by words you remember.
//  • Song playing nearby → AudD (works without a key for a few tries a day; free token = 300 more)
//  • Humming / singing a tune → ACRCloud (needs your own key; free 14-day trial)
//  • Words / lyrics you remember → speech-to-text + iTunes search (free, no key)

/* ---------- microphone recording ---------- */
export const micSupported = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

function pickMime() {
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg;codecs=opus'];
  return types.find((t) => MediaRecorder.isTypeSupported?.(t)) || '';
}

// Records `seconds` of audio. onTick(levels 0..1, secondsLeft). Returns a controller { done: Promise<Blob>, stop() }.
export function record(seconds, onTick) {
  let stopFn = () => {};
  const done = (async () => {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
    const mime = pickMime();
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
    const chunks = [];
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    let ctx, analyser, raf;
    try {
      ctx = new (window.AudioContext || window.webkitAudioContext)();
      analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      ctx.createMediaStreamSource(stream).connect(analyser);
    } catch { /* level meter is optional */ }
    const buf = analyser ? new Uint8Array(analyser.frequencyBinCount) : null;
    const t0 = performance.now();
    const finished = new Promise((resolve) => {
      rec.onstop = () => resolve(new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' }));
    });
    const stop = () => { if (rec.state !== 'inactive') rec.stop(); };
    stopFn = stop;
    const tick = () => {
      const left = Math.max(0, seconds - (performance.now() - t0) / 1000);
      let level = 0;
      if (analyser) {
        analyser.getByteTimeDomainData(buf);
        let sum = 0;
        for (const v of buf) sum += ((v - 128) / 128) ** 2;
        level = Math.min(1, Math.sqrt(sum / buf.length) * 4);
      }
      onTick?.(level, left);
      if (left <= 0) stop();
      else raf = requestAnimationFrame(tick);
    };
    rec.start();
    tick();
    const blob = await finished;
    cancelAnimationFrame(raf);
    stream.getTracks().forEach((t) => t.stop());
    ctx?.close().catch(() => {});
    return blob;
  })();
  return { done, stop: () => stopFn() };
}

const extFor = (type) => (/mp4|m4a|aac/.test(type) ? 'm4a' : /ogg/.test(type) ? 'ogg' : 'webm');
const art = (url, size = 600) => (url || '').replace('{w}', size).replace('{h}', size).replace(/\d+x\d+bb/, `${size}x${size}bb`);

/* ---------- AudD: song playing nearby ---------- */
export async function auddRecognize(blob, token = '') {
  const fd = new FormData();
  fd.append('file', blob, 'sample.' + extFor(blob.type));
  fd.append('return', 'apple_music,spotify');
  if (token) fd.append('api_token', token);
  const r = await fetch('https://api.audd.io/', { method: 'POST', body: fd });
  const d = await r.json();
  if (d.status !== 'success') {
    const code = d.error?.error_code;
    if (code === 901 || code === 902) throw new Error(token ? 'Your AudD token is out of free tries.' : 'Free tries for today are used up. Add a free AudD token in Settings for 300 more.');
    if (code === 900) throw new Error('The AudD token in Settings is not valid.');
    throw new Error(d.error?.error_message || 'Recognition service error');
  }
  const x = d.result;
  if (!x) return [];
  const am = x.apple_music || {};
  const sp = x.spotify || {};
  return [{
    title: x.title, artist: x.artist, album: x.album || '',
    cover: art(am.artwork?.url) || sp.album?.images?.[0]?.url || '',
    preview: am.previews?.[0]?.url || sp.preview_url || '',
    link: x.song_link || am.url || '',
  }];
}

/* ---------- ACRCloud: humming / singing ---------- */
async function hmacSha1(secret, text) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
  return btoa(String.fromCharCode(...sig));
}

export async function acrRecognize(blob, { host, key, secret }) {
  if (!host || !key || !secret) throw new Error('Add your ACRCloud key in Settings to recognise humming.');
  host = host.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
  const ts = Math.floor(Date.now() / 1000).toString();
  const signature = await hmacSha1(secret, ['POST', '/v1/identify', key, 'audio', '1', ts].join('\n'));
  const fd = new FormData();
  fd.append('sample', blob, 'sample.' + extFor(blob.type));
  fd.append('sample_bytes', String(blob.size));
  fd.append('access_key', key);
  fd.append('data_type', 'audio');
  fd.append('signature_version', '1');
  fd.append('signature', signature);
  fd.append('timestamp', ts);
  const r = await fetch(`https://${host}/v1/identify`, { method: 'POST', body: fd });
  const d = await r.json();
  const code = d.status?.code;
  if (code === 1001) return [];
  if (code !== 0) throw new Error(d.status?.msg || 'ACRCloud error');
  const list = [...(d.metadata?.humming || []), ...(d.metadata?.music || [])];
  const seen = new Set();
  return list.map((m) => ({
    title: m.title, artist: (m.artists || []).map((a) => a.name).join(', '), album: m.album?.name || '', score: m.score,
  })).filter((m) => { const k = (m.title + m.artist).toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }).slice(0, 8);
}

/* ---------- words you remember ---------- */
const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
export const speechSupported = () => !!SR;

// Live speech-to-text. onText(text, isFinal). Returns { done: Promise<string>, stop() }.
export function listenWords(lang, onText) {
  const rec = new SR();
  rec.lang = lang;
  rec.interimResults = true;
  rec.continuous = false;
  rec.maxAlternatives = 1;
  let text = '';
  const done = new Promise((resolve, reject) => {
    rec.onresult = (e) => {
      text = [...e.results].map((r) => r[0].transcript).join(' ').trim();
      onText?.(text, e.results[e.results.length - 1].isFinal);
    };
    rec.onerror = (e) => (e.error === 'no-speech' || e.error === 'aborted' ? resolve(text) : reject(new Error(e.error === 'not-allowed' ? 'Microphone permission was blocked' : 'Speech recognition failed: ' + e.error)));
    rec.onend = () => resolve(text);
  });
  rec.start();
  return { done, stop: () => rec.stop() };
}

export async function itunesSearch(term, country = '') {
  const p = new URLSearchParams({ term, entity: 'song', limit: '25' });
  if (country) p.set('country', country);
  const r = await fetch(`https://itunes.apple.com/search?${p}`);
  if (!r.ok) throw new Error('Song search is unavailable right now');
  const d = await r.json();
  return (d.results || []).map((x) => ({
    title: x.trackName, artist: x.artistName, album: x.collectionName || '',
    cover: art(x.artworkUrl100, 400), preview: x.previewUrl || '', duration: (x.trackTimeMillis || 0) / 1000,
    link: x.trackViewUrl || '', itunesId: x.trackId,
  }));
}
