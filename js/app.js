import { db } from './db.js';
import { readTags, parseFilename } from './id3.js';
import * as sources from './sources.js';
import { Player } from './player.js';
import { I } from './icons.js';
import { parseSpotifyFiles, matchKey, norm, firstArtist, refId } from './spotify.js';
import { MOODS, LANGS, moodById, moodMix } from './moods.js';
import * as finder from './identify.js';
import {
  baseId, artistsOf, artistKey, recordPlay, history as listenHistory, clearHistory, searches, addSearch, clearSearches,
  seededShuffle, today, thisWeek, buildGraph, related, neighbours, topArtists, makeMixes, onRepeat, rediscover, fetchLyrics,
} from './extras.js';

/* ---------------- helpers ---------------- */
const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
function fmt(sec) {
  if (!isFinite(sec) || sec <= 0) return '';
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
const mb = (bytes) => (bytes / 1048576 >= 1024 ? (bytes / 1073741824).toFixed(1) + ' GB' : Math.round(bytes / 1048576) + ' MB');
const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
const isStandalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;

const settings = JSON.parse(localStorage.getItem('rockscene:settings') || '{}');
const saveSettings = () => localStorage.setItem('rockscene:settings', JSON.stringify(settings));

/* ---------------- state ---------------- */
const state = {
  tab: 'home',
  tracks: [],
  playlists: [],
  covers: new Map(), // track id -> object URL of stored cover
  lib: { filter: 'all', sort: 'recent', query: '' },
  disc: { source: 'all', query: '', results: null, loading: false, error: null, item: null, token: 0 },
  openPlaylist: null,
  home: { page: null, chart: null, chartBusy: false, finds: null, findsBusy: false },
  artist: null, // { name, popular, loading } while an artist page is open
  downloads: new Map(), // track id -> progress 0..1
  mood: { id: null, lang: settings.moodLang || '', source: 'archive', results: null, loading: false, error: null, token: 0 },
  ident: {
    mode: 'nearby', // nearby | hum | words
    status: 'idle', // idle | listening | thinking | done | error
    left: 0, transcript: '', results: null, error: null, ctrl: null,
    history: JSON.parse(localStorage.getItem('rockscene:found') || '[]'),
  },
};
const lists = {}; // list id -> array of tracks, for click handling
// Fast lookup by id (the library can hold thousands of songs). The index rebuilds itself when songs are added or removed;
// a song replaced in place keeps its position, so the index still finds the fresh copy.
let idIndex = new Map(), idArr = null, idLen = -1;
const byId = (id) => {
  if (idArr !== state.tracks || idLen !== state.tracks.length) {
    idIndex = new Map(state.tracks.map((t, i) => [t.id, i]));
    idArr = state.tracks;
    idLen = state.tracks.length;
  }
  const i = idIndex.get(id);
  const t = i === undefined ? undefined : state.tracks[i];
  if (t && t.id === id) return t;
  if (i !== undefined) { idLen = -1; return byId(id); } // shifted: rebuild once
  return undefined;
};
const libVersion = (t) => byId(t.id) || t;
const coverOf = (t) => (t && (state.covers.get(t.id) || t.cover)) || '';

const player = new Player({
  getBlob: (id) => db.get('blobs', id),
  getCover: (t) => coverOf(libVersion(t)),
});

/* ---------------- storage ops ---------------- */
async function loadLibrary() {
  state.tracks = await db.all('tracks');
  state.playlists = (await db.all('playlists')).sort((a, b) => a.createdAt - b.createdAt);
  await Promise.all(state.tracks.filter((t) => t.hasCover && !state.covers.has(t.id)).map(async (t) => {
    const b = await db.get('blobs', 'c:' + t.id);
    if (b) state.covers.set(t.id, URL.createObjectURL(b));
  }));
}

// quiet: background bookkeeping (e.g. preview lookups) that shouldn't trigger a sync upload.
async function saveTrack(t, quiet = false) {
  const clean = { ...t };
  delete clean.blob;
  if (!quiet) clean.mod = Date.now();
  await db.put('tracks', clean);
  const i = state.tracks.findIndex((x) => x.id === t.id);
  if (i >= 0) state.tracks[i] = clean; else state.tracks.push(clean);
  player.refreshTrack(clean);
  if (!quiet) markDirty();
  return clean;
}

async function savePlaylist(p, quiet = false) {
  if (!quiet) { p = { ...p, mod: Date.now() }; markDirty(); }
  await db.put('playlists', p);
  const i = state.playlists.findIndex((x) => x.id === p.id);
  if (i >= 0) state.playlists[i] = p; else state.playlists.push(p);
}

let persistAsked = false;
async function requestPersist() {
  if (persistAsked || !navigator.storage?.persist) return;
  persistAsked = true;
  try { await navigator.storage.persist(); } catch { /* ignore */ }
}

function probeDuration(blob) {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(blob);
    let done = false;
    const finish = (d) => { if (done) return; done = true; URL.revokeObjectURL(url); a.removeAttribute('src'); resolve(isFinite(d) ? d : 0); };
    a.preload = 'metadata';
    a.onloadedmetadata = () => finish(a.duration);
    a.onerror = () => finish(0);
    setTimeout(() => finish(0), 8000);
    a.src = url;
  });
}

async function shrinkImage(blob, size = 500) {
  try {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, size / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k);
    c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    return await new Promise((r) => c.toBlob((b) => r(b || blob), 'image/jpeg', 0.85));
  } catch {
    return blob;
  }
}

const AUDIO_EXT = /\.(mp3|m4a|aac|ogg|oga|opus|flac|wav|webm|mp4)$/i;
async function importFiles(fileList, linkTo = null) {
  const files = [...fileList].filter((f) => f.type.startsWith('audio/') || AUDIO_EXT.test(f.name));
  if (!files.length) return toast('No audio files found');
  let added = 0, matched = 0;
  for (const f of files) {
    toast(`Adding ${added + 1} of ${files.length}…`, 60000);
    try {
      const tags = await readTags(f);
      const fromName = parseFilename(f.name);
      const id = 'local:' + uid();
      const type = f.type || 'audio/mpeg';
      const blob = new Blob([await f.arrayBuffer()], { type }); // copy into app storage
      await db.put('blobs', blob, id);
      const t = {
        id, source: 'local', offline: true, size: f.size, type,
        title: tags.title || fromName.title,
        artist: tags.artist || fromName.artist || 'Unknown artist',
        album: tags.album || '',
        duration: await probeDuration(blob),
        addedAt: Date.now() + added,
      };
      if (tags.cover) {
        const c = await shrinkImage(tags.cover);
        await db.put('blobs', c, 'c:' + id);
        t.hasCover = true;
        state.covers.set(id, URL.createObjectURL(c));
      }
      await saveTrack(t);
      added++;
      const ref = linkTo || findRef(t);
      if (ref) { await linkRef(ref, t, ref === linkTo); matched++; }
    } catch (e) {
      console.error(e);
      toast(`Couldn't add ${f.name}: ${e.message}`);
    }
  }
  toast(`Added ${plural(added, 'song')}${matched ? ` · ${matched} matched your Spotify songs` : ''}`);
  requestPersist();
  render();
}

/* ---------------- Spotify import & matching ---------------- */
// Spotify songs come in as "refs" (title/artist only, no audio). When the same song is added from
// your phone or downloaded from a free source, the ref is replaced by the playable song everywhere.
function findRef(t) {
  if (!t || t.ref || t.live) return null;
  const refs = state.tracks.filter((x) => x.ref);
  if (!refs.length) return null;
  const keys = new Set([matchKey(t.title, t.artist), matchKey(t.artist, t.title)]);
  let r = refs.find((x) => keys.has(matchKey(x.title, x.artist)));
  if (!r && (!t.artist || /unknown/i.test(t.artist) || t.source !== 'local')) {
    const nt = norm(t.title);
    const same = refs.filter((x) => norm(x.title) === nt);
    if (same.length === 1) r = same[0];
  }
  return r || null;
}

async function linkRef(ref, t, explicit = false) {
  for (const p of state.playlists) {
    if (p.trackIds.includes(ref.id)) {
      const ids = p.trackIds.map((id) => (id === ref.id ? t.id : id)).filter((id, i, a) => a.indexOf(id) === i);
      await savePlaylist({ ...p, trackIds: ids });
    }
  }
  const cur = byId(t.id) || t;
  const upd = { ...cur, fav: cur.fav || ref.fav, spotifyId: ref.id };
  if (explicit || !cur.artist || /unknown/i.test(cur.artist)) {
    // You picked this file for this song (or the file had no tags) → use Spotify's names.
    upd.title = ref.title;
    upd.artist = ref.artist || cur.artist;
    upd.album = cur.album || ref.album;
  }
  if (!upd.hasCover && !upd.cover && ref.cover) upd.cover = ref.cover;
  await saveTrack(upd);
  await db.del('tracks', ref.id);
  state.tracks = state.tracks.filter((x) => x.id !== ref.id);
}

async function autoLink(t) {
  const ref = findRef(t);
  if (ref) { await linkRef(ref, t); toast(`“${t.title}” is now in your Spotify playlists`); }
}

async function importSpotify(files) {
  toast('Reading your Spotify export…', 60000);
  let lists;
  try { lists = await parseSpotifyFiles([...files]); } catch (e) { return toast('Import failed: ' + e.message, 5000); }
  if (!lists.length) return toast('No songs found. Use Exportify CSV/zip files or Spotify data JSON files.', 5000);
  const linked = new Map(state.tracks.filter((t) => t.spotifyId).map((t) => [t.spotifyId, t.id]));
  const byKey = new Map();
  for (const t of state.tracks) if (!t.ref && !t.live) byKey.set(matchKey(t.title, t.artist), t.id);
  const newRefs = new Map();
  let total = 0, found = 0;
  const now = Date.now();
  for (const pl of lists) {
    const liked = /liked/i.test(pl.name);
    const ids = [];
    for (const s of pl.tracks) {
      total++;
      const rid = refId(s);
      let id = linked.get(rid) || byKey.get(matchKey(s.title, s.artist));
      if (id) {
        found++;
        const t = byId(id);
        if (t && (!t.spotifyId || (liked && !t.fav))) await saveTrack({ ...t, spotifyId: t.spotifyId || rid, fav: t.fav || liked });
        linked.set(rid, id);
      } else {
        id = rid;
        const existing = newRefs.get(rid) || byId(rid);
        if (!existing) {
          newRefs.set(rid, { id: rid, source: 'spotify', ref: true, title: s.title, artist: s.artist || '', album: s.album || '',
            duration: s.duration || 0, cover: s.cover || '', previewUrl: s.previewUrl || '', fav: liked, addedAt: now - total });
        } else if ((liked && !existing.fav) || (s.previewUrl && !existing.previewUrl) || (s.cover && !existing.cover)) {
          // Re-import: fill in what the earlier import didn't have (previews, covers, liked).
          newRefs.set(rid, { ...existing, fav: existing.fav || liked, previewUrl: existing.previewUrl || s.previewUrl || '', cover: existing.cover || s.cover || '' });
        }
      }
      if (!ids.includes(id)) ids.push(id);
    }
    const ex = state.playlists.find((p) => p.spotify && p.name === pl.name);
    // Re-importing merges into the existing playlist (nothing you already had is lost).
    await savePlaylist(ex ? { ...ex, trackIds: [...new Set([...ids, ...ex.trackIds])] } : { id: 'pl:' + uid(), name: pl.name, trackIds: ids, createdAt: Date.now(), spotify: true });
  }
  if (newRefs.size) {
    for (const r of newRefs.values()) r.mod = now;
    await db.putMany('tracks', [...newRefs.values()]);
    markDirty();
    const have = new Set(state.tracks.map((t) => t.id));
    state.tracks = state.tracks.map((t) => newRefs.get(t.id) || t);
    state.tracks.push(...[...newRefs.values()].filter((t) => !have.has(t.id)));
  }
  const imported = new Set(lists.flatMap((l) => l.tracks.map(refId)));
  const pv = state.tracks.filter((t) => t.ref && t.previewUrl && imported.has(t.id)).length;
  toast(`Imported ${plural(lists.length, 'playlist')} with ${total} songs${found ? ` · ${found} full songs on this phone` : ''}${pv ? ` · ${pv} play as previews` : ''}`, 6000);
  fillPreviews();
  state.tab = 'playlists';
  state.openPlaylist = lists.length === 1 ? state.playlists.find((p) => p.spotify && p.name === lists[0].name)?.id : null;
  render();
  window.scrollTo(0, 0);
}

// Songs without a Spotify preview get one (plus a cover) from iTunes, slowly in the background (iTunes allows ~20 lookups a minute).
// Progress is saved per song, so it picks up again next time the app opens.
let filling = false;
async function fillPreviews() {
  if (filling || !navigator.onLine) return;
  filling = true;
  try {
    for (;;) {
      const t = state.tracks.find((x) => x.ref && !x.previewUrl && !x.pvTried);
      if (!t) break;
      let upd = { pvTried: true };
      try {
        const res = await finder.itunesSearch(`${norm(t.title)} ${norm(firstArtist(t.artist))}`.trim(), guessCountry());
        const want = norm(t.title), who = norm(firstArtist(t.artist));
        const m = res.find((r) => r.preview && (norm(r.title).includes(want) || want.includes(norm(r.title))) && (!who || norm(r.artist).includes(who) || who.includes(norm(firstArtist(r.artist)))))
          || res.find((r) => r.preview && norm(r.title) === want);
        if (m) upd = { previewUrl: m.preview, cover: t.cover || m.cover };
      } catch { await sleep(30000); continue; } // rate-limited or offline: wait and retry
      const cur = byId(t.id);
      if (cur) await saveTrack({ ...cur, ...upd }, true);
      await sleep(3200);
    }
  } finally { filling = false; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// What actually plays for a row: the real song, or its 30-second preview for songs you don't have yet.
const playableOf = (t) => { const x = libVersion(t); return x.live ? null : x.ref ? (x.previewUrl ? previewOf(x) : null) : (x.preview && !x.url ? null : x); };

function findOnline(t) {
  const d = state.disc;
  state.tab = 'discover';
  state.mood.id = null;
  d.source = 'archive';
  d.item = null;
  runSearch(`${norm(t.title)} ${norm(firstArtist(t.artist))}`.trim());
  window.scrollTo(0, 0);
}

let pendingLink = null;
function refMenu(t, listId) {
  const pl = listId === 'pl' && state.openPlaylist;
  menu(t.title, [
    t.previewUrl && { label: 'Play 30-second preview', icon: 'play', fn: () => player.playList([previewOf(t)], 0) },
    { label: 'Find a free full version online', icon: 'search', fn: () => findOnline(t) },
    { label: 'I have this song — pick the file', icon: 'folder', fn: () => { pendingLink = t; $('#linkInput').click(); } },
    { label: 'Add to playlist', icon: 'list', fn: () => pickPlaylist(t) },
    t.previewUrl && { label: 'Start song radio', icon: 'radio', fn: () => startRadio(t) },
    t.artist && { label: 'Go to artist', icon: 'smile', fn: () => openArtist(artistsOf(t.artist)[0]) },
    { label: 'Share', icon: 'share', fn: () => shareSong(t) },
    { label: 'Play the full song on YouTube', icon: 'external', fn: () => window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(`${t.title} ${t.artist}`)}`, '_blank', 'noopener') },
    pl && { label: 'Remove from this playlist', icon: 'x', fn: () => removeFromPlaylist(pl, t.id) },
    { label: 'Remove this song', icon: 'trash', danger: true, fn: () => deleteTrack(t) },
  ], `${t.artist ? t.artist + ' · ' : ''}${t.source === 'spotify' ? 'from Spotify, ' : ''}not on this device yet`);
}

async function addToLibrary(t, quiet) {
  if (byId(t.id)) return byId(t.id);
  const saved = await saveTrack({ ...t, offline: false, addedAt: Date.now() });
  if (!t.live) await autoLink(saved);
  if (!quiet) toast(t.live ? `Saved station “${t.title}”` : `Added “${t.title}” to library`);
  render();
  return saved;
}

function setDownloadProgress(id) {
  const p = state.downloads.get(id);
  document.querySelectorAll('[data-dl]').forEach((el) => {
    if (el.dataset.dl !== id) return;
    if (el.classList.contains('dl-btn')) el.style.setProperty('--p', Math.round((p || 0) * 100));
    else el.textContent = p === undefined ? '' : Math.round(p * 100) + '%';
  });
}

async function downloadTrack(t, quiet) {
  t = libVersion(t);
  const wasInLib = !!byId(t.id);
  if (t.live) return toast("Live radio can't be downloaded");
  if (t.preview) return toast('Previews can’t be downloaded — tap “Find a free version”');
  if (t.offline || state.downloads.has(t.id)) return;
  state.downloads.set(t.id, 0);
  render();
  try {
    const res = await fetch(t.download || t.url, { cache: 'no-store' });
    if (!res.ok) throw new Error(res.status === 401 || res.status === 403 ? 'this file is restricted' : 'server said ' + res.status);
    const total = +res.headers.get('content-length') || 0;
    const type = res.headers.get('content-type') || 'audio/mpeg';
    let blob;
    if (res.body && total) {
      const reader = res.body.getReader();
      const chunks = [];
      let got = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        state.downloads.set(t.id, got / total);
        setDownloadProgress(t.id);
      }
      blob = new Blob(chunks, { type });
    } else blob = await res.blob();
    await db.put('blobs', blob, t.id);
    const saved = { ...t, offline: true, size: blob.size, addedAt: t.addedAt || Date.now() };
    if (t.cover && !t.hasCover && t.source !== 'archive') { // archive.org images can't be saved (no CORS)
      try {
        const cr = await fetch(t.cover, { cache: 'no-store' });
        if (cr.ok) {
          const cb = await shrinkImage(await cr.blob());
          await db.put('blobs', cb, 'c:' + t.id);
          saved.hasCover = true;
          state.covers.set(t.id, URL.createObjectURL(cb));
        }
      } catch { /* cover is optional */ }
    }
    await saveTrack(saved);
    if (!quiet) toast(`Downloaded “${t.title}” — plays offline now`);
    if (!wasInLib) await autoLink(saved);
    requestPersist();
  } catch (e) {
    toast(`Download failed: ${e.message === 'Failed to fetch' ? 'network or site blocked it' : e.message}`);
  } finally {
    state.downloads.delete(t.id);
    render();
  }
}

async function downloadAll(tracks) {
  const todo = tracks.filter((t) => canDownload(libVersion(t)) && !libVersion(t).offline);
  if (!todo.length) return toast('Everything here is already downloaded');
  toast(`Downloading ${plural(todo.length, 'song')}…`);
  for (const t of todo) await downloadTrack(t, true);
  toast('Downloads finished');
}

async function removeDownload(t) {
  await db.del('blobs', t.id);
  await saveTrack({ ...t, offline: false, size: 0 });
  toast('Download removed (still streams online)');
  render();
}

async function deleteTrack(t) {
  tombstone(t.id);
  await db.del('tracks', t.id);
  await db.del('blobs', t.id);
  await db.del('blobs', 'c:' + t.id);
  const cov = state.covers.get(t.id);
  if (cov) { URL.revokeObjectURL(cov); state.covers.delete(t.id); }
  state.tracks = state.tracks.filter((x) => x.id !== t.id);
  for (const p of state.playlists) {
    if (p.trackIds.includes(t.id)) await savePlaylist({ ...p, trackIds: p.trackIds.filter((id) => id !== t.id) });
  }
  toast(`Deleted “${t.title}”`);
  render();
}

async function toggleFav(t) {
  const lt = byId(t.id) || (await addToLibrary(t, true));
  await saveTrack({ ...lt, fav: !lt.fav });
  toast(lt.fav ? 'Removed from favorites' : 'Added to favorites');
  render();
}

/* ---------------- UI primitives ---------------- */
let toastTimer;
function toast(msg, ms = 2600) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

function openSheet(html, onClick) {
  const wrap = $('#sheet');
  wrap.querySelector('.sheet').innerHTML = `<div class="grab"></div>${html}`;
  wrap.classList.remove('hidden');
  requestAnimationFrame(() => wrap.classList.add('open'));
  wrap.onclick = (e) => {
    if (e.target === wrap) return closeSheet();
    onClick?.(e);
  };
}
function closeSheet() {
  const wrap = $('#sheet');
  wrap.classList.remove('open');
  setTimeout(() => wrap.classList.add('hidden'), 200);
}

function menu(title, items, subtitle) {
  items = items.filter(Boolean);
  openSheet(
    `${title ? `<div class="sheet-title">${esc(title)}${subtitle ? `<small>${esc(subtitle)}</small>` : ''}</div>` : ''}` +
      items.map((it, k) => `<button class="sheet-item ${it.danger ? 'danger' : ''}" data-k="${k}">${it.icon ? I[it.icon] : ''}<span>${esc(it.label)}</span></button>`).join(''),
    (e) => {
      const b = e.target.closest('.sheet-item');
      if (!b) return;
      closeSheet();
      items[+b.dataset.k].fn();
    }
  );
}

function askText(title, value = '', placeholder = '') {
  return new Promise((resolve) => {
    openSheet(
      `<div class="sheet-title">${esc(title)}</div>
       <form class="ask"><input name="v" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" maxlength="80">
       <div class="row-btns"><button type="button" class="btn ghost" data-cancel>Cancel</button><button class="btn primary">Save</button></div></form>`,
      (e) => { if (e.target.closest('[data-cancel]')) { closeSheet(); resolve(null); } }
    );
    const form = $('#sheet form');
    const input = form.querySelector('input');
    setTimeout(() => input.focus(), 50);
    form.onsubmit = (e) => { e.preventDefault(); closeSheet(); resolve(input.value.trim() || null); };
  });
}

function confirmBox(title, text, okLabel = 'Delete') {
  return new Promise((resolve) => {
    openSheet(
      `<div class="sheet-title">${esc(title)}</div><p class="sheet-text">${esc(text)}</p>
       <div class="row-btns pad"><button class="btn ghost" data-no>Cancel</button><button class="btn danger" data-yes>${esc(okLabel)}</button></div>`,
      (e) => {
        if (e.target.closest('[data-yes]')) { closeSheet(); resolve(true); }
        else if (e.target.closest('[data-no]')) { closeSheet(); resolve(false); }
      }
    );
  });
}

/* ---------------- rows ---------------- */
function thumb(t, cls = 'thumb') {
  // Spotify covers are 640px; rows only need a small one (much less data and memory on phones).
  const cov = coverOf(libVersion(t)).replace('/ab67616d0000b273', '/ab67616d00001e02');
  const letter = esc((t.title || '?').trim()[0] || '?');
  return `<div class="${cls}" data-letter="${letter}">${cov ? `<img src="${esc(cov)}" alt="" loading="lazy">` : ''}${t.live ? '<em class="live">LIVE</em>' : ''}</div>`;
}

const canDownload = (t) => !t.live && !t.preview && !t.ref && t.source !== 'local';
const DL_LISTS = new Set(['item', 'disc', 'mood', 'allfree']); // lists that show a one-tap download button
const RING = '<svg class="ring" viewBox="0 0 36 36" aria-hidden="true"><circle cx="18" cy="18" r="14"/><circle class="fg" cx="18" cy="18" r="14" pathLength="100"/></svg>';

function trackRow(t, listId, i) {
  const lt = libVersion(t);
  const playing = player.current?.id === t.id || player.current?.id === 'pv:' + t.id;
  const dl = state.downloads.get(t.id);
  const sub = lt.ref
    ? [t.artist, lt.previewUrl ? '30s preview' : 'not on device'].filter(Boolean).join(' · ')
    : [t.artist, t.duration ? fmt(t.duration) : ''].filter(Boolean).join(' · ');
  const tag = lt.ref ? `<span class="sp-tag">${lt.source === 'spotify' ? 'Spotify' : 'Saved'}</span>` : t.preview ? '<span class="sp-tag pv">30s preview</span>' : '';
  const saved = t.preview && byId('fd:' + matchKey(t.title, t.artist));
  const dlBtn = t.preview
    ? `<button class="icon-btn add-btn${saved ? ' on' : ''}" data-act="quickAdd" data-list="${listId}" data-i="${i}" aria-label="${saved ? 'In your library' : 'Add to library'}">${saved ? I.check : I.plus}</button>`
    : DL_LISTS.has(listId) && canDownload(lt) && !lt.offline
    ? `<button class="icon-btn dl-btn${dl !== undefined ? ' busy' : ''}" data-act="dl" data-list="${listId}" data-i="${i}" data-dl="${esc(t.id)}" style="--p:${Math.round((dl || 0) * 100)}" aria-label="Download for offline">${dl !== undefined ? RING : I.download}</button>`
    : `<span class="pct" data-dl="${esc(t.id)}">${dl !== undefined ? Math.round(dl * 100) + '%' : ''}</span>`;
  return `<div class="row${playing ? ' playing' : ''}${lt.ref && !lt.previewUrl ? ' ref' : ''}" data-act="play" data-list="${listId}" data-i="${i}" style="--i:${Math.min(i, 14)}">
    ${thumb(t)}
    <div class="meta"><div class="t">${playing ? `<span class="eq${player.playing ? ' on' : ''}"><i></i><i></i><i></i></span>` : ''}${esc(t.title)}</div>
      <div class="s">${tag}${lt.offline ? `<span class="badge" title="Downloaded">${I.check}</span>` : ''}${lt.fav && !lt.ref ? `<span class="badge fav">${I.heartFill}</span>` : ''}${esc(sub)}</div></div>
    ${dlBtn}
    <button class="icon-btn" data-act="menu" data-list="${listId}" data-i="${i}" aria-label="More options">${I.more}</button>
  </div>`;
}

// Long lists are drawn in pages of 60 rows; more appear as you scroll (keeps phones fast with big libraries).
const PAGE = 60;
let shownRows = {}; // rows already drawn per list, so a quick redraw (song change, ♥) doesn't shrink the list and jump the page
function trackList(tracks, listId, empty = '') {
  lists[listId] = tracks;
  if (!tracks.length) return empty;
  const n = Math.max(PAGE, shownRows[listId] || 0);
  const first = tracks.slice(0, n).map((t, i) => trackRow(t, listId, i)).join('');
  const more = tracks.length > n ? `<div class="more-rows" data-more="${listId}" data-next="${n}"></div>` : '';
  return `<div class="list">${first}${more}</div>`;
}
const moreObserver = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const el = e.target, id = el.dataset.more, from = +el.dataset.next, all = lists[id] || [];
    const html = all.slice(from, from + PAGE).map((t, k) => trackRow(t, id, from + k)).join('');
    el.insertAdjacentHTML('beforebegin', html);
    shownRows[id] = from + PAGE;
    if (from + PAGE >= all.length) { moreObserver.unobserve(el); el.remove(); } else { el.dataset.next = from + PAGE; moreObserver.unobserve(el); moreObserver.observe(el); } // re-check: keeps filling on fast scrolls
  }
}, { rootMargin: '600px' }) : null;
function watchMore(root) {
  root.querySelectorAll('[data-more]').forEach((el) => {
    if (moreObserver) moreObserver.observe(el);
    else { // very old browsers: just draw everything
      const id = el.dataset.more, from = +el.dataset.next;
      el.insertAdjacentHTML('beforebegin', (lists[id] || []).slice(from).map((t, k) => trackRow(t, id, from + k)).join(''));
      el.remove();
    }
  });
}

function trackMenu(t, listId) {
  const lt = libVersion(t);
  if (lt.ref) return refMenu(lt, listId);
  if (t.preview) return previewMenu(t);
  const inLib = !!byId(t.id);
  const canDl = canDownload(lt);
  const pl = listId === 'pl' && state.openPlaylist;
  menu(t.title, [
    { label: 'Play next', icon: 'next', fn: () => { player.playNext(lt); toast('Plays next'); } },
    { label: 'Add to queue', icon: 'queue', fn: () => { player.enqueue(lt); toast('Added to queue'); } },
    !inLib && { label: t.live ? 'Save station to library' : 'Add to library', icon: 'plus', fn: () => addToLibrary(t) },
    !t.live && { label: 'Add to playlist', icon: 'list', fn: () => pickPlaylist(t) },
    { label: lt.fav ? 'Remove from favorites' : 'Add to favorites', icon: 'heart', fn: () => toggleFav(t) },
    !t.live && { label: 'Start song radio', icon: 'radio', fn: () => startRadio(lt) },
    !t.live && t.artist && { label: 'Go to artist', icon: 'smile', fn: () => openArtist(artistsOf(t.artist)[0]) },
    !t.live && { label: 'Share', icon: 'share', fn: () => shareSong(t) },
    canDl && !lt.offline && { label: 'Download for offline', icon: 'download', fn: () => downloadTrack(t) },
    canDl && lt.offline && { label: 'Remove download', icon: 'cloud', fn: () => removeDownload(lt) },
    pl && { label: 'Remove from this playlist', icon: 'x', fn: () => removeFromPlaylist(pl, t.id) },
    inLib && { label: 'Delete from library', icon: 'trash', danger: true, fn: async () => {
      if (await confirmBox('Delete song?', lt.source === 'local' ? 'The song file will be removed from this app.' : 'It will be removed from your library and downloads.')) deleteTrack(lt);
    } },
  ], t.artist);
}

/* ---------------- playlists ---------------- */
async function createPlaylist(name) {
  name = name || (await askText('New playlist', '', 'My playlist'));
  if (!name) return null;
  const p = { id: 'pl:' + uid(), name, trackIds: [], createdAt: Date.now() };
  await savePlaylist(p);
  render();
  return p;
}

async function pickPlaylist(t) {
  const add = async (p) => {
    const lt = byId(t.id) || (await addToLibrary(t, true));
    if (p.trackIds.includes(lt.id)) return toast(`Already in “${p.name}”`);
    await savePlaylist({ ...p, trackIds: [...p.trackIds, lt.id] });
    toast(`Added to “${p.name}”`);
    render();
  };
  menu('Add to playlist', [
    { label: 'New playlist…', icon: 'plus', fn: async () => { const p = await createPlaylist(); if (p) add(p); } },
    ...state.playlists.map((p) => ({ label: `${p.name}  (${p.trackIds.length})`, icon: 'list', fn: () => add(p) })),
  ]);
}

async function removeFromPlaylist(id, trackId) {
  const p = state.playlists.find((x) => x.id === id);
  if (!p) return;
  await savePlaylist({ ...p, trackIds: p.trackIds.filter((x) => x !== trackId) });
  render();
}

/* ---------------- views ---------------- */
const TITLES = { home: 'Home', library: 'Your Library', discover: 'Search', identify: 'Find a song', playlists: 'Playlists', settings: 'Settings' };

let enterTimer;
function render(animate = false) {
  $('#viewTitle').textContent = state.tab === 'home' ? greeting() : TITLES[state.tab];
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  const view = $('#view');
  if (animate) { // replay the entrance animation only when the screen really changes
    shownRows = {};
    view.classList.remove('enter');
    void view.offsetWidth;
    view.classList.add('enter');
    clearTimeout(enterTimer);
    enterTimer = setTimeout(() => view.classList.remove('enter'), 900);
  } else view.classList.remove('enter'); // a quick re-render shouldn't make the screen fade in again
  const html = state.artist ? viewArtist() : { home: viewHome, library: viewLibrary, discover: viewDiscover, identify: viewIdentify, playlists: viewPlaylists, settings: viewSettings }[state.tab]();
  const focusId = document.activeElement?.id;
  const caret = document.activeElement?.selectionStart;
  view.innerHTML = html;
  watchMore(view);
  if (focusId && view.querySelector('#' + focusId)) {
    const el = view.querySelector('#' + focusId);
    el.focus();
    try { el.setSelectionRange(caret, caret); } catch { /* not a text input */ }
  }
  renderPlayerUI();
}

function filteredLibrary() {
  const { filter, sort, query } = state.lib;
  let ts = state.tracks.filter((t) =>
    filter === 'spotify' ? t.ref
      : t.ref ? filter === 'all' || (filter === 'fav' && t.fav && t.previewUrl) // Spotify & saved songs show in "All"; liked ones in Favorites
      : filter === 'all' ? true : filter === 'offline' ? t.offline : filter === 'fav' ? t.fav : filter === 'radio' ? t.live : !t.offline && !t.live
  );
  if (query) {
    const q = query.toLowerCase();
    ts = ts.filter((t) => `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(q));
  }
  const cmp = {
    recent: (a, b) => (b.addedAt || 0) - (a.addedAt || 0),
    title: (a, b) => a.title.localeCompare(b.title),
    artist: (a, b) => (a.artist || '').localeCompare(b.artist || '') || a.title.localeCompare(b.title),
  }[sort];
  return ts.sort(cmp);
}

function noMatch() {
  const q = state.lib.query.trim();
  return q
    ? `<div class="empty"><p>“${esc(q)}” isn’t in your library yet.</p><button class="btn primary" data-act="webSearch" data-v="${esc(q)}">${I.search}<span>Search the internet</span></button></div>`
    : '<div class="empty"><p>Nothing here yet.</p></div>';
}

function viewLibrary() {
  const ts = filteredLibrary();
  const chips = [['all', 'All'], ['offline', 'Downloaded'], ['fav', 'Favorites'], ['stream', 'Online'], ['radio', 'Radio']];
  if (state.tracks.some((t) => t.ref)) chips.push(['spotify', 'Spotify']);
  const install = deferredInstall && !settings.hideInstall
    ? `<div class="banner"><span>${I.download}</span><div><b>Install Rock Scene</b><small>Add it to your home screen like a normal app.</small></div><button class="btn primary sm" data-act="install">Install</button><button class="icon-btn" data-act="hideInstall" aria-label="Dismiss">${I.x}</button></div>` : '';
  const empty = state.tracks.length
    ? noMatch()
    : `<div class="empty big">${I.music}<h2>Your library is empty</h2><p>Add songs from your phone, or find free music and radio in Discover.</p>
       <div class="row-btns center"><button class="btn primary" data-act="addFiles">${I.plus} Add songs</button><button class="btn ghost" data-act="tab" data-tab="discover">${I.search} Discover</button></div>
       ${sync.code ? '' : `<p class="muted" style="margin-top:18px">Already use Rock Scene on another device?</p><button class="btn ghost" data-act="joinSync">${I.refresh} Paste my sync link</button>`}</div>`;
  return `${install}
    <div class="toolbar">
      <label class="search">${I.search}<input id="libSearch" type="search" placeholder="Search your library" value="${esc(state.lib.query)}" autocomplete="off"></label>
      <button class="btn primary sm" data-act="addMenu" aria-label="Add songs">${I.plus}<span>Add</span></button>
    </div>
    <div class="chips">${chips.map(([k, l]) => `<button class="chip${state.lib.filter === k ? ' on' : ''}" data-act="libFilter" data-v="${k}">${l}</button>`).join('')}
      <button class="chip ghost" data-act="libSort">${I.list}${{ recent: 'Recent', title: 'A–Z', artist: 'Artist' }[state.lib.sort]}</button></div>
    ${ts.length ? `<div class="actions"><button class="btn round" data-act="playAll" data-list="lib">${I.play}<span>Play</span></button><button class="btn ghost round" data-act="shuffleAll" data-list="lib">${I.shuffle}<span>Shuffle</span></button><span class="count">${plural(ts.length, 'song')}</span></div>` : ''}
    <div id="libList">${trackList(ts, 'lib', empty)}</div>`;
}

const QUICK = {
  all: ['arijit singh', 'ap dhillon', 'shreya ghoshal', 'kesariya', 'imagine dragons', 'lofi', 'old hindi songs', 'punjabi', 'rock', 'taylor swift'],
  archive: ['rock', 'lofi', 'jazz', 'classical', 'piano', 'hindustani', 'bollywood', 'ambient', 'blues', 'electronic'],
  radio: ['rock', 'bollywood', 'hindi', 'lofi', 'pop', 'jazz', 'classical', 'tamil', 'punjabi', 'news'],
  jamendo: ['rock', 'lofi', 'chill', 'pop', 'acoustic', 'electronic', 'piano', 'hip hop', 'indian', 'cinematic'],
};

function greeting() {
  const h = new Date().getHours();
  return h < 5 ? 'Late-night vibes' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

const skeleton = (n = 6) => `<div class="list">${'<div class="row skel"><div class="thumb"></div><div class="meta"><div class="t"></div><div class="s"></div></div></div>'.repeat(n)}</div>`;

function viewDiscover() {
  const d = state.disc;
  if (d.item) return viewArchiveItem(d.item);
  if (state.mood.id) return viewMood();
  const segs = [['all', 'All', I.search], ['archive', 'Free', I.music], ['radio', 'Radio', I.radio], ['jamendo', 'Jamendo', I.cloud]];
  const hint = {
    all: 'Searches everything at once: every song in the music catalog (30-second previews), free full songs you can download, and live radio.',
    archive: 'Millions of free & legal tracks from the Internet Archive: public domain, Creative Commons, netlabels and live concerts. Stream or download.',
    radio: 'Thousands of live radio stations worldwide, many playing the latest hits. Stream only.',
    jamendo: 'Creative Commons songs from independent artists. Stream or download. Needs a free key (Settings).',
  }[d.source];
  const searching = d.loading || d.error || d.results;
  const recentQ = searches();
  const recentBlock = recentQ.length ? `<h3 class="section-h"><span>Recent searches</span><button class="link-btn" data-act="clearSearches">Clear</button></h3>
    <div class="chips">${recentQ.map((q) => `<button class="chip recent-q" data-act="quick" data-v="${esc(q)}">${I.search}${esc(q)}</button>`).join('')}</div>` : '';
  const home = `${recentBlock}<section class="hero"><p class="eyebrow">${greeting()}</p><h2>What’s the mood?</h2></section>
    <div class="mood-grid">${MOODS.map((m, k) => `<button class="mood-card" data-act="openMood" data-v="${m.id}" style="--c1:${m.colors[0]};--c2:${m.colors[1]};--i:${k}"><span class="mood-emoji">${m.emoji}</span><b>${m.label}</b><small>${m.sub}</small></button>`).join('')}</div>
    <button class="promo" data-act="tab" data-tab="identify"><span class="promo-ic">${I.mic}</span><div><b>Song stuck in your head?</b><small>Hum it, say the words, or let Rock Scene listen.</small></div>${I.back.replace('<svg', '<svg style="transform:scaleX(-1)"')}</button>`;
  return `<div class="seg seg4">${segs.map(([k, l, ic]) => `<button class="${d.source === k ? 'on' : ''}" data-act="discSource" data-v="${k}">${ic}<span>${l}</span></button>`).join('')}</div>
    <form class="toolbar" id="discForm"><label class="search">${I.search}<input id="discSearch" type="search" enterkeyhint="search" placeholder="${d.source === 'radio' ? 'Station name or genre' : d.source === 'all' ? 'Search any song, artist or station' : 'Song, artist or genre'}" value="${esc(d.query)}" autocomplete="off"></label>${searching ? `<button type="button" class="icon-btn" data-act="clearSearch" aria-label="Back to moods">${I.x}</button>` : ''}<button class="btn primary sm">Go</button></form>
    <div class="chips">${QUICK[d.source].map((q) => `<button class="chip${d.query === q ? ' on' : ''}" data-act="quick" data-v="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    ${searching ? `<p class="hint">${hint}</p><div id="discResults">${discResults()}</div>` : home}`;
}

function viewMood() {
  const s = state.mood;
  const m = moodById(s.id);
  const srcs = [['archive', 'Songs', I.music], ['radio', 'Radio', I.radio], ['jamendo', 'Jamendo', I.cloud]];
  const list = s.results || [];
  let body;
  if (s.loading) body = `<p class="hint center mixing">${I.sparkle} Mixing your ${esc(m.label.toLowerCase())} playlist…</p>${skeleton(7)}`;
  else if (s.error) {
    const needKey = s.source === 'jamendo' && !settings.jamendoId;
    body = `<div class="empty"><p>${esc(s.error)}</p>${needKey ? '<button class="btn primary" data-act="tab" data-tab="settings">Open Settings</button>' : '<button class="btn ghost" data-act="moodRefresh">Try again</button>'}</div>`;
  } else if (s.results && !list.length) body = '<div class="empty"><p>Nothing found for this mix. Try another language or source.</p></div>';
  else {
    const songs = s.source !== 'radio';
    body = `<div class="actions wrap">
        ${songs ? `<button class="btn round" data-act="playAll" data-list="mood">${I.play}<span>Play mix</span></button><button class="btn ghost round" data-act="shuffleAll" data-list="mood">${I.shuffle}<span>Shuffle</span></button><button class="btn ghost round" data-act="downloadList" data-list="mood">${I.download}<span>Download all</span></button>` : ''}
        <button class="btn ghost round" data-act="moodRefresh" data-v="fresh">${I.refresh}<span>New mix</span></button></div>
      ${songs ? '' : '<p class="hint">Tap a station to tune in.</p>'}
      ${trackList(list, 'mood')}`;
  }
  return `<button class="back" data-act="closeMood">${I.back}<span>All moods</span></button>
    <div class="mood-hero" style="--c1:${m.colors[0]};--c2:${m.colors[1]}"><span class="mood-emoji">${m.emoji}</span><div><h2>${esc(m.label)}</h2><p>${esc(m.sub)}</p></div></div>
    <div class="chips">${LANGS.map((l) => `<button class="chip${s.lang === l.id ? ' on' : ''}" data-act="moodLang" data-v="${l.id}">${esc(l.label)}</button>`).join('')}</div>
    <div class="seg">${srcs.map(([k, l, ic]) => `<button class="${s.source === k ? 'on' : ''}" data-act="moodSource" data-v="${k}">${ic}<span>${l}</span></button>`).join('')}</div>
    <div id="moodResults">${body}</div>`;
}

async function runMood(fresh = false) {
  const s = state.mood;
  const tok = ++s.token;
  s.loading = true; s.error = null; s.results = null;
  render();
  try {
    const r = await moodMix(s.id, { lang: s.lang, source: s.source, jamendoId: settings.jamendoId, fresh });
    if (tok !== s.token) return;
    s.results = r;
  } catch (e) {
    if (tok !== s.token) return;
    s.error = e.message === 'Failed to fetch' ? 'No internet connection, or the source is down.' : e.message;
  }
  s.loading = false;
  if (state.tab === 'discover' && state.mood.id) render(true);
}

function discResults() {
  const d = state.disc;
  if (d.source === 'all' && d.results && !Array.isArray(d.results)) return allResults(d.results);
  if (d.loading) return d.source === 'archive' ? `<div class="grid">${'<div class="card skel"><div class="card-art"></div><div class="card-t"></div></div>'.repeat(6)}</div>` : skeleton(8);
  if (d.error) {
    const needKey = d.source === 'jamendo' && !settings.jamendoId;
    return `<div class="empty"><p>${esc(d.error)}</p>${needKey ? `<button class="btn primary" data-act="tab" data-tab="settings">Open Settings</button>` : `<button class="btn ghost" data-act="retry">Try again</button>`}</div>`;
  }
  if (!d.results) return '';
  if (!d.results.length) return `<div class="empty"><p>No results. Try another word.</p></div>`;
  if (d.source === 'archive') {
    return `<div class="grid">${d.results.map((r) => `<button class="card" data-act="openItem" data-id="${esc(r.id)}">
      <div class="card-art" data-letter="${esc((r.title || '?')[0])}"><img src="${esc(r.cover)}" alt="" loading="lazy"></div>
      <div class="card-t">${esc(r.title)}</div><div class="card-s">${esc(r.creator)}</div></button>`).join('')}</div>`;
  }
  const allBtns = d.source === 'jamendo'
    ? `<div class="actions"><button class="btn round" data-act="playAll" data-list="disc">${I.play}<span>Play all</span></button><button class="btn ghost round" data-act="downloadList" data-list="disc">${I.download}<span>Download all</span></button></div>` : '';
  return allBtns + trackList(d.results, 'disc');
}

function viewArchiveItem(item) {
  const head = `<button class="back" data-act="closeItem">${I.back}<span>Back to results</span></button>`;
  if (item.loading) return head + `<div class="loading"><span class="spin"></span>Loading…</div>`;
  if (item.error) return head + `<div class="empty"><p>${esc(item.error)}</p></div>`;
  const tracks = item.tracks || [];
  return `${head}
    <div class="album-head">
      <div class="album-art" data-letter="${esc((item.title || '?')[0])}"><img src="${esc(item.cover)}" alt=""></div>
      <div><h2>${esc(item.title)}</h2><p>${esc(item.creator || '')}</p><p class="muted">${plural(tracks.length, 'track')}</p></div>
    </div>
    ${tracks.length ? `<div class="actions wrap">
      <button class="btn round" data-act="playAll" data-list="item">${I.play}<span>Play</span></button>
      <button class="btn ghost round" data-act="saveList" data-list="item">${I.plus}<span>Save all</span></button>
      <button class="btn ghost round" data-act="downloadList" data-list="item">${I.download}<span>Download all</span></button>
      <a class="btn ghost round" href="https://archive.org/details/${encodeURIComponent(item.id)}" target="_blank" rel="noopener">Source</a></div>` : ''}
    ${trackList(tracks, 'item', `<div class="empty"><p>No playable MP3 files in this item.</p></div>`)}`;
}

/* ---------------- home ---------------- */
// Made-for-you mixes, recently played, charts and your top artists, all worked out on this device from your library.
const isPlayable = (t) => !!playableOf(t);
let fyMemo = { key: '', g: null, mixes: [], artists: [] };
function forYou() {
  const key = `${state.tracks.length}|${state.playlists.length}|${state.playlists.reduce((a, p) => a + p.trackIds.length, 0)}|${today()}`;
  if (fyMemo.key !== key) {
    const g = buildGraph(state.tracks, state.playlists);
    fyMemo = { key, g, mixes: makeMixes(g, state.playlists, isPlayable), artists: topArtists(g, isPlayable, 12) };
  }
  const { g } = fyMemo;
  const finds = state.home.finds?.length
    ? [{ id: 'finds', kind: 'finds', name: 'Weekly Finds', sub: 'New-to-you songs from artists you love · fresh every Monday', tracks: state.home.finds }] : [];
  return { g, mixes: [...fyMemo.mixes, ...[onRepeat(g, isPlayable), rediscover(g, isPlayable)].filter(Boolean), ...finds], artists: fyMemo.artists };
}
const graph = () => forYou().g;
const COUNTRY = { in: 'India', us: 'USA', gb: 'UK', pk: 'Pakistan', ae: 'UAE', ca: 'Canada', au: 'Australia', bd: 'Bangladesh', sa: 'Saudi Arabia' };
const chartCc = () => (guessCountry() || 'us').toLowerCase();
const chartName = () => `Top songs · ${COUNTRY[state.home.chart?.cc || chartCc()] || (state.home.chart?.cc || chartCc()).toUpperCase()}`;
function homeList(id) {
  if (id === 'chart') return { id: 'chart', kind: 'chart', name: chartName(), sub: 'Most played today · 30-second previews', tracks: (state.home.chart?.songs || []).map(foundTrack) };
  return forYou().mixes.find((m) => m.id === id);
}

const small = (c) => String(c || '').replace('/ab67616d0000b273', '/ab67616d00001e02');
function collage(tracks, cls) {
  const covers = [...new Set(tracks.map((t) => small(coverOf(libVersion(t)) || t.cover)).filter(Boolean))].slice(0, 4);
  if (covers.length === 4) return `<div class="${cls} grid4">${covers.map((c) => `<img src="${esc(c)}" alt="" loading="lazy">`).join('')}</div>`;
  return `<div class="${cls}" data-letter="${esc((tracks[0]?.title || '♪')[0])}">${covers[0] ? `<img src="${esc(covers[0])}" alt="" loading="lazy">` : ''}</div>`;
}
const hsec = (title, body, more = '') => `<section class="hsec"><h3 class="section-h"><span>${title}</span>${more}</h3>${body}</section>`;
const hrow = (cards) => `<div class="hrow">${cards}</div>`;
const mixCard = (m) => `<div class="hcard" data-act="openMix" data-id="${m.id}"><div class="hc-wrap">${collage(m.tracks, 'hc-art')}
  <button class="hplay" data-act="playMix" data-id="${m.id}" aria-label="Play ${esc(m.name)}">${I.play}</button></div><b>${esc(m.name)}</b><small>${esc(m.sub)}</small></div>`;
const songCard = (t, listId, i) => `<div class="hcard" data-act="play" data-list="${listId}" data-i="${i}"><div class="hc-wrap">${thumb(t, 'hc-art')}</div><b>${esc(t.title)}</b><small>${esc(t.artist || '')}</small></div>`;
function artistCircle(a) {
  const cov = small(a.songs.map((t) => coverOf(libVersion(t)) || t.cover).find(Boolean));
  return `<div class="acard" data-act="openArtist" data-v="${esc(a.name)}"><div class="a-art" data-letter="${esc(a.name[0] || '?')}">${cov ? `<img src="${esc(cov)}" alt="" loading="lazy">` : ''}</div><b>${esc(a.name)}</b></div>`;
}

// Songs you played lately, as something that can play again.
function resolveHist(x) {
  const lib = byId(baseId(x.id));
  if (lib) return lib.live || isPlayable(lib) ? lib : null;
  return x.live || x.url ? x : null;
}

function viewHome() {
  const h = state.home;
  if (h.page) return viewHomePage();
  setTimeout(() => { loadChart(); loadFinds(); }, 0);
  const fy = forYou();
  const pc = JSON.parse(localStorage.getItem('rockscene:plays') || '{}');
  const lastPlayed = (p) => p.trackIds.reduce((m, id) => Math.max(m, pc[id]?.[1] || 0), 0) || p.createdAt / 1e3;
  const favN = state.tracks.filter((t) => t.fav && isPlayable(t)).length;
  const tiles = [
    favN && `<button class="qtile" data-act="smartList" data-v="fav"><div class="q-art smart">${I.heartFill}</div><b>Favorites</b></button>`,
    ...state.playlists.slice().sort((a, b) => lastPlayed(b) - lastPlayed(a)).slice(0, 5)
      .map((p) => `<button class="qtile" data-act="goPlaylist" data-id="${esc(p.id)}">${collage(p.trackIds.slice(0, 12).map(byId).filter(Boolean), 'q-art')}<b>${esc(p.name)}</b></button>`),
  ].filter(Boolean);
  const recent = listenHistory().map(resolveHist).filter(Boolean).slice(0, 15);
  lists.hrecent = recent;
  const chart = (h.chart?.songs || []).map(foundTrack);
  lists.hchart = chart;
  const welcome = state.tracks.length ? '' : `<section class="card-box welcome"><h3>${I.sparkle} Make Rock Scene yours</h3>
    <p>Bring your music in and this page fills up with your own mixes, recently played songs and favourite artists.</p>
    <div class="row-btns"><button class="btn primary" data-act="spotifyHelp">${I.upload}<span>Import from Spotify</span></button>
    <button class="btn ghost" data-act="addFiles">${I.plus}<span>Add songs</span></button>
    ${sync.code ? '' : `<button class="btn ghost" data-act="joinSync">${I.refresh}<span>Paste my sync link</span></button>`}</div></section>`;
  return `${welcome}
    ${tiles.length ? `<div class="qgrid">${tiles.join('')}</div>` : ''}
    ${recent.length ? hsec('Recently played', hrow(recent.map((t, i) => songCard(t, 'hrecent', i)).join('')), `<button class="link-btn" data-act="clearHistory">Clear</button>`) : ''}
    ${fy.mixes.length ? hsec('Made for you', hrow(fy.mixes.map(mixCard).join(''))) : ''}
    ${chart.length ? hsec(chartName(), hrow(chart.slice(0, 12).map((t, i) => songCard(t, 'hchart', i)).join('')), `<button class="link-btn" data-act="openChart">See all</button>`) : ''}
    ${fy.artists.length ? hsec('Your top artists', hrow(fy.artists.map(artistCircle).join(''))) : ''}
    ${hsec('Moods', `<div class="hrow moods">${MOODS.map((m) => `<button class="mchip" data-act="homeMood" data-v="${m.id}" style="--c1:${m.colors[0]};--c2:${m.colors[1]}"><span>${m.emoji}</span>${esc(m.label)}</button>`).join('')}</div>`)}`;
}

function viewHomePage() {
  const h = state.home;
  const m = homeList(h.page.type === 'chart' ? 'chart' : h.page.id);
  if (!m || !m.tracks.length) { h.page = null; return viewHome(); }
  return `<button class="back" data-act="closeHomePage">${I.back}<span>Home</span></button>
    <div class="album-head">${collage(m.tracks, 'album-art')}<div><h2>${esc(m.name)}</h2><p class="muted">${esc(m.sub)}</p><p class="muted">${plural(m.tracks.length, 'song')}</p></div></div>
    <div class="actions wrap"><button class="btn round" data-act="playAll" data-list="hpage">${I.play}<span>Play</span></button>
      <button class="btn ghost round" data-act="shuffleAll" data-list="hpage">${I.shuffle}<span>Shuffle</span></button>
      <button class="btn ghost round" data-act="saveMix">${I.plus}<span>Save as playlist</span></button></div>
    ${trackList(m.tracks, 'hpage')}`;
}

async function loadChart() {
  const h = state.home;
  if (h.chartBusy || h.chart || !navigator.onLine) return;
  const cc = chartCc();
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('rockscene:chart') || 'null'); } catch { /* ignore */ }
  if (cached?.cc === cc && Date.now() - cached.at < 6 * 36e5 && cached.songs?.length) { h.chart = cached; return state.tab === 'home' && !state.artist && render(); }
  h.chartBusy = true;
  try {
    const r = await fetch(`/api/charts?cc=${cc}`);
    if (!r.ok) throw new Error(r.status);
    const d = await r.json();
    h.chart = { cc, at: Date.now(), songs: d.songs || [] };
    try { localStorage.setItem('rockscene:chart', JSON.stringify(h.chart)); } catch { /* full */ }
  } catch { h.chart = cached || { cc, at: Date.now(), songs: [] }; }
  h.chartBusy = false;
  if (state.tab === 'home' && !state.artist && !h.page && h.chart.songs.length) render();
}

// Weekly Finds: songs by your top artists that aren't in your library yet. Picked once a week.
async function loadFinds() {
  const h = state.home;
  if (h.findsBusy || h.finds) return;
  const wk = thisWeek();
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem('rockscene:finds') || 'null'); } catch { /* ignore */ }
  if (cached?.week === wk && cached.songs?.length) { h.finds = cached.songs; return state.tab === 'home' && !state.artist && !h.page && render(); }
  const arts = forYou().artists.slice(0, 4);
  if (arts.length < 2 || !navigator.onLine) { h.finds = []; return; }
  h.findsBusy = true;
  const have = new Set(state.tracks.map((t) => matchKey(t.title, t.artist)));
  const out = [], seen = new Set();
  for (const a of arts) {
    const res = await finder.itunesSearch(a.name, guessCountry()).catch(() => []);
    for (const r of seededShuffle(res, wk + a.key)) {
      const k = matchKey(r.title, r.artist);
      if (!r.preview || have.has(k) || seen.has(k) || !artistsOf(r.artist).some((x) => artistKey(x) === a.key)) continue;
      seen.add(k);
      out.push(foundTrack(r));
      if (out.filter((t) => artistsOf(t.artist).some((x) => artistKey(x) === a.key)).length >= 6) break;
    }
    await sleep(1200);
  }
  h.findsBusy = false;
  h.finds = seededShuffle(out, wk);
  try { localStorage.setItem('rockscene:finds', JSON.stringify({ week: wk, songs: h.finds })); } catch { /* full */ }
  if (state.tab === 'home' && !state.artist && !h.page && h.finds.length) render();
}

/* ---------------- artist pages ---------------- */
async function openArtist(name) {
  name = String(name || '').trim();
  if (!name) return;
  closeSheet();
  state.artist = { name, popular: null, loading: true };
  render(true);
  window.scrollTo(0, 0);
  const key = artistKey(name);
  try {
    const res = await finder.itunesSearch(name, guessCountry()).then((r) => (r.length ? r : finder.itunesSearch(name)));
    const theirs = res.filter((r) => r.preview && artistsOf(r.artist).some((x) => artistKey(x) === key));
    if (state.artist?.name !== name) return;
    state.artist.popular = (theirs.length ? theirs : res.filter((r) => r.preview && norm(r.artist).includes(key))).slice(0, 10).map(foundTrack);
  } catch { if (state.artist?.name === name) state.artist.popular = []; }
  if (state.artist?.name !== name) return;
  state.artist.loading = false;
  render();
}

function viewArtist() {
  const a = state.artist;
  const g = graph();
  const key = artistKey(a.name);
  const mine = (g.byArtist.get(key)?.songs || []).map(libVersion).filter((t) => byId(t.id));
  const pop = a.popular || [];
  lists.artall = [...mine, ...pop];
  const rel = related(g, [key], 10).map((k) => g.byArtist.get(k));
  const cov = mine.map((t) => coverOf(t)).find(Boolean) || pop[0]?.cover || '';
  return `<button class="back" data-act="closeArtist">${I.back}<span>Back</span></button>
    <div class="artist-hero"><div class="a-art big" data-letter="${esc(a.name[0] || '?')}">${cov ? `<img src="${esc(cov)}" alt="">` : ''}</div>
      <h2>${esc(a.name)}</h2><p class="muted">${mine.length ? `${plural(mine.length, 'song')} in your library` : 'Not in your library yet'}</p></div>
    <div class="actions wrap center"><button class="btn round" data-act="playAll" data-list="artall">${I.play}<span>Play</span></button>
      <button class="btn ghost round" data-act="shuffleAll" data-list="artall">${I.shuffle}<span>Shuffle</span></button>
      <button class="btn ghost round" data-act="artistRadio">${I.radio}<span>Artist radio</span></button></div>
    ${hsec('Popular', a.loading ? skeleton(5) : pop.length ? trackList(pop, 'artpop') : '<p class="hint">No previews found for this artist.</p>')}
    ${mine.length ? hsec('In your library', trackList(mine, 'artlib')) : ''}
    ${rel.length ? hsec('Fans also like', hrow(rel.map(artistCircle).join(''))) : ''}`;
}

/* ---------------- song & artist radio ---------------- */
// A never-ending feel: the song, more by the same artists, artists you keep next to them, and a few new ones from online.
async function startRadio(seed, artistName) {
  const g = graph();
  const s = seed && libVersion(seed);
  const names = s ? artistsOf(s.artist) : [artistName];
  const keys = names.map(artistKey).filter(Boolean);
  const label = s ? s.title : artistName;
  toast(`Starting ${label} radio…`);
  const salt = String(Math.random());
  const from = (ks, n) => ks.flatMap((k) => seededShuffle((g.byArtist.get(k)?.songs || []).filter(isPlayable), salt + k).slice(0, n));
  const pool = [...from(keys, 10), ...from(related(g, keys, 6), 6), ...(s ? neighbours(g, state.playlists, s.id, 4).filter(isPlayable) : [])];
  try {
    const have = new Set(state.tracks.map((t) => matchKey(t.title, t.artist)));
    const res = await finder.itunesSearch(names[0] || label, guessCountry());
    pool.push(...res.filter((r) => r.preview && !have.has(matchKey(r.title, r.artist))).slice(0, 10).map(foundTrack));
  } catch { /* offline: library songs only */ }
  const first = s ? playableOf(s) : null;
  const seen = new Set(first ? [first.id] : []);
  const rest = seededShuffle(pool, salt).map(playableOf).filter((t) => t && !seen.has(t.id) && seen.add(t.id));
  const list = [first, ...rest].filter(Boolean).slice(0, 60);
  if (list.length < 2) return toast('Not enough songs for a radio yet — add more by this artist');
  if (player.shuffle) player.toggleShuffle();
  player.playList(list, 0);
  toast(`${label} radio · ${plural(list.length, 'song')}`);
}

/* ---------------- share a song ---------------- */
async function shareSong(t) {
  const url = `${location.origin}/?q=${encodeURIComponent(`${t.title} ${firstArtist(t.artist)}`.trim())}`;
  const text = `${t.title}${t.artist ? ' – ' + t.artist : ''} on Rock Scene`;
  if (navigator.share) { try { await navigator.share({ title: t.title, text, url }); } catch { /* cancelled */ } return; }
  try { await navigator.clipboard.writeText(`${text}: ${url}`); toast('Song link copied'); } catch { toast(url, 6000); }
}

/* ---------------- lyrics ---------------- */
const lyr = { open: false, for: '', data: null, loading: false, error: '', idx: -1, synced: false };
function toggleLyrics() {
  lyr.open = !lyr.open;
  $('#player').classList.toggle('show-lyrics', lyr.open);
  $('#pLyricsBtn').classList.toggle('on', lyr.open);
  if (lyr.open) loadLyrics();
}
async function loadLyrics() {
  const t = player.current;
  if (!t) return;
  if (lyr.for === t.id && (lyr.data || lyr.loading || lyr.error)) return drawLyrics();
  Object.assign(lyr, { for: t.id, data: null, loading: true, error: '', idx: -1 });
  drawLyrics();
  if (t.live) { Object.assign(lyr, { loading: false, error: 'Live radio has no lyrics.' }); return drawLyrics(); }
  const id = t.id;
  try {
    const full = t.preview ? 0 : (isFinite(player.audio.duration) ? player.audio.duration : t.duration || 0);
    const d = await fetchLyrics(t, full);
    if (lyr.for !== id) return;
    Object.assign(lyr, { data: d, loading: false, error: d ? '' : 'No lyrics found for this song.' });
  } catch {
    if (lyr.for !== id) return;
    Object.assign(lyr, { loading: false, error: navigator.onLine ? 'Lyrics are unavailable right now.' : 'Lyrics need an internet connection.' });
  }
  drawLyrics();
}
function drawLyrics() {
  const el = $('#pLyrics');
  const t = player.current;
  if (lyr.loading) { el.innerHTML = '<div class="lyr-msg"><span class="spin"></span></div>'; return; }
  if (lyr.error || !lyr.data) { el.innerHTML = `<div class="lyr-msg">${esc(lyr.error)}</div>`; return; }
  const d = lyr.data;
  if (d.instrumental) { el.innerHTML = '<div class="lyr-msg">♪ Instrumental</div>'; return; }
  lyr.synced = !!(d.synced && !t?.preview);
  const lines = lyr.synced ? d.synced : (d.plain || (d.synced || []).map((l) => l.text).join('\n')).split('\n').map((text) => ({ text }));
  el.innerHTML = `${t?.preview ? '<p class="lyr-note">30-second preview · full lyrics, not synced</p>' : ''}
    <div class="lyr-lines${lyr.synced ? ' synced' : ''}">${lines.map((l, k) => `<p data-k="${k}"${lyr.synced ? ` data-t="${l.t}"` : ''}>${esc(l.text) || '♪'}</p>`).join('')}</div>
    <p class="lyr-src">Lyrics: ${esc(d.source)} · LRCLIB</p>`;
  el.scrollTop = 0;
  lyr.idx = -1;
  syncLyrics();
}
function syncLyrics() {
  if (!lyr.open || !lyr.synced || !lyr.data?.synced) return;
  const L = lyr.data.synced, time = player.audio.currentTime + 0.3;
  let lo = 0, hi = L.length - 1, k = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (L[m].t <= time) { k = m; lo = m + 1; } else hi = m - 1; }
  if (k === lyr.idx) return;
  lyr.idx = k;
  const el = $('#pLyrics');
  el.querySelector('p.on')?.classList.remove('on');
  const p = k >= 0 ? el.querySelector(`.lyr-lines p[data-k="${k}"]`) : null;
  if (p) { p.classList.add('on'); el.scrollTo({ top: p.offsetTop - el.clientHeight * 0.38, behavior: 'smooth' }); }
}

/* ---------------- full player open/close + swipes ---------------- */
let miniSwiped = false;
function openPlayerNow() {
  $('#player').classList.remove('hidden');
  requestAnimationFrame(() => $('#player').classList.add('open'));
  if (lyr.open) loadLyrics();
}

/* ---------------- find a song (identify) ---------------- */
const ID_MODES = [['nearby', 'Song playing', I.wave], ['hum', 'Hum a tune', I.mic], ['words', 'Say words', I.type]];
const acrReady = () => !!(settings.acrHost && settings.acrKey && settings.acrSecret);
const buzz = (ms = 10) => { try { navigator.vibrate?.(ms); } catch { /* unsupported */ } };

function foundTrack(x) {
  return {
    id: 'pv:' + (x.itunesId || matchKey(x.title, x.artist)), title: x.title, artist: x.artist || '', album: x.album || '',
    cover: x.cover || '', url: x.preview || '', link: x.link || '', duration: x.preview ? 30 : 0, source: 'preview', preview: true,
  };
}

function viewIdentify() {
  const s = state.ident;
  const busy = s.status === 'listening' || s.status === 'thinking';
  const hint = {
    nearby: 'Hold your phone near the music. It listens for 10 seconds.',
    hum: 'Hum, whistle or sing the tune for about 12 seconds.',
    words: 'Say or sing a line you remember. Most songs are named after their chorus.',
  }[s.mode];
  const status = s.status === 'listening'
    ? (s.mode === 'words' ? 'Listening… speak now' : `Listening… ${Math.ceil(s.left)}s`)
    : s.status === 'thinking' ? 'Finding your song…' : s.mode === 'words' ? 'Tap and speak' : 'Tap to listen';
  const needKey = s.mode === 'hum' && !acrReady();
  const keyCard = needKey ? `<div class="card-box key-card"><h3>${I.sparkle} Humming needs a free key</h3>
      <p>Recognising a hummed tune needs ACRCloud, which has a free 14-day trial. Songs playing nearby and words work without any key.</p>
      <ol class="steps"><li>Sign up at <a href="https://console.acrcloud.com/signup" target="_blank" rel="noopener">console.acrcloud.com</a>.</li>
      <li>Create an <b>Audio &amp; Video Recognition</b> project with the <b>Humming</b> and <b>ACRCloud Music</b> buckets.</li>
      <li>Copy its <b>Host</b>, <b>Access Key</b> and <b>Access Secret</b> into Settings.</li></ol>
      <button class="btn primary" data-act="finderSettings">Open Settings</button></div>` : '';
  const words = s.mode === 'words' ? `<form id="wordsForm" class="toolbar words"><label class="search">${I.type}<input id="wordsInput" placeholder="…or type the words you remember" value="${esc(s.transcript)}" autocomplete="off" enterkeyhint="search"></label><button class="btn primary sm">Find</button></form>` : '';
  let results = '';
  if (s.status === 'error') results = `<div class="empty"><p>${esc(s.error)}</p></div>`;
  else if (s.status === 'done' && s.results) {
    results = s.results.length
      ? `<h3 class="section-h">${s.results.length === 1 ? 'We found it' : 'Best matches'}</h3>${s.results.length === 1 ? foundHero(s.results[0]) : ''}${trackList(s.results, 'found')}`
      : `<div class="empty"><p>${s.mode === 'words' ? 'No songs match those words. Try a different line.' : 'No match this time. Get closer to the music, or try again.'}</p></div>`;
  }
  const hist = s.history.length && !busy
    ? `<h3 class="section-h">Recently found <button class="link-btn" data-act="clearFound">Clear</button></h3>${trackList(s.history.map(foundTrack), 'hist')}` : '';
  return `<div class="seg">${ID_MODES.map(([k, l, ic]) => `<button class="${s.mode === k ? 'on' : ''}" data-act="idMode" data-v="${k}" ${busy ? 'disabled' : ''}>${ic}<span>${l}</span></button>`).join('')}</div>
    <div class="id-stage ${s.status}">
      <button id="micBtn" class="mic-btn ${s.status}" data-act="idToggle" ${needKey || s.status === 'thinking' ? 'disabled' : ''} aria-label="${s.status === 'listening' ? 'Stop' : 'Start listening'}">
        <span class="pulse r1"></span><span class="pulse r2"></span><span class="pulse r3"></span>
        <span class="mic-core">${s.status === 'listening' ? I.stop : s.status === 'thinking' ? '<span class="spin big"></span>' : I.mic}</span>
      </button>
      <div class="id-status" id="idStatus">${status}</div>
      <p class="hint center">${hint}</p>
    </div>
    ${keyCard}${words}${results}${hist}`;
}

function foundHero(t) {
  return `<div class="found-hero">${thumb(t, 'found-art')}<div><h2>${esc(t.title)}</h2><p>${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</p>
    <div class="row-btns">${t.url ? `<button class="btn primary sm" data-act="play" data-list="found" data-i="0">${I.play}<span>Preview</span></button>` : ''}
    <button class="btn ghost sm" data-act="findFree" data-list="found" data-i="0">${I.search}<span>Free version</span></button>
    <button class="btn ghost sm" data-act="menu" data-list="found" data-i="0">${I.more}<span>More</span></button></div></div></div>`;
}

function previewMenu(t) {
  menu(t.title, [
    t.url && { label: 'Play 30-second preview', icon: 'play', fn: () => player.playList([t], 0) },
    { label: 'Find a free version to download', icon: 'search', fn: () => findOnline(t) },
    { label: 'Search live radio for this artist', icon: 'radio', fn: () => { state.tab = 'discover'; state.mood.id = null; state.disc.source = 'radio'; runSearch(firstArtist(t.artist) || t.title); } },
    { label: 'Add to my library', icon: 'plus', fn: () => saveFound(t) },
    { label: 'Add to playlist', icon: 'list', fn: async () => pickPlaylist(await saveFound(t, true)) },
    t.url && { label: 'Start song radio', icon: 'radio', fn: () => startRadio(t) },
    t.artist && { label: 'Go to artist', icon: 'smile', fn: () => openArtist(artistsOf(t.artist)[0]) },
    { label: 'Share', icon: 'share', fn: () => shareSong(t) },
    { label: 'Play the full song on YouTube', icon: 'external', fn: () => window.open(`https://www.youtube.com/results?search_query=${encodeURIComponent(`${t.title} ${t.artist}`)}`, '_blank', 'noopener') },
    t.link && { label: 'Open song page', icon: 'external', fn: () => window.open(t.link, '_blank', 'noopener') },
  ], t.artist);
}

// Any song from the catalog can be added. It's kept as a "to find" song (plays its 30-second preview)
// until you add its file or download a free version, which then replaces it everywhere.
async function saveFound(t, quiet = false) {
  const id = 'fd:' + matchKey(t.title, t.artist);
  if (byId(id)) { if (!quiet) toast('Already in your library'); return byId(id); }
  const ref = { id, source: 'found', ref: true, title: t.title, artist: t.artist, album: t.album, cover: t.cover, previewUrl: t.url || '', duration: 0, addedAt: Date.now() };
  const saved = await saveTrack(ref);
  if (!quiet) toast(`Added “${t.title}” to your library`);
  render();
  return saved;
}

const previewOf = (ref) => ({ ...ref, id: 'pv:' + ref.id, ref: false, preview: true, source: 'preview', url: ref.previewUrl, duration: 30 });

async function addLink() {
  const url = await askText('Add a song from a link', '', 'https://…/song.mp3');
  if (!url) return;
  if (!/^https?:\/\//i.test(url)) return toast('That doesn’t look like a web link');
  if (/youtube\.com|youtu\.be|spotify\.com|music\.apple|jiosaavn|gaana/i.test(url)) {
    return toast('Links from YouTube, Spotify and other apps can’t be played here. Search the song name instead.', 4500);
  }
  const name = decodeURIComponent(url.split(/[?#]/)[0].split('/').pop() || 'Song');
  const { title, artist } = parseFilename(name);
  const t = { id: 'url:' + matchKey(url, ''), source: 'link', url, title: title || 'Song from link', artist: artist || new URL(url).hostname, album: '', duration: 0, offline: false, addedAt: Date.now() };
  await saveTrack(t);
  toast('Added. Checking it plays…');
  render();
  player.playList([t], 0);
}

function addMenu() {
  menu('Add songs', [
    { label: 'Songs from this phone', icon: 'folder', fn: () => $('#fileInput').click() },
    { label: 'Search any song on the internet', icon: 'search', fn: () => { state.tab = 'discover'; state.mood.id = null; state.disc.source = 'all'; render(true); setTimeout(() => $('#discSearch')?.focus(), 350); } },
    { label: 'Paste a link to a song file', icon: 'external', fn: () => addLink() },
  ]);
}

function pushHistory(x) {
  const h = state.ident.history.filter((y) => !(y.title === x.title && y.artist === x.artist));
  h.unshift({ title: x.title, artist: x.artist, album: x.album, cover: x.cover, preview: x.preview || x.url, link: x.link, at: Date.now() });
  state.ident.history = h.slice(0, 30);
  localStorage.setItem('rockscene:found', JSON.stringify(state.ident.history));
}

function showFound(list) {
  const s = state.ident;
  s.results = list.map(foundTrack);
  s.status = 'done';
  if (list.length) { pushHistory(list[0]); buzz([20, 40, 20]); }
  render(true);
}

function idFail(e) {
  const s = state.ident;
  s.ctrl = null;
  s.status = 'error';
  s.error = e.name === 'NotAllowedError' ? 'Microphone permission was blocked. Allow the mic for this site in your browser settings.'
    : e.message === 'Failed to fetch' ? 'No internet connection.' : e.message;
  render();
}

async function enrich(list) {
  // Fill in a missing cover / 30-second preview from iTunes.
  return Promise.all(list.map(async (x, k) => {
    if (k > 3 || (x.cover && x.preview)) return x;
    try {
      const [m] = await finder.itunesSearch(`${x.title} ${firstArtist(x.artist)}`, guessCountry());
      return m ? { ...x, cover: x.cover || m.cover, preview: x.preview || m.preview, link: x.link || m.link, itunesId: x.itunesId || m.itunesId } : x;
    } catch { return x; }
  }));
}

async function idToggle() {
  const s = state.ident;
  if (s.status === 'listening') { s.cancel = true; s.ctrl?.stop(); return; }
  if (s.status === 'thinking') return;
  buzz();
  if (s.mode === 'words') return wordsListen();
  if (!finder.micSupported()) return toast('This browser can’t record audio');
  if (s.mode === 'hum' && !acrReady()) return toast('Add your ACRCloud key in Settings first');
  if (player.playing) player.audio.pause(); // don't let the mic hear Rock Scene itself
  const secs = s.mode === 'hum' ? 12 : 10;
  Object.assign(s, { status: 'listening', results: null, error: null, left: secs, cancel: false });
  render();
  try {
    s.ctrl = finder.record(secs, (lvl, left) => {
      s.left = left;
      $('#micBtn')?.style.setProperty('--lvl', lvl.toFixed(2));
      const st = $('#idStatus');
      if (st) st.textContent = `Listening… ${Math.ceil(left)}s`;
    });
    const blob = await s.ctrl.done;
    s.ctrl = null;
    if (s.cancel) { s.status = 'idle'; render(); return; }
    s.status = 'thinking';
    render();
    const res = s.mode === 'hum'
      ? await enrich(await finder.acrRecognize(blob, { host: settings.acrHost, key: settings.acrKey, secret: settings.acrSecret }))
      : await enrich(await finder.auddRecognize(blob, settings.auddToken || ''));
    showFound(res);
  } catch (e) { idFail(e); }
}

async function wordsListen() {
  const s = state.ident;
  if (!finder.speechSupported()) { $('#wordsInput')?.focus(); return toast('Voice typing isn’t available in this browser — type the words instead', 3500); }
  Object.assign(s, { status: 'listening', transcript: '', results: null, error: null, cancel: false });
  render();
  try {
    s.ctrl = finder.listenWords(navigator.language || 'en-IN', (text) => {
      s.transcript = text;
      const el = $('#wordsInput');
      if (el) el.value = text;
    });
    const text = await s.ctrl.done;
    s.ctrl = null;
    if (s.cancel && !text) { s.status = 'idle'; render(); return; }
    if (!text) { s.status = 'idle'; render(); return toast('Didn’t catch that — try again'); }
    await wordsSearch(text);
  } catch (e) { idFail(e); }
}

async function wordsSearch(text) {
  const s = state.ident;
  s.transcript = text;
  s.status = 'thinking';
  render();
  try {
    let res = await finder.itunesSearch(text, guessCountry());
    if (!res.length) res = await finder.itunesSearch(text);
    if (!res.length) { // drop filler words and try the most distinctive part
      const short = norm(text).split(' ').filter((w) => w.length > 2).slice(0, 5).join(' ');
      if (short && short !== norm(text)) res = await finder.itunesSearch(short);
    }
    showFound(res.slice(0, 15));
  } catch (e) { idFail(e); }
}

function viewPlaylists() {
  if (state.openPlaylist) {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    if (!p) { state.openPlaylist = null; return viewPlaylists(); }
    const ts = p.trackIds.map(byId).filter(Boolean);
    const full = ts.filter((t) => !t.ref).length;
    const pvs = ts.filter((t) => t.ref && t.previewUrl).length;
    const playable = full + pvs;
    const missing = ts.length - full;
    const spInfo = missing
      ? `<div class="banner sp"><span>${I.folder}</span><div><b>${full} full songs · ${pvs} play as 30-second previews${ts.length - playable ? ` · ${ts.length - playable} not found yet` : ''}</b>
          <small>Spotify only lets other apps play 30-second previews. For full songs, add the files from your phone (they're matched automatically), or tap a song’s ⋮ → “Find a free full version”.</small></div></div>
         <div class="actions"><button class="btn primary round-sm" data-act="addFiles">${I.plus}<span>Add my song files</span></button></div>` : '';
    return `<button class="back" data-act="closePlaylist">${I.back}<span>All playlists</span></button>
      <div class="album-head"><div class="album-art pl-art">${I.list}</div>
        <div><h2>${esc(p.name)}</h2><p class="muted">${plural(ts.length, 'song')}${ts.length ? ' · ' + fmt(ts.reduce((a, t) => a + (t.duration || 0), 0)) : ''}${p.spotify ? ' · from Spotify' : ''}</p></div></div>
      ${spInfo}
      <div class="actions wrap">
        ${playable ? `<button class="btn round" data-act="playAll" data-list="pl">${I.play}<span>Play</span></button><button class="btn ghost round" data-act="shuffleAll" data-list="pl">${I.shuffle}<span>Shuffle</span></button><button class="btn ghost round" data-act="downloadList" data-list="pl">${I.download}<span>Download</span></button>` : ''}
        <button class="btn ghost round" data-act="renamePlaylist">${I.edit}<span>Rename</span></button>
        <button class="btn ghost round danger-text" data-act="deletePlaylist">${I.trash}<span>Delete</span></button>
      </div>
      ${trackList(ts, 'pl', `<div class="empty"><p>Empty playlist. Use the ⋮ menu on any song to add it here.</p></div>`)}`;
  }
  const smart = [
    { id: 'fav', name: 'Favorites', icon: I.heartFill, n: state.tracks.filter((t) => t.fav && (!t.ref || t.previewUrl)).length },
    { id: 'offline', name: 'Downloaded', icon: I.download, n: state.tracks.filter((t) => t.offline).length },
  ];
  const plSub = (p) => {
    const ts = p.trackIds.map(byId).filter(Boolean);
    const full = ts.filter((t) => !t.ref).length, pv = ts.filter((t) => t.ref && t.previewUrl).length;
    return p.spotify ? `Spotify · ${plural(ts.length, 'song')} · ${full ? `${full} full · ` : ''}${pv} previews` : plural(p.trackIds.length, 'song');
  };
  return `<div class="toolbar"><button class="btn primary" data-act="newPlaylist">${I.plus}<span>New playlist</span></button>
      <button class="btn ghost" data-act="spotifyHelp">${I.upload}<span>Import from Spotify</span></button></div>
    ${state.playlists.length && !sync.code ? `<div class="banner sp sync-promo"><span>${I.refresh}</span><div><b>Want these on your phone too?</b>
      <small>Turn on sync once, then open your link on any device. No uploading again.</small></div>
      <button class="btn primary sm" data-act="syncHelp">Set up</button></div>` : ''}
    <div class="list">
      ${smart.map((s) => `<div class="row" data-act="smartList" data-v="${s.id}"><div class="thumb smart">${s.icon}</div><div class="meta"><div class="t">${s.name}</div><div class="s">${plural(s.n, 'song')}</div></div></div>`).join('')}
      ${state.playlists.map((p) => `<div class="row" data-act="openPlaylist" data-id="${esc(p.id)}"><div class="thumb smart${p.spotify ? ' sp' : ''}">${I.list}</div><div class="meta"><div class="t">${esc(p.name)}</div><div class="s">${plSub(p)}</div></div></div>`).join('')}
    </div>
    ${state.playlists.length ? '' : '<p class="hint center">Create playlists, or bring your Spotify liked songs and playlists over.</p>'}`;
}

function viewSettings() {
  const used = state.storage ? `${mb(state.storage.usage || 0)} used of ~${mb(state.storage.quota || 0)} available` : 'Checking…';
  const nOffline = state.tracks.filter((t) => t.offline).length;
  const installBlock = isStandalone
    ? '<p class="ok">✓ Installed as an app.</p>'
    : deferredInstall
      ? `<button class="btn primary" data-act="install">${I.download}<span>Install app</span></button>`
      : isIOS
        ? '<p>On iPhone: open this page in <b>Safari</b> → tap <b>Share</b> → <b>Add to Home Screen</b>.</p>'
        : '<p>Open your browser menu (⋮) → <b>Install app</b> or <b>Add to Home screen</b>.</p>';
  return `
  <section class="card-box"><h3>Install & share</h3>${installBlock}
    <button class="btn ghost" data-act="shareApp">${I.share}<span>Share Rock Scene with friends</span></button></section>

  <section class="card-box"><h3>Background & lock screen</h3>
    <p>Music keeps playing when you lock the phone or switch apps. Controls show on the lock screen and in notifications.</p>
    ${isIOS ? `<p class="warn"><b>iPhone tip:</b> iOS sometimes pauses home-screen web apps in the background. If music stops when you lock the phone, open Rock Scene in a normal <b>Safari tab</b> instead — background play works there.</p>` : ''}
    <p class="muted">Android tip: if playback stops after a long time, set battery usage for your browser to “Unrestricted”.</p></section>

  <section class="card-box"><h3>Storage</h3>
    <p>${used}<br>${plural(nOffline, 'song')} saved on this device.</p>
    <p class="muted">To download: open a song list in Discover (free music, a mood mix or Jamendo) and tap ${I.download.replace('width="24" height="24"', 'style="width:15px;height:15px;vertical-align:-2px"')} next to a song, or “Download all”. Downloaded songs play with no internet.</p>
    <p class="muted">${state.persisted ? '✓ Protected: your phone won’t auto-delete these songs.' : 'Not yet protected from automatic cleanup.'}</p>
    ${state.persisted ? '' : `<button class="btn ghost" data-act="persist">Protect my downloads</button>`}</section>

  <section class="card-box"><h3>Jamendo (optional)</h3>
    <p>For 600,000+ free Creative Commons songs: create a free account at <a href="https://devportal.jamendo.com/" target="_blank" rel="noopener">devportal.jamendo.com</a>, make an app, and paste its <b>Client ID</b> here.</p>
    <form id="jamendoForm" class="toolbar"><label class="search"><input id="jamendoId" placeholder="Client ID" value="${esc(settings.jamendoId || '')}" autocomplete="off"></label><button class="btn primary sm">Save</button></form></section>

  ${syncSection()}

  ${spotifySection()}

  <section class="card-box" id="finderBox"><h3>Song finder (optional keys)</h3>
    <p><b>Song playing nearby</b> works without a key for a few tries a day. For more, get a free token (300 tries) at <a href="https://dashboard.audd.io/" target="_blank" rel="noopener">dashboard.audd.io</a>.</p>
    <form id="auddForm" class="toolbar"><label class="search"><input id="auddToken" placeholder="AudD API token" value="${esc(settings.auddToken || '')}" autocomplete="off"></label><button class="btn primary sm">Save</button></form>
    <p style="margin-top:12px"><b>Humming</b> needs an ACRCloud project (free 14-day trial at <a href="https://console.acrcloud.com/signup" target="_blank" rel="noopener">console.acrcloud.com</a>) with the Humming bucket.</p>
    <form id="acrForm" class="stack">
      <label class="search"><input id="acrHost" placeholder="Host, e.g. identify-ap-southeast-1.acrcloud.com" value="${esc(settings.acrHost || '')}" autocomplete="off"></label>
      <label class="search"><input id="acrKey" placeholder="Access Key" value="${esc(settings.acrKey || '')}" autocomplete="off"></label>
      <label class="search"><input id="acrSecret" type="password" placeholder="Access Secret" value="${esc(settings.acrSecret || '')}" autocomplete="off"></label>
      <button class="btn primary sm">Save</button></form>
    <p class="muted">Keys are saved only on this device.</p></section>

  <section class="card-box"><h3>Backup & send to a friend</h3>
    <p>Export your online songs, radio stations and playlists to a file. Your friend imports it in their Rock Scene. (Songs added from your phone stay on your phone.)</p>
    <div class="row-btns"><button class="btn ghost" data-act="exportLib">${I.download}<span>Export</span></button>
    <label class="btn ghost">${I.upload}<span>Import</span><input type="file" id="importInput" accept=".json,application/json" hidden></label></div></section>

  <section class="card-box"><h3>About</h3>
    <p class="muted">Rock Scene is free, has no ads, no account and no limits. Your songs are stored on your device (and online in your private sync space, if you turn sync on). Online music comes from free, legal sources: Internet Archive, Radio Browser and Jamendo.</p></section>`;
}

function spotifySection() {
  const refs = state.tracks.filter((t) => t.ref).length;
  const linked = state.tracks.filter((t) => t.spotifyId && !t.ref).length;
  return `<section class="card-box" id="spotifyBox"><h3>Import from Spotify</h3>
    <p>Bring over your <b>liked songs</b> and <b>playlists</b>. Spotify never lets other apps play its audio, so this brings the song list. Each song then plays once you add its file or a free version.</p>
    <ol class="steps">
      <li>Open <a href="https://exportify.app" target="_blank" rel="noopener">exportify.app</a> and log in with Spotify (free, read-only).</li>
      <li>Tap <b>Export All</b> to get a .zip, or <b>Export</b> next to single playlists (CSV files). “Liked Songs” is included.</li>
      <li>Come back here and tap <b>Choose export files</b>.</li>
    </ol>
    <p class="muted">Also works with Spotify's own data download (Spotify → Account → Privacy → <i>Download your data</i>): choose <b>YourLibrary.json</b> and <b>Playlist1.json</b>.</p>
    <button class="btn primary" data-act="importSpotify">${I.upload}<span>Choose export files</span></button>
    ${refs || linked ? `<p class="muted" style="margin-top:10px">${linked} Spotify songs playable · ${refs} still to find.</p>` : ''}
  </section>`;
}

/* ---------------- player UI ---------------- */
function renderPlayerUI() {
  const t = player.current;
  const mini = $('#mini');
  document.body.classList.toggle('has-mini', !!t);
  if (!t) { mini.classList.add('hidden'); return; }
  mini.classList.remove('hidden');
  const lt = libVersion(t);
  const playIcon = player.playing ? I.pause : I.play;
  const cov = coverOf(lt);
  $('#miniArt').outerHTML = thumb(t, 'thumb').replace('class="thumb"', 'class="thumb" id="miniArt"');
  $('#miniTitle').textContent = t.title;
  $('#miniArtist').textContent = t.artist || '';
  $('#miniPlay').innerHTML = playIcon;
  // full player
  $('#pTitle').textContent = t.title;
  $('#pArtist').textContent = [t.artist, t.album].filter(Boolean).join(' — ');
  $('#pArt').innerHTML = cov ? `<img src="${esc(cov)}" alt="">` : `<span>${esc((t.title || '?')[0])}</span>`;
  $('#player').style.setProperty('--art', cov ? `url("${cov.replace(/"/g, '%22')}")` : 'none');
  $('#pPlay').innerHTML = playIcon;
  $('#pFav').innerHTML = lt.fav ? I.heartFill : I.heart;
  $('#pFav').classList.toggle('on', !!lt.fav);
  $('#pShuffle').classList.toggle('on', player.shuffle);
  $('#pRepeat').classList.toggle('on', player.repeat !== 'off');
  $('#pRepeat').dataset.one = player.repeat === 'one' ? '1' : '';
  const canDl = canDownload(lt);
  $('#player').classList.toggle('paused', !player.playing);
  mini.classList.toggle('on', player.playing);
  applyTint(cov);
  $('#pDownload').style.visibility = canDl ? 'visible' : 'hidden';
  $('#pDownload').classList.toggle('on', !!lt.offline);
  $('#pDownload').innerHTML = lt.offline ? I.check : I.download;
  $('#pSleep').classList.toggle('on', !!sleepTimer || player.stopAfterCurrent);
  $('#player').classList.toggle('live', !!t.live);
  const nx = !t.live && (player.queue[player.index + 1] || (player.repeat === 'all' && player.queue.length > 1 ? player.queue[0] : null));
  $('#pNext').hidden = !nx;
  if (nx) $('#pNext').innerHTML = `<small>Up next</small><span>${esc(nx.title)}${nx.artist ? ' · ' + esc(nx.artist) : ''}</span>`;
  $('#pLyricsBtn').classList.toggle('on', lyr.open);
  renderTime();
  // eq animation in rows
  document.querySelectorAll('.eq').forEach((e) => e.classList.toggle('on', player.playing));
}

// Colour the player and mini player from the cover art (only possible when the image allows it).
let tintFor = null;
function applyTint(url) {
  if (url === tintFor) return;
  tintFor = url;
  const set = (rgb) => ['#player', '#mini'].forEach((s) => (rgb ? $(s).style.setProperty('--tint', rgb) : $(s).style.removeProperty('--tint')));
  if (!url || /archive\.org/.test(url)) return set(null); // archive.org images block colour reading
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    if (tintFor !== url) return;
    try {
      const c = document.createElement('canvas');
      c.width = c.height = 12;
      const g = c.getContext('2d');
      g.drawImage(img, 0, 0, 12, 12);
      const px = g.getImageData(0, 0, 12, 12).data;
      let r = 0, gr = 0, b = 0, n = 0;
      for (let k = 0; k < px.length; k += 4) {
        const mx = Math.max(px[k], px[k + 1], px[k + 2]), mn = Math.min(px[k], px[k + 1], px[k + 2]);
        const w = 1 + (mx - mn) / 32; // favour colourful pixels over grey ones
        r += px[k] * w; gr += px[k + 1] * w; b += px[k + 2] * w; n += w;
      }
      set(`${Math.round(r / n)} ${Math.round(gr / n)} ${Math.round(b / n)}`);
    } catch { set(null); }
  };
  img.onerror = () => tintFor === url && set(null);
  img.src = url;
}

let seeking = false;
function renderTime() {
  const a = player.audio;
  const t = player.current;
  if (!t) return;
  const dur = isFinite(a.duration) ? a.duration : t.duration || 0;
  const pct = dur ? (a.currentTime / dur) * 100 : 0;
  $('#miniProg').style.width = (t.live ? 100 : pct) + '%';
  if (!seeking) {
    $('#seek').value = dur ? Math.round((a.currentTime / dur) * 1000) : 0;
    $('#seek').style.setProperty('--p', pct + '%');
  }
  $('#tCur').textContent = t.live ? 'LIVE' : fmt(a.currentTime) || '0:00';
  $('#tDur').textContent = t.live ? '' : fmt(dur);
}

let sleepTimer = null;
function sleepMenu() {
  const set = (min) => {
    clearTimeout(sleepTimer); sleepTimer = null; player.stopAfterCurrent = false;
    if (min === 'end') { player.stopAfterCurrent = true; toast('Will stop after this song'); }
    else if (min) {
      sleepTimer = setTimeout(() => { player.audio.pause(); sleepTimer = null; toast('Sleep timer: paused'); renderPlayerUI(); }, min * 60000);
      toast(`Sleep timer: ${min} min`);
    } else toast('Sleep timer off');
    renderPlayerUI();
  };
  menu('Sleep timer', [
    { label: '15 minutes', icon: 'moon', fn: () => set(15) },
    { label: '30 minutes', icon: 'moon', fn: () => set(30) },
    { label: '1 hour', icon: 'moon', fn: () => set(60) },
    { label: 'End of this song', icon: 'moon', fn: () => set('end') },
    (sleepTimer || player.stopAfterCurrent) && { label: 'Turn off', icon: 'x', fn: () => set(0) },
  ]);
}

function queueSheet() {
  const q = player.queue;
  const html = `<div class="sheet-title">Queue<small>${plural(q.length, 'song')}</small></div><div class="list queue">${q.map((t, k) =>
    `<div class="row${k === player.index ? ' playing' : ''}" data-q="${k}">${thumb(t)}<div class="meta"><div class="t">${esc(t.title)}</div><div class="s">${esc(t.artist || '')}</div></div>
     ${k === player.index ? '' : `<button class="icon-btn" data-qdel="${k}" aria-label="Remove">${I.x}</button>`}</div>`).join('')}</div>`;
  openSheet(html, (e) => {
    const del = e.target.closest('[data-qdel]');
    if (del) { player.removeAt(+del.dataset.qdel); queueSheet(); return; }
    const row = e.target.closest('[data-q]');
    if (row) { player.jump(+row.dataset.q); closeSheet(); }
  });
  setTimeout(() => $('#sheet .row.playing')?.scrollIntoView({ block: 'center' }), 50);
}

/* ---------------- discover actions ---------------- */
async function runSearch(q) {
  const d = state.disc;
  d.query = q ?? d.query;
  if (q) addSearch(q);
  d.item = null;
  d.loading = true;
  d.error = null;
  d.results = null;
  const tok = ++d.token;
  if (d.source === 'all') {
    if (!d.query) { d.loading = false; render(); return; }
    return searchAll(d.query, tok);
  }
  render();
  try {
    let res;
    if (d.source === 'archive') res = await sources.archiveSearch(d.query || 'music');
    else if (d.source === 'radio') res = await sources.radioSearch(d.query, d.query ? '' : guessCountry());
    else res = await sources.jamendoSearch(d.query, settings.jamendoId);
    if (tok !== d.token) return;
    d.results = res;
  } catch (e) {
    if (tok !== d.token) return;
    d.error = e.message === 'Failed to fetch' ? 'No internet connection, or the source is down.' : e.message;
  }
  d.loading = false;
  if (state.tab === 'discover' && !state.mood.id) render(true);
}

// "All": ask every source at once and fill in each section as soon as it answers.
function searchAll(q, tok) {
  const d = state.disc;
  const ql = q.toLowerCase();
  const all = { q, songs: null, free: null, radio: null, lib: state.tracks.filter((t) => !t.ref && `${t.title} ${t.artist} ${t.album}`.toLowerCase().includes(ql)).slice(0, 5) };
  d.results = all;
  d.loading = false;
  render(true);
  const update = () => {
    if (tok !== d.token || state.tab !== 'discover' || state.mood.id || d.item) return;
    const el = $('#discResults');
    if (el) { el.innerHTML = discResults(); watchMore(el); }
  };
  const settle = (p, key, n) => p.then((r) => (all[key] = r.slice(0, n))).catch(() => (all[key] = [])).finally(update);
  settle(finder.itunesSearch(q, guessCountry()).then((r) => (r.length ? r : finder.itunesSearch(q))).then((r) => r.map(foundTrack)), 'songs', 10);
  settle(freeSongs(q), 'free', 15);
  settle(sources.radioSearch(q), 'radio', 6);
}

// Full songs that are free to stream and download: matching tracks inside the best Internet Archive results (+ Jamendo).
async function freeSongs(q) {
  const words = norm(q).split(' ').filter((w) => w.length > 1);
  const hit = (s) => words.some((w) => norm(s).includes(w));
  const [items, jm] = await Promise.all([
    sources.archiveSearch(q, 1, { rows: 6 }).catch(() => []),
    settings.jamendoId ? sources.jamendoSearch(q, settings.jamendoId, { limit: '6' }).catch(() => []) : [],
  ]);
  const full = await Promise.allSettled(items.slice(0, 4).map((i) => sources.archiveItem(i.id)));
  const out = [];
  for (const r of full) {
    if (r.status !== 'fulfilled') continue;
    const it = r.value;
    const ts = it.tracks.filter((t) => hit(t.title) || hit(t.artist));
    out.push(...(ts.length ? ts : hit(`${it.title} ${it.creator}`) ? it.tracks : []).slice(0, 5));
  }
  return [...out, ...jm];
}

function allResults(all) {
  const sec = (title, sub, body) => `<h3 class="section-h"><span>${title}${sub ? `<small>${sub}</small>` : ''}</span></h3>${body}`;
  const wait = skeleton(3);
  let html = '';
  if (all.lib.length) html += sec('In your library', '', trackList(all.lib, 'alllib'));
  html += sec('Songs', 'Every song · 30-second previews · tap ⋮ for the full song',
    all.songs === null ? wait : all.songs.length ? trackList(all.songs, 'allsongs') : '<p class="hint">No songs match.</p>');
  html += sec('Free full songs', 'Play the whole song or download it',
    all.free === null ? wait : all.free.length ? trackList(all.free, 'allfree') : '<p class="hint">No free full version found. Try the artist name, or the Moods.</p>');
  html += sec('Live radio', 'Stations matching your search',
    all.radio === null ? wait : all.radio.length ? trackList(all.radio, 'allradio') : '<p class="hint">No stations match.</p>');
  return html;
}

// The phone's time zone says where you are better than its language (many phones in India are set to US English).
const TZ_COUNTRY = { 'Asia/Kolkata': 'IN', 'Asia/Calcutta': 'IN', 'Asia/Karachi': 'PK', 'Asia/Dhaka': 'BD', 'Asia/Dubai': 'AE', 'Asia/Riyadh': 'SA', 'Asia/Kathmandu': 'NP', 'Asia/Katmandu': 'NP', 'Asia/Colombo': 'LK', 'Europe/London': 'GB' };
function guessCountry() {
  try { const tz = TZ_COUNTRY[Intl.DateTimeFormat().resolvedOptions().timeZone]; if (tz) return tz; } catch { /* unsupported */ }
  const m = (navigator.language || '').match(/-([A-Z]{2})$/i);
  return m ? m[1].toUpperCase() : '';
}

async function openItem(id) {
  const d = state.disc;
  const base = d.results?.find((r) => r.id === id) || { id };
  d.item = { ...base, loading: true };
  render();
  window.scrollTo(0, 0);
  try {
    const full = await sources.archiveItem(id);
    if (d.item?.id === id) d.item = { ...base, ...full, loading: false };
  } catch (e) {
    if (d.item?.id === id) d.item = { ...base, loading: false, error: e.message };
  }
  render(true);
}

/* ---------------- sync across devices ---------------- */
// Your library (online songs, Spotify songs, playlists, favourites) is saved online under a secret sync code.
// Open the sync link once on another phone/laptop and the same library shows up there, and stays in step.
// Song files you added from a device and downloads stay on that device (they're too big to sync).
const SYNC_KEY = 'rockscene:sync', TOMB_KEY = 'rockscene:deleted', DIRTY_KEY = 'rockscene:dirty';
const sync = Object.assign({ code: '', last: 0, busy: false, error: '' }, JSON.parse(localStorage.getItem(SYNC_KEY) || '{}'));
const saveSync = () => localStorage.setItem(SYNC_KEY, JSON.stringify({ code: sync.code, last: sync.last }));
const syncLink = () => `${location.origin}/?sync=${sync.code}`;
let syncTimer = 0, lastPull = 0;

function markDirty() {
  if (!sync.code) return;
  localStorage.setItem(DIRTY_KEY, '1');
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => syncNow(), 6000);
}
function tombstone(id) {
  const t = JSON.parse(localStorage.getItem(TOMB_KEY) || '{}');
  t[id] = Date.now();
  localStorage.setItem(TOMB_KEY, JSON.stringify(t));
  markDirty();
}

// What gets uploaded. Songs added from this device's files are sent as their Spotify song (if matched), not the file.
function snapshot() {
  const tracks = [], idMap = new Map();
  for (const t of state.tracks) {
    if (t.source === 'local') {
      if (!t.spotifyId) continue;
      idMap.set(t.id, t.spotifyId);
      tracks.push({ id: t.spotifyId, source: 'spotify', ref: true, title: t.title, artist: t.artist || '', album: t.album || '',
        duration: t.duration || 0, cover: t.cover || '', previewUrl: t.previewUrl || '', fav: !!t.fav, addedAt: t.addedAt, mod: t.mod || 0 });
      continue;
    }
    const { offline, size, hasCover, blob, ...r } = t;
    tracks.push(r);
  }
  const ids = new Set(tracks.map((t) => t.id));
  const playlists = state.playlists.map((p) => ({ ...p, trackIds: [...new Set(p.trackIds.map((id) => idMap.get(id) || id))].filter((id) => ids.has(id)) }));
  const tomb = JSON.parse(localStorage.getItem(TOMB_KEY) || '{}');
  const cutoff = Date.now() - 120 * 864e5;
  for (const k in tomb) if (tomb[k] < cutoff) delete tomb[k];
  return { app: 'rockscene', version: 2, updated: Date.now(), tracks, playlists, deleted: tomb };
}

// Bring another device's changes in. Newest change wins; nothing this device has is lost unless it was deleted elsewhere.
async function mergeRemote(remote) {
  const tomb = JSON.parse(localStorage.getItem(TOMB_KEY) || '{}');
  for (const [id, ts] of Object.entries(remote.deleted || {})) tomb[id] = Math.max(tomb[id] || 0, ts);
  localStorage.setItem(TOMB_KEY, JSON.stringify(tomb));
  const local = new Map(state.tracks.map((t) => [t.id, t]));
  const mine = new Set(state.tracks.filter((t) => !t.ref && t.spotifyId).map((t) => t.spotifyId));
  const put = [], drop = [], swap = new Map();
  let added = 0;
  for (const rt of remote.tracks || []) {
    if (!rt?.id || rt.id.startsWith('local:')) continue;
    if ((tomb[rt.id] || 0) > (rt.mod || 0)) continue;
    if (rt.ref && mine.has(rt.id)) continue; // this device already has the real song for it
    const lt = local.get(rt.id);
    if (!lt) { put.push({ ...rt, offline: false, hasCover: false }); added++; }
    else if ((rt.mod || 0) > (lt.mod || 0) && !(rt.ref && !lt.ref)) put.push({ ...lt, ...rt, offline: lt.offline, size: lt.size, hasCover: lt.hasCover });
    else if (lt.ref && !lt.previewUrl && rt.previewUrl) put.push({ ...lt, previewUrl: rt.previewUrl, cover: lt.cover || rt.cover || '' });
    // A song found on the other device replaces this device's Spotify placeholder.
    if (!rt.ref && rt.spotifyId && local.get(rt.spotifyId)?.ref) { drop.push(rt.spotifyId); swap.set(rt.spotifyId, rt.id); }
  }
  for (const t of state.tracks) if ((tomb[t.id] || 0) > (t.mod || t.addedAt || 0) && !drop.includes(t.id)) drop.push(t.id);
  if (put.length) {
    await db.putMany('tracks', put);
    const byPut = new Map(put.map((t) => [t.id, t]));
    state.tracks = state.tracks.map((t) => byPut.get(t.id) || t);
    for (const t of put) if (!local.has(t.id)) state.tracks.push(t);
  }
  for (const id of drop) { await db.del('tracks', id); await db.del('blobs', id); }
  if (drop.length) state.tracks = state.tracks.filter((t) => !drop.includes(t.id));

  const lp = new Map(state.playlists.map((p) => [p.id, p]));
  for (const rp of remote.playlists || []) {
    if ((tomb[rp.id] || 0) > (rp.mod || 0)) continue;
    const cur = lp.get(rp.id);
    if (!cur || (rp.mod || 0) > (cur.mod || 0)) {
      const keepLocal = (cur?.trackIds || []).filter((id) => id.startsWith('local:') && byId(id));
      const trackIds = [...new Set([...rp.trackIds, ...keepLocal])].filter(byId);
      await savePlaylist({ ...rp, trackIds }, true);
    }
  }
  for (const p of [...state.playlists]) {
    if ((tomb[p.id] || 0) > (p.mod || p.createdAt || 0)) {
      await db.del('playlists', p.id);
      state.playlists = state.playlists.filter((x) => x.id !== p.id);
    } else if (p.trackIds.some((id) => swap.has(id) || drop.includes(id))) {
      await savePlaylist({ ...p, trackIds: [...new Set(p.trackIds.map((id) => swap.get(id) || id))].filter(byId) }, true);
    }
  }
  return added;
}

async function syncNow({ quiet = true } = {}) {
  if (!sync.code || sync.busy || !navigator.onLine) return;
  sync.busy = true;
  clearTimeout(syncTimer);
  try {
    const url = `/api/sync?code=${encodeURIComponent(sync.code)}`;
    const r = await fetch(url, { cache: 'no-store' });
    let added = 0;
    if (r.ok) added = await mergeRemote(await r.json());
    else if (r.status !== 404) throw new Error((await r.json().catch(() => ({}))).error || 'Sync server error');
    if (r.status === 404 || localStorage.getItem(DIRTY_KEY)) {
      localStorage.removeItem(DIRTY_KEY);
      const w = await fetch(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(snapshot()) });
      if (!w.ok) { localStorage.setItem(DIRTY_KEY, '1'); throw new Error((await w.json().catch(() => ({}))).error || 'Could not save online'); }
    }
    sync.last = Date.now();
    sync.error = '';
    lastPull = Date.now();
    saveSync();
    if (added && !quiet) toast(`Synced · ${plural(added, 'song')} came from your other devices`);
    if (added || !quiet) render();
    return added;
  } catch (e) {
    sync.error = e.message === 'Failed to fetch' ? 'Offline — will sync when you’re back online' : e.message;
    if (!quiet) toast('Sync failed: ' + sync.error, 5000);
  } finally { sync.busy = false; }
}

async function startSync() {
  const a = new Uint8Array(16);
  crypto.getRandomValues(a);
  sync.code = [...a].map((b) => 'abcdefghijkmnpqrstuvwxyz23456789'[b % 32]).join('');
  saveSync();
  localStorage.setItem(DIRTY_KEY, '1');
  toast('Saving your library online…', 30000);
  await syncNow({ quiet: true });
  if (sync.error) { toast('Couldn’t turn on sync: ' + sync.error, 6000); sync.code = ''; saveSync(); }
  else toast('Sync is on. Open your sync link on your phone.', 5000);
  render();
}

async function joinSync(code) {
  code = String(code || '').trim().toLowerCase().replace(/^.*[#?&]sync=/, '').replace(/[^a-z0-9].*$/, '');
  if (!/^[a-z0-9]{16,64}$/.test(code)) return toast('That sync code doesn’t look right');
  const before = sync.code;
  sync.code = code;
  sync.error = '';
  saveSync();
  toast('Getting your library…', 30000);
  // Anything already on this device is added to the shared library too.
  if (state.tracks.length || state.playlists.length) localStorage.setItem(DIRTY_KEY, '1');
  const r = await fetch(`/api/sync?code=${code}`, { cache: 'no-store' }).catch(() => null);
  if (!r || r.status === 404) {
    sync.code = before; saveSync();
    return toast(r ? 'No library found for that link. Check it and try again.' : 'You’re offline. Connect and open the link again.', 6000);
  }
  await syncNow({ quiet: true });
  if (sync.error) return toast('Sync failed: ' + sync.error, 6000);
  toast(`Your library is here: ${plural(state.tracks.length, 'song')}, ${plural(state.playlists.length, 'playlist')}`, 5000);
  state.tab = 'playlists';
  state.openPlaylist = null;
  render(true);
}

function stopSync() {
  sync.code = '';
  sync.last = 0;
  saveSync();
  localStorage.removeItem(DIRTY_KEY);
  toast('Sync is off on this device. Your songs stay here.');
  render();
}

function syncSection() {
  if (!sync.code) {
    return `<section class="card-box" id="syncBox"><h3>Your songs on every device</h3>
      <p>Save your library online, then open your private link on your phone, laptop or tablet: the same songs and playlists show up there, no uploading again. Changes on one device appear on the others.</p>
      <div class="row-btns"><button class="btn primary" data-act="startSync">${I.refresh}<span>Turn on sync</span></button>
      <button class="btn ghost" data-act="joinSync">${I.download}<span>I have a sync link</span></button></div>
      <p class="muted">Songs added from a device's files and downloads stay on that device.</p></section>`;
  }
  const when = sync.last ? new Date(sync.last).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'not yet';
  return `<section class="card-box" id="syncBox"><h3>Your songs on every device</h3>
    <p class="${sync.error ? '' : 'ok'}">${sync.error ? esc(sync.error) : `✓ Sync is on · last synced ${esc(when)}`}</p>
    <p>Open this link on your other phones and laptops <b>once</b>. After that they stay in step on their own.</p>
    <div class="sync-link"><code>${esc(syncLink())}</code></div>
    <div class="row-btns"><button class="btn primary" data-act="shareSync">${I.external}<span>Send link to my phone</span></button>
      <button class="btn ghost" data-act="copySync">${I.check}<span>Copy</span></button>
      <button class="btn ghost" data-act="syncNow">${I.refresh}<span>Sync now</span></button></div>
    <p class="muted">Keep this link private: anyone with it can see and change your library. To share songs with a friend, use Backup below.
      <button class="link-btn" data-act="stopSync">Turn off sync on this device</button></p></section>`;
}

/* ---------------- export / import ---------------- */
function exportLib() {
  const tracks = state.tracks.filter((t) => t.source !== 'local' && !t.ref).map(({ offline, size, hasCover, ...r }) => r);
  const ids = new Set(tracks.map((t) => t.id));
  const data = {
    app: 'rockscene', version: 1, exported: new Date().toISOString(), tracks,
    playlists: state.playlists.map((p) => ({ ...p, trackIds: p.trackIds.filter((id) => ids.has(id)) })),
  };
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 1)], { type: 'application/json' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: 'rock-scene-library.json' });
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  toast(`Exported ${plural(tracks.length, 'song')} and ${plural(data.playlists.length, 'playlist')}`);
}

async function importLib(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'rockscene' || !Array.isArray(data.tracks)) throw new Error('Not a Rock Scene backup file');
    let nt = 0, np = 0;
    for (const t of data.tracks) {
      if (!t.id || !t.url || t.id.startsWith('local:') || byId(t.id)) continue;
      await saveTrack({ ...t, offline: false, hasCover: false, addedAt: t.addedAt || Date.now() });
      nt++;
    }
    for (const p of data.playlists || []) {
      const ex = state.playlists.find((x) => x.id === p.id);
      const trackIds = [...new Set([...(ex?.trackIds || []), ...p.trackIds.filter(byId)])];
      await savePlaylist({ id: p.id, name: p.name, createdAt: p.createdAt || Date.now(), trackIds });
      if (!ex) np++;
    }
    toast(`Imported ${plural(nt, 'song')} and ${plural(np, 'playlist')}`);
    render();
  } catch (e) {
    toast('Import failed: ' + e.message);
  }
}

/* ---------------- event wiring ---------------- */
function listFromEl(el) {
  const id = el.dataset.list;
  return id ? lists[id] || [] : [];
}

const actions = {
  tab: (el) => {
    const s = state.ident;
    state.artist = null;
    if (state.tab === 'home' && el.dataset.tab === 'home') state.home.page = null;
    if (el.dataset.tab !== 'identify' && s.ctrl) { s.cancel = true; s.ctrl.stop(); }
    if (state.tab === el.dataset.tab) { // tapping the current tab goes back to its start
      if (state.tab === 'discover') { state.mood.id = null; state.disc.item = null; }
      if (state.tab === 'playlists') state.openPlaylist = null;
    }
    buzz(5);
    state.tab = el.dataset.tab;
    render(true);
    window.scrollTo(0, 0);
  },
  play: (el) => {
    const list = listFromEl(el);
    const i = +el.dataset.i;
    const t = list[i];
    if (!t) return;
    if (player.current?.id === t.id) return player.toggle();
    if (libVersion(t).ref && !libVersion(t).previewUrl) return refMenu(libVersion(t), el.dataset.list);
    if (player.current?.id === 'pv:' + t.id) return player.toggle();
    if (t.preview && !t.url) return previewMenu(t);
    buzz(6);
    // Radio: play just the station. Songs: play the whole list from here (skipping Spotify placeholders).
    if (t.live) return player.playList([libVersion(t)], 0);
    const playable = list.map(playableOf).filter(Boolean);
    player.playList(playable, Math.max(0, playable.findIndex((x) => x.id === t.id)));
  },
  menu: (el) => { const t = listFromEl(el)[+el.dataset.i]; if (t) trackMenu(t, el.dataset.list); },
  playAll: (el) => {
    const l = listFromEl(el).map(playableOf).filter(Boolean);
    if (!l.length) return toast('No playable songs here yet');
    if (player.shuffle) player.toggleShuffle();
    player.playList(l, 0);
  },
  dl: (el) => { const t = listFromEl(el)[+el.dataset.i]; if (t) { buzz(6); downloadTrack(t); } },
  findFree: (el) => { const t = listFromEl(el)[+el.dataset.i]; if (t) findOnline(t); },
  openMood: (el) => { buzz(6); Object.assign(state.mood, { id: el.dataset.v }); runMood(); window.scrollTo(0, 0); },
  closeMood: () => { state.mood.id = null; state.mood.token++; render(true); window.scrollTo(0, 0); },
  moodLang: (el) => { state.mood.lang = el.dataset.v; settings.moodLang = el.dataset.v; saveSettings(); runMood(); },
  moodSource: (el) => { if (state.mood.source === el.dataset.v) return; state.mood.source = el.dataset.v; runMood(); },
  moodRefresh: (el) => runMood(el.dataset.v === 'fresh'),
  clearSearch: () => { Object.assign(state.disc, { query: '', results: null, error: null, loading: false }); state.disc.token++; render(true); },
  idMode: (el) => { const s = state.ident; if (s.ctrl) return; Object.assign(s, { mode: el.dataset.v, status: 'idle', results: null, error: null }); render(); },
  idToggle: () => idToggle(),
  clearFound: () => { state.ident.history = []; localStorage.removeItem('rockscene:found'); render(); },
  finderSettings: async () => { state.tab = 'settings'; render(true); await updateStorageInfo(); render(); $('#finderBox')?.scrollIntoView({ block: 'start' }); },
  importSpotify: () => $('#spotifyInput').click(),
  spotifyHelp: async () => {
    state.tab = 'settings';
    render();
    await updateStorageInfo();
    render();
    $('#spotifyBox')?.scrollIntoView({ block: 'start' });
  },
  shuffleAll: (el) => {
    const l = listFromEl(el).map(playableOf).filter(Boolean);
    if (!l.length) return toast('No playable songs here yet');
    if (!player.shuffle) player.shuffle = true;
    player.playList(l, Math.floor(Math.random() * l.length));
  },
  saveList: async (el) => { const l = listFromEl(el); for (const t of l) await addToLibrary(t, true); toast(`Saved ${plural(l.length, 'song')} to library`); render(); },
  downloadList: (el) => downloadAll(listFromEl(el)),
  addFiles: () => $('#fileInput').click(),
  addMenu: () => addMenu(),
  quickAdd: async (el) => {
    const t = listFromEl(el)[+el.dataset.i];
    if (!t) return;
    const id = 'fd:' + matchKey(t.title, t.artist);
    if (byId(id)) return trackMenu(byId(id), el.dataset.list);
    buzz(8);
    await saveFound(t);
  },
  webSearch: (el) => { state.tab = 'discover'; state.mood.id = null; state.disc.item = null; state.disc.source = 'all'; runSearch(el.dataset.v); window.scrollTo(0, 0); },
  libFilter: (el) => { state.lib.filter = el.dataset.v; shownRows.lib = 0; render(); },
  libSort: () => menu('Sort by', [
    { label: 'Recently added', fn: () => { state.lib.sort = 'recent'; render(); } },
    { label: 'Title A–Z', fn: () => { state.lib.sort = 'title'; render(); } },
    { label: 'Artist', fn: () => { state.lib.sort = 'artist'; render(); } },
  ]),
  discSource: (el) => {
    const d = state.disc;
    if (d.source === el.dataset.v) return;
    d.source = el.dataset.v; d.results = null; d.error = null; d.item = null;
    if (d.query) runSearch(d.query); // keep what you typed and search it in the new place
    else if (d.source === 'radio' || (d.source === 'jamendo' && settings.jamendoId)) runSearch('');
    else render();
  },
  quick: (el) => runSearch(el.dataset.v),
  retry: () => runSearch(),
  openItem: (el) => openItem(el.dataset.id),
  closeItem: () => { state.disc.item = null; render(true); },
  newPlaylist: () => createPlaylist(),
  openPlaylist: (el) => { state.openPlaylist = el.dataset.id; render(true); window.scrollTo(0, 0); },
  closePlaylist: () => { state.openPlaylist = null; render(true); },
  smartList: (el) => { state.tab = 'library'; state.lib.filter = el.dataset.v; render(); },
  renamePlaylist: async () => {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    const name = await askText('Rename playlist', p.name);
    if (name) { await savePlaylist({ ...p, name }); render(); }
  },
  deletePlaylist: async () => {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    if (!(await confirmBox('Delete playlist?', `“${p.name}” will be deleted. The songs stay in your library.`))) return;
    tombstone(p.id);
    await db.del('playlists', p.id);
    state.playlists = state.playlists.filter((x) => x.id !== p.id);
    state.openPlaylist = null;
    render();
  },
  install: async () => {
    if (!deferredInstall) return;
    deferredInstall.prompt();
    await deferredInstall.userChoice.catch(() => {});
    deferredInstall = null;
    render();
  },
  hideInstall: () => { settings.hideInstall = true; saveSettings(); render(); },
  startSync: () => startSync(),
  joinSync: async () => { const v = await askText('Paste your sync link', '', 'https://…/#sync=…'); if (v) joinSync(v); },
  syncNow: () => syncNow({ quiet: false }),
  stopSync: () => stopSync(),
  syncHelp: async () => { state.tab = 'settings'; render(true); await updateStorageInfo(); render(); $('#syncBox')?.scrollIntoView({ block: 'start' }); },
  copySync: async () => { try { await navigator.clipboard.writeText(syncLink()); toast('Sync link copied'); } catch { toast(syncLink(), 8000); } },
  shareSync: async () => {
    if (navigator.share) { try { await navigator.share({ title: 'My Rock Scene library', text: 'Open this to get my Rock Scene songs on this device', url: syncLink() }); } catch { /* cancelled */ } }
    else { try { await navigator.clipboard.writeText(syncLink()); toast('Link copied — paste it into WhatsApp or email to yourself'); } catch { toast(syncLink(), 8000); } }
  },
  shareApp: async () => {
    const url = location.href.split('#')[0];
    if (navigator.share) { try { await navigator.share({ title: 'Rock Scene', text: 'Free music player — no ads, no limits', url }); } catch { /* cancelled */ } }
    else { try { await navigator.clipboard.writeText(url); toast('Link copied — send it to your friends'); } catch { toast(url); } }
  },
  persist: async () => {
    state.persisted = await navigator.storage?.persist?.().catch(() => false);
    toast(state.persisted ? 'Downloads protected' : 'Your browser decides this automatically (install the app to help)');
    render();
  },
  exportLib: () => exportLib(),
  // player
  openPlayer: () => { if (!miniSwiped) openPlayerNow(); },
  closePlayer: () => { $('#player').classList.remove('open'); setTimeout(() => $('#player').classList.add('hidden'), 250); },
  toggle: () => player.toggle(),
  next: () => player.next(),
  prev: () => player.prev(),
  shuffle: () => { player.toggleShuffle(); toast(player.shuffle ? 'Shuffle on' : 'Shuffle off'); },
  repeat: () => { player.cycleRepeat(); toast({ off: 'Repeat off', all: 'Repeat all', one: 'Repeat this song' }[player.repeat]); },
  favCurrent: () => player.current && toggleFav(player.current),
  dlCurrent: () => {
    const t = player.current && libVersion(player.current);
    if (!t) return;
    if (t.offline) toast('Already downloaded');
    else downloadTrack(t);
  },
  sleep: () => sleepMenu(),
  queue: () => queueSheet(),
  moreCurrent: () => player.current && trackMenu(player.current, 'now'),
  lyrics: () => toggleLyrics(),
  startRadioCurrent: () => { const t = player.current; if (!t || t.live) return toast('Radio works from a song'); startRadio(t); },
  artistCurrent: () => { const t = player.current; if (!t?.artist || t.live) return; actions.closePlayer(); openArtist(artistsOf(t.artist)[0]); },
  // home
  openMix: (el) => { state.home.page = { type: 'mix', id: el.dataset.id }; render(true); window.scrollTo(0, 0); },
  openChart: () => { state.home.page = { type: 'chart' }; render(true); window.scrollTo(0, 0); },
  closeHomePage: () => { state.home.page = null; render(true); },
  playMix: (el) => {
    const m = homeList(el.dataset.id);
    const l = (m?.tracks || []).map(playableOf).filter(Boolean);
    if (!l.length) return toast('Nothing to play here yet');
    buzz(6);
    player.playList(l, 0);
  },
  saveMix: async () => {
    const m = homeList(state.home.page?.type === 'chart' ? 'chart' : state.home.page?.id);
    if (!m) return;
    const name = await askText('Save as playlist', m.name);
    if (!name) return;
    const ids = [];
    for (const t of m.tracks) { const lt = byId(t.id) || (t.preview ? await saveFound(t, true) : await addToLibrary(t, true)); if (lt && !ids.includes(lt.id)) ids.push(lt.id); }
    await savePlaylist({ id: 'pl:' + uid(), name, trackIds: ids, createdAt: Date.now() });
    toast(`Saved “${name}” to your playlists`);
    render();
  },
  goPlaylist: (el) => { state.tab = 'playlists'; state.openPlaylist = el.dataset.id; render(true); window.scrollTo(0, 0); },
  homeMood: (el) => { state.tab = 'discover'; state.disc.item = null; Object.assign(state.mood, { id: el.dataset.v }); runMood(); window.scrollTo(0, 0); },
  clearHistory: () => { clearHistory(); toast('Listening history cleared'); render(); },
  // artists
  openArtist: (el) => openArtist(el.dataset.v),
  closeArtist: () => { state.artist = null; render(true); window.scrollTo(0, 0); },
  artistRadio: () => state.artist && startRadio(null, state.artist.name),
  clearSearches: () => { clearSearches(); render(); },
};

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]');
  if (!el || el.closest('#sheet')) return;
  const fn = actions[el.dataset.act];
  if (fn) { e.preventDefault(); fn(el, e); }
});

document.addEventListener('input', (e) => {
  if (e.target.id === 'libSearch') {
    state.lib.query = e.target.value;
    const ts = filteredLibrary();
    shownRows.lib = 0; // new search/filter starts from the top
    $('#libList').innerHTML = trackList(ts, 'lib', noMatch());
    watchMore($('#libList'));
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'discForm') { e.preventDefault(); const q = $('#discSearch').value.trim(); $('#discSearch').blur(); runSearch(q); }
  if (e.target.id === 'wordsForm') {
    e.preventDefault();
    const q = $('#wordsInput').value.trim();
    $('#wordsInput').blur();
    if (q && !state.ident.ctrl) wordsSearch(q);
  }
  if (e.target.id === 'auddForm') {
    e.preventDefault();
    settings.auddToken = $('#auddToken').value.trim();
    saveSettings();
    toast(settings.auddToken ? 'AudD token saved' : 'AudD token removed');
  }
  if (e.target.id === 'acrForm') {
    e.preventDefault();
    ['acrHost', 'acrKey', 'acrSecret'].forEach((k) => (settings[k] = $('#' + k).value.trim()));
    saveSettings();
    toast(acrReady() ? 'ACRCloud key saved — humming is ready' : 'Fill in all three ACRCloud fields');
  }
  if (e.target.id === 'jamendoForm') {
    e.preventDefault();
    settings.jamendoId = $('#jamendoId').value.trim();
    saveSettings();
    toast(settings.jamendoId ? 'Jamendo key saved' : 'Jamendo key removed');
  }
});

document.addEventListener('change', (e) => {
  if (e.target.id === 'fileInput' && e.target.files.length) { importFiles(e.target.files); e.target.value = ''; }
  if (e.target.id === 'importInput' && e.target.files[0]) { importLib(e.target.files[0]); e.target.value = ''; }
  if (e.target.id === 'spotifyInput' && e.target.files.length) { importSpotify(e.target.files); e.target.value = ''; }
  if (e.target.id === 'linkInput' && e.target.files.length) {
    const ref = pendingLink;
    pendingLink = null;
    importFiles([e.target.files[0]], ref);
    e.target.value = '';
  }
});

// Broken cover images fall back to the letter placeholder.
document.addEventListener('error', (e) => { if (e.target.tagName === 'IMG') e.target.remove(); }, true);

// Seek bar
const seekEl = $('#seek');
seekEl.addEventListener('input', () => {
  seeking = true;
  const dur = player.audio.duration;
  seekEl.style.setProperty('--p', seekEl.value / 10 + '%');
  if (isFinite(dur)) $('#tCur').textContent = fmt((seekEl.value / 1000) * dur) || '0:00';
});
seekEl.addEventListener('change', () => {
  const dur = player.audio.duration;
  if (isFinite(dur)) player.seek((seekEl.value / 1000) * dur);
  seeking = false;
});

// Full player: swipe down to close; swipe the cover left/right for next/previous.
(() => {
  const p = $('#player');
  let x0 = null, y0 = null, onArt = false;
  p.addEventListener('touchstart', (e) => {
    if (e.target.closest('input, #pLyrics')) { y0 = null; return; }
    x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; onArt = !!e.target.closest('#pArt');
  }, { passive: true });
  p.addEventListener('touchend', (e) => {
    if (y0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    if (onArt && Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) { buzz(6); dx < 0 ? player.next() : player.prev(); }
    else if (dy > 90 && dy > Math.abs(dx)) actions.closePlayer();
    y0 = null;
  });
})();

// Mini player: swipe left/right to skip, swipe up to open.
(() => {
  const m = $('#mini');
  let x0 = null, y0 = null;
  m.addEventListener('touchstart', (e) => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; m.classList.add('drag'); }, { passive: true });
  m.addEventListener('touchmove', (e) => {
    if (x0 === null) return;
    const dx = e.touches[0].clientX - x0;
    if (Math.abs(dx) > Math.abs(e.touches[0].clientY - y0)) m.style.transform = `translateX(${dx * 0.45}px)`;
  }, { passive: true });
  m.addEventListener('touchend', (e) => {
    m.classList.remove('drag');
    m.style.transform = '';
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    const swipe = (fn) => { miniSwiped = true; buzz(6); fn(); setTimeout(() => (miniSwiped = false), 450); };
    if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) swipe(() => (dx < 0 ? player.next() : player.prev()));
    else if (dy < -45 && Math.abs(dy) > Math.abs(dx)) swipe(openPlayerNow);
  });
})();

// Tap a synced lyric line to jump there.
$('#pLyrics').addEventListener('click', (e) => {
  const l = e.target.closest('p[data-t]');
  if (!l) return;
  player.seek(+l.dataset.t);
  if (!player.playing) player.toggle();
});

// Keyboard (desktop)
document.addEventListener('keydown', (e) => {
  if (e.target.matches?.('input, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); player.toggle(); }
  else if (e.code === 'ArrowRight' && e.shiftKey) player.next();
  else if (e.code === 'ArrowLeft' && e.shiftKey) player.prev();
  else if (e.code === 'Escape') { closeSheet(); actions.closePlayer(); }
});

player.addEventListener('state', renderPlayerUI);
player.addEventListener('time', () => { renderTime(); syncLyrics(); });
let playedTok = -1;
player.audio.addEventListener('playing', () => { if (player.current && player.token !== playedTok) { playedTok = player.token; recordPlay(player.current); if (state.tab === 'home' && !state.artist && !state.home.page) render(); } });
player.addEventListener('track', () => {
  if (lyr.open) loadLyrics();
  // highlight the playing row without re-rendering inputs
  document.querySelectorAll('.row.playing').forEach((r) => r.classList.remove('playing'));
  if (state.tab !== 'settings') render();
});
player.addEventListener('error', () => toast(navigator.onLine ? "Can't play this one — skipping" : "You're offline — download songs to play them without internet"));
player.addEventListener('sleep', () => { toast('Stopped (sleep timer)'); renderPlayerUI(); });

// Install prompt (Android / desktop Chrome)
let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; render(); });
window.addEventListener('appinstalled', () => { deferredInstall = null; toast('Rock Scene installed!'); render(); });
window.addEventListener('online', () => toast('Back online'));
window.addEventListener('offline', () => toast('Offline — downloaded songs still play'));

/* ---------------- start ---------------- */
async function updateStorageInfo() {
  try {
    state.storage = await navigator.storage?.estimate?.();
    state.persisted = await navigator.storage?.persisted?.();
  } catch { /* unsupported */ }
}

(async function start() {
  try {
    await loadLibrary();
  } catch (e) {
    toast('Storage error: ' + e.message, 8000);
  }
  localStorage.setItem('rockscene:seen', '1');
  render();
  // Sync links: ?sync=CODE (always a full page load) or the older #sync=CODE. Also caught while the app is already open.
  const linkCode = () => new URLSearchParams(location.search).get('sync') || (location.hash.match(/#sync=([a-z0-9]+)/i) || [])[1];
  const handleLink = async () => {
    const code = linkCode();
    if (!code) return false;
    history.replaceState(null, '', location.pathname);
    if (code.toLowerCase() !== sync.code) await joinSync(code);
    else {
      await syncNow({ quiet: false });
      toast(`Your library is here: ${plural(state.tracks.length, 'song')}, ${plural(state.playlists.length, 'playlist')}`, 5000);
    }
    return true;
  };
  const sharedQ = new URLSearchParams(location.search).get('q');
  if (!(await handleLink()) && sync.code) syncNow();
  if (sharedQ) { // a friend shared a song: search it straight away
    history.replaceState(null, '', location.pathname);
    Object.assign(state, { tab: 'discover', artist: null });
    state.mood.id = null; state.disc.source = 'all';
    runSearch(sharedQ.slice(0, 120));
  }
  window.addEventListener('hashchange', handleLink);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && sync.code && Date.now() - lastPull > 60000) syncNow();
    else if (document.visibilityState === 'hidden' && localStorage.getItem(DIRTY_KEY)) syncNow();
  });
  window.addEventListener('online', () => sync.code && syncNow());
  setTimeout(fillPreviews, 4000);
  await player.restore((t) => byId(t.id));
  renderPlayerUI();
  await updateStorageInfo();
  if (state.tab === 'settings') render();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    // When a new version of the app takes over, reload once so you're never stuck on the old one.
    const hadController = !!navigator.serviceWorker.controller;
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloaded || player.playing) return;
      reloaded = true;
      location.reload();
    });
    navigator.serviceWorker.register('sw.js').then((r) => r.update()).catch(() => {});
  }
})();

// Refresh storage numbers when opening Settings
const origTab = actions.tab;
actions.tab = async (el, e) => { origTab(el, e); if (el.dataset.tab === 'settings') { await updateStorageInfo(); render(); } };
