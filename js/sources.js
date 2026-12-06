// Free, legal online sources. No keys needed except Jamendo (free key).
//  • Internet Archive – public-domain, Creative Commons, netlabels, live concerts (stream + download)
//  • Radio Browser    – 50,000+ live internet radio stations (stream only)
//  • Jamendo          – 600k+ Creative Commons songs (needs a free client id)

const pageIsHttps = location.protocol === 'https:';
const stripExt = (n) => n.replace(/\.[^./]+$/, '');
const encPath = (p) => p.split('/').map(encodeURIComponent).join('/');

function parseLength(v) {
  if (v == null) return 0;
  const s = String(v);
  if (s.includes(':')) return s.split(':').reduce((a, x) => a * 60 + parseFloat(x || 0), 0);
  const n = parseFloat(s);
  return isFinite(n) ? n : 0;
}

async function getJSON(url, signal) {
  const r = await fetch(url, { signal });
  if (!r.ok) throw new Error(`Server said ${r.status}`);
  return r.json();
}

/* ---------- Internet Archive ---------- */

const NOT_MUSIC = '-collection:(librivoxaudio OR podcasts OR podcasts_mirror OR oldtimeradio OR radioprograms OR audio_bookspoetry OR audio_religion OR audio_podcast OR audio_news)';
// Stricter filter for mood mixes: only things tagged as music.
export const MUSIC_ONLY = `${NOT_MUSIC} AND -subject:(quran OR sermon OR lecture OR audiobook OR ceramah OR podcast OR osho OR rajneesh OR gita OR bible OR course OR webinar OR kajian) AND (subject:(music OR songs OR song OR album OR instrumental OR beats) OR collection:(netlabels OR audio_music OR etree))`;

export async function archiveSearch(q, page = 1, { strict = false, rows = 40 } = {}) {
  const query = `(${q}) AND mediatype:(audio) AND ${strict ? MUSIC_ONLY : NOT_MUSIC}`;
  const p = new URLSearchParams({ q: query, rows: String(rows), page: String(page), output: 'json' });
  ['identifier', 'title', 'creator', 'downloads'].forEach((f) => p.append('fl[]', f));
  p.append('sort[]', 'downloads desc');
  const data = await getJSON(`https://archive.org/advancedsearch.php?${p}`);
  return (data.response?.docs || []).map((d) => ({
    id: d.identifier,
    title: Array.isArray(d.title) ? d.title[0] : d.title || d.identifier,
    creator: Array.isArray(d.creator) ? d.creator[0] : d.creator || '',
    cover: `https://archive.org/services/img/${encodeURIComponent(d.identifier)}`,
  }));
}

export async function archiveItem(identifier) {
  const meta = await getJSON(`https://archive.org/metadata/${encodeURIComponent(identifier)}`);
  if (!meta.files) throw new Error('This item is not available');
  const md = meta.metadata || {};
  const first = (v) => (Array.isArray(v) ? v[0] : v) || '';
  const album = first(md.title) || identifier;
  const creator = first(md.creator);
  // Prefer a real image file (served with CORS, so it can be saved for offline); fall back to the thumbnail service.
  const imgRank = (f) => ({ 'Item Tile': 4, 'JPEG Thumb': 3, JPEG: 2, PNG: 1 }[f.format] || 0);
  const img = meta.files.filter((f) => imgRank(f) && f.private !== 'true').sort((a, b) => imgRank(b) - imgRank(a))[0];
  const cover = img
    ? `https://archive.org/download/${encodeURIComponent(identifier)}/${encPath(img.name)}`
    : `https://archive.org/services/img/${encodeURIComponent(identifier)}`;

  // Keep one MP3 per original recording (prefer the original file, then VBR).
  const best = new Map();
  const rank = (f) => (f.source === 'original' ? 3 : /vbr/i.test(f.format || '') ? 2 : 1);
  for (const f of meta.files) {
    const isMp3 = /mp3/i.test(f.format || '') || /\.mp3$/i.test(f.name);
    if (!isMp3 || f.private === 'true') continue;
    const key = stripExt(f.original || f.name);
    const cur = best.get(key);
    if (!cur || rank(f) > rank(cur)) best.set(key, f);
  }
  const files = [...best.values()].sort((a, b) => {
    const ta = parseInt(a.track, 10), tb = parseInt(b.track, 10);
    if (isFinite(ta) && isFinite(tb) && ta !== tb) return ta - tb;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });

  const tracks = files.slice(0, 300).map((f) => {
    const url = `https://archive.org/download/${encodeURIComponent(identifier)}/${encPath(f.name)}`;
    return {
      id: `ia:${identifier}/${f.name}`,
      title: f.title || stripExt(f.name.split('/').pop()),
      artist: f.artist || f.creator || creator || 'Internet Archive',
      album,
      duration: parseLength(f.length),
      url,
      cover,
      source: 'archive',
    };
  });
  return { id: identifier, title: album, creator, cover, tracks };
}

/* ---------- Radio Browser ---------- */

const MIRRORS = ['de1', 'de2', 'fi1', 'nl1'];
let goodMirror = null;

async function radioApi(path) {
  const order = goodMirror ? [goodMirror, ...MIRRORS.filter((m) => m !== goodMirror)] : MIRRORS;
  let lastErr;
  for (const m of order) {
    try {
      const data = await getJSON(`https://${m}.api.radio-browser.info/json/${path}`);
      goodMirror = m;
      return data;
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('Radio directory unreachable');
}

function stationToTrack(s) {
  const fav = s.favicon && (!pageIsHttps || s.favicon.startsWith('https:')) ? s.favicon : '';
  const tags = (s.tags || '').split(',').filter(Boolean).slice(0, 3).join(', ');
  return {
    id: `radio:${s.stationuuid}`,
    title: (s.name || 'Radio').trim(),
    artist: [s.country, tags].filter(Boolean).join(' · ') || 'Live radio',
    url: s.url_resolved || s.url,
    cover: fav,
    source: 'radio',
    live: true,
  };
}

export async function radioSearch(q, countryCode) {
  const base = { limit: '60', hidebroken: 'true', order: 'clickcount', reverse: 'true' };
  let lists;
  if (q) {
    const byName = new URLSearchParams({ ...base, name: q });
    const byTag = new URLSearchParams({ ...base, tag: q.toLowerCase() });
    lists = await Promise.all([
      radioApi(`stations/search?${byName}`),
      radioApi(`stations/search?${byTag}`).catch(() => []),
    ]);
  } else {
    const p = new URLSearchParams(base);
    if (countryCode) p.set('countrycode', countryCode);
    lists = [await radioApi(`stations/search?${p}`)];
  }
  const seen = new Set();
  const out = [];
  for (const s of lists.flat()) {
    const url = s.url_resolved || s.url || '';
    if (seen.has(s.stationuuid) || !url) continue;
    if (pageIsHttps && !url.startsWith('https:')) continue; // phones block http streams on https pages
    seen.add(s.stationuuid);
    out.push(stationToTrack(s));
  }
  return out;
}

// Stations matching any of the tags, optionally in one language (used by mood mixes).
export async function radioTagSearch(tags, language = '') {
  const base = { limit: '40', hidebroken: 'true', order: 'clickcount', reverse: 'true' };
  const lists = await Promise.all(tags.slice(0, 3).map((tag) => {
    const p = new URLSearchParams({ ...base, tag });
    if (language) p.set('language', language);
    return radioApi(`stations/search?${p}`).catch(() => []);
  }));
  const seen = new Set();
  const out = [];
  // Interleave so every tag gets a share of the top spots.
  for (let k = 0; k < 40; k++) {
    for (const l of lists) {
      const s = l[k];
      const url = s && (s.url_resolved || s.url || '');
      if (!s || !url || seen.has(s.stationuuid)) continue;
      if (pageIsHttps && !url.startsWith('https:')) continue;
      seen.add(s.stationuuid);
      out.push(stationToTrack(s));
    }
  }
  return out.slice(0, 50);
}

/* ---------- Jamendo ---------- */

export async function jamendoSearch(q, clientId, extra = {}) {
  if (!clientId) throw new Error('Add your free Jamendo client ID in Settings first.');
  const p = new URLSearchParams({
    client_id: clientId, format: 'json', limit: '50', audioformat: 'mp32', order: 'popularity_total', ...extra,
  });
  if (q) p.set('search', q);
  const data = await getJSON(`https://api.jamendo.com/v3.0/tracks/?${p}`);
  if (data.headers?.status !== 'success') throw new Error(data.headers?.error_message || 'Jamendo error');
  return data.results.map((t) => ({
    id: `jm:${t.id}`,
    title: t.name,
    artist: t.artist_name,
    album: t.album_name || '',
    duration: t.duration || 0,
    url: t.audio,
    download: t.audiodownload_allowed && t.audiodownload ? t.audiodownload : t.audio,
    cover: t.album_image || t.image || '',
    source: 'jamendo',
  }));
}
