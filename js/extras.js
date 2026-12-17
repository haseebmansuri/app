// "For you" features: listening history, made-for-you mixes, related artists, recent searches and lyrics.
// Everything here is worked out on the device from your own library and plays; nothing is sent anywhere
// except the song name and artist when looking up lyrics.
import { norm, firstArtist } from './spotify.js';

const HIST_KEY = 'rockscene:history', PLAYS_KEY = 'rockscene:plays', SEARCH_KEY = 'rockscene:searches';
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } };
const store = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full */ } };

// A Spotify/saved song plays as 'pv:<id>'; history and play counts use the library id.
export const baseId = (id) => String(id || '').replace(/^pv:/, '');

/* ---------- artists ---------- */
export function artistsOf(a) {
  return String(a || '').split(/\s*(?:,|&|;|\/|\bx\b|\bfeat\.?|\bft\.?|\bfeaturing\b)\s*/i).map((s) => s.trim()).filter(Boolean);
}
export const artistKey = (name) => norm(name);

/* ---------- listening history ---------- */
export function recordPlay(t) {
  if (!t) return;
  const id = baseId(t.id);
  const snap = {
    id: t.id, title: t.title, artist: t.artist || '', album: t.album || '', cover: t.cover || '',
    url: /^https?:/.test(t.url || '') ? t.url : '', preview: !!t.preview, live: !!t.live, source: t.source || '', duration: t.duration || 0,
  };
  const h = load(HIST_KEY, []).filter((x) => baseId(x.id) !== id);
  h.unshift({ ...snap, at: Date.now() });
  store(HIST_KEY, h.slice(0, 150));
  if (t.live) return;
  const p = load(PLAYS_KEY, {});
  p[id] = [(p[id]?.[0] || 0) + 1, Date.now()];
  const keys = Object.keys(p);
  if (keys.length > 3000) keys.sort((a, b) => p[a][1] - p[b][1]).slice(0, keys.length - 3000).forEach((k) => delete p[k]);
  store(PLAYS_KEY, p);
}
export const history = () => load(HIST_KEY, []);
export const plays = () => load(PLAYS_KEY, {});
export function clearHistory() { localStorage.removeItem(HIST_KEY); localStorage.removeItem(PLAYS_KEY); }

/* ---------- recent searches ---------- */
export const searches = () => load(SEARCH_KEY, []);
export function addSearch(q) {
  q = String(q || '').trim();
  if (q.length < 2) return;
  store(SEARCH_KEY, [q, ...searches().filter((x) => x.toLowerCase() !== q.toLowerCase())].slice(0, 10));
}
export function clearSearches() { localStorage.removeItem(SEARCH_KEY); }

/* ---------- shuffles that stay the same all day ---------- */
function rng(seed) {
  let s = 0;
  for (const c of String(seed)) s = (Math.imul(s, 31) + c.charCodeAt(0)) >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function seededShuffle(arr, seed) {
  const a = arr.slice(), r = rng(seed);
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}
export const today = () => new Date().toLocaleDateString('en-CA');
export const thisWeek = () => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return d.toLocaleDateString('en-CA'); };

/* ---------- who sounds like whom ----------
   Artists are "related" when they sing together, or when you keep their songs next to each other in playlists. */
export function buildGraph(tracks, playlists) {
  const byArtist = new Map(); // key -> { name, songs[] }
  const adj = new Map(); // key -> Map(key -> weight)
  const idMap = new Map(tracks.map((t) => [t.id, t]));
  const keysOf = new Map();
  for (const t of tracks) {
    const names = artistsOf(t.artist);
    const ks = [];
    for (const name of names) {
      const k = artistKey(name);
      if (!k) continue;
      ks.push(k);
      if (!byArtist.has(k)) byArtist.set(k, { name, songs: [] });
      byArtist.get(k).songs.push(t);
    }
    keysOf.set(t.id, ks);
  }
  const link = (a, b, w) => {
    if (a === b) return;
    if (!adj.has(a)) adj.set(a, new Map());
    adj.get(a).set(b, (adj.get(a).get(b) || 0) + w);
  };
  for (const ks of keysOf.values()) for (const a of ks) for (const b of ks) link(a, b, 3); // collaborations
  for (const p of playlists) {
    const ids = p.trackIds.filter((id) => idMap.has(id));
    for (let i = 0; i < ids.length; i++) {
      const a = keysOf.get(ids[i]) || [];
      for (let j = i + 1; j <= i + 3 && j < ids.length; j++) {
        const w = 4 - (j - i); // songs right next to each other count most
        for (const x of a) for (const y of keysOf.get(ids[j]) || []) { link(x, y, w); link(y, x, w); }
      }
    }
  }
  return { byArtist, adj, keysOf, idMap };
}

export function related(graph, keys, n = 6) {
  const score = new Map();
  for (const k of keys) for (const [o, w] of graph.adj.get(k) || []) if (!keys.includes(o)) score.set(o, (score.get(o) || 0) + w);
  return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k).filter((k) => graph.byArtist.has(k));
}

// Songs that sit close to a song in your playlists.
export function neighbours(graph, playlists, id, span = 4) {
  const out = [];
  for (const p of playlists) {
    const i = p.trackIds.indexOf(id);
    if (i < 0) continue;
    for (let j = Math.max(0, i - span); j <= i + span && j < p.trackIds.length; j++) {
      const t = graph.idMap.get(p.trackIds[j]);
      if (t && j !== i) out.push(t);
    }
  }
  return out;
}

// Artist ranking: songs you keep + songs you play.
export function topArtists(graph, isPlayable, n = 12) {
  const pc = plays();
  const rows = [];
  for (const [k, a] of graph.byArtist) {
    const songs = a.songs.filter(isPlayable);
    if (!songs.length) continue;
    const played = songs.reduce((s, t) => s + (pc[t.id]?.[0] || 0), 0);
    rows.push({ key: k, name: a.name, songs, score: songs.length + played * 0.6 + songs.filter((t) => t.fav).length * 0.5 });
  }
  return rows.sort((a, b) => b.score - a.score).slice(0, n);
}

/* ---------- made-for-you mixes ---------- */
const dedupe = (list) => { const seen = new Set(); return list.filter((t) => t && !seen.has(t.id) && seen.add(t.id)); };

export function makeMixes(graph, playlists, isPlayable) {
  const day = today();
  const mixes = [];
  const top = topArtists(graph, isPlayable, 40).filter((a) => a.songs.length >= 2);
  const used = new Set(), leads = new Set();
  for (const a of top) {
    if (mixes.length >= 6) break;
    if (used.has(a.key)) continue;
    // each mix leans on different artists, so the mixes don't all sound the same
    const rel = related(graph, [a.key], 20).filter((r) => !leads.has(r) && !used.has(r)).slice(0, 5);
    let songs = seededShuffle(a.songs, day + a.key).slice(0, 14);
    for (const r of rel) songs.push(...seededShuffle(graph.byArtist.get(r).songs.filter(isPlayable), day + r).slice(0, 7));
    if (songs.length < 25) for (const s of a.songs.slice(0, 8)) songs.push(...neighbours(graph, playlists, s.id, 3).filter(isPlayable));
    songs = dedupe(songs);
    if (songs.length < 8) continue;
    used.add(a.key);
    leads.add(a.key);
    rel.slice(0, 2).forEach((r) => used.add(r));
    const names = [a.name, ...rel.slice(0, 2).map((r) => graph.byArtist.get(r).name)];
    mixes.push({
      id: 'mix' + (mixes.length + 1), kind: 'mix', name: `Your Mix ${mixes.length + 1}`,
      sub: `${names.join(', ')} and more`, tracks: seededShuffle(songs, day + 'mix' + a.key).slice(0, 50),
    });
  }
  return mixes;
}

// Most played lately.
export function onRepeat(graph, isPlayable) {
  const pc = plays(), month = Date.now() - 30 * 864e5;
  const list = [...graph.idMap.values()].filter((t) => isPlayable(t) && (pc[t.id]?.[0] || 0) >= 2 && pc[t.id][1] > month)
    .sort((a, b) => pc[b.id][0] - pc[a.id][0]);
  return list.length >= 5 ? { id: 'repeat', kind: 'repeat', name: 'On Repeat', sub: 'Songs you can’t stop playing', tracks: list.slice(0, 40) } : null;
}

// Songs you saved but haven't played for a while.
export function rediscover(graph, isPlayable) {
  const pc = plays(), cutoff = Date.now() - 21 * 864e5;
  const list = [...graph.idMap.values()].filter((t) => isPlayable(t) && (!pc[t.id] || pc[t.id][1] < cutoff));
  const favs = list.filter((t) => t.fav);
  const pick = seededShuffle(favs.length >= 15 ? favs : list, today() + 'redisc').slice(0, 40);
  return pick.length >= 8 ? { id: 'redisc', kind: 'redisc', name: 'Rediscover', sub: 'Saved songs you haven’t played in a while', tracks: pick } : null;
}

/* ---------- lyrics (lrclib.net, free and open) ---------- */
const lyricCache = new Map();
const cleanTitle = (s) => String(s || '').replace(/\s*[([][^)\]]*[)\]]\s*/g, ' ').replace(/\s+[-–]\s+.*$/, '').trim();

export function parseLrc(s) {
  if (!s) return null;
  const lines = [];
  for (const l of s.split(/\r?\n/)) {
    const stamps = [...l.matchAll(/\[(\d+):(\d+(?:\.\d+)?)\]/g)];
    const text = l.replace(/\[[^\]]*\]/g, '').trim();
    for (const m of stamps) lines.push({ t: +m[1] * 60 + +m[2], text });
  }
  return lines.length ? lines.sort((a, b) => a.t - b.t) : null;
}

export async function fetchLyrics(t, fullLength = 0) {
  const title = cleanTitle(t.title), artist = firstArtist(t.artist);
  const key = `${norm(title)}|${norm(artist)}`;
  if (lyricCache.has(key)) return lyricCache.get(key);
  const get = async (params) => {
    const r = await fetch(`https://lrclib.net/api/search?${new URLSearchParams(params)}`);
    if (!r.ok) throw new Error('Lyrics are unavailable right now');
    return r.json();
  };
  let res = await get(artist ? { track_name: title, artist_name: artist } : { q: title });
  if (!res.length && artist) res = await get({ q: `${title} ${artist}` });
  const want = norm(title);
  const ok = res.filter((x) => norm(x.trackName).includes(want) || want.includes(norm(x.trackName)));
  const pool = ok.length ? ok : res;
  // Songs named in English letters usually want lyrics in English letters too (e.g. Hindi/Urdu written in Roman script).
  const latinTitle = /^[\x00-\x7F]*$/.test(t.title || '');
  const latinText = (x) => /^[\x00-\x7F\u2018-\u201d\s]*$/.test(String(x.plainLyrics || x.syncedLyrics || '').slice(0, 300));
  const score = (x) => (x.syncedLyrics ? 4 : 0) + (x.plainLyrics ? 2 : 0) + (latinTitle === latinText(x) ? 1.5 : 0)
    - (fullLength && x.duration ? Math.min(4, Math.abs(x.duration - fullLength) / 5) : 0);
  const best = pool.filter((x) => x.plainLyrics || x.syncedLyrics || x.instrumental).sort((a, b) => score(b) - score(a))[0];
  const out = best
    ? { synced: parseLrc(best.syncedLyrics), plain: best.plainLyrics || '', instrumental: !!best.instrumental && !best.plainLyrics, source: `${best.trackName} · ${best.artistName}` }
    : null;
  lyricCache.set(key, out);
  return out;
}
