import { db } from './db.js';
import { readTags, parseFilename } from './id3.js';
import * as sources from './sources.js';
import { Player } from './player.js';
import { I } from './icons.js';
import { parseSpotifyFiles, matchKey, norm, firstArtist, refId } from './spotify.js';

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
  tab: 'library',
  tracks: [],
  playlists: [],
  covers: new Map(), // track id -> object URL of stored cover
  lib: { filter: 'all', sort: 'recent', query: '' },
  disc: { source: 'archive', query: '', results: null, loading: false, error: null, item: null, token: 0 },
  openPlaylist: null,
  downloads: new Map(), // track id -> progress 0..1
};
const lists = {}; // list id -> array of tracks, for click handling
const byId = (id) => state.tracks.find((t) => t.id === id);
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

async function saveTrack(t) {
  const clean = { ...t };
  delete clean.blob;
  await db.put('tracks', clean);
  const i = state.tracks.findIndex((x) => x.id === t.id);
  if (i >= 0) state.tracks[i] = clean; else state.tracks.push(clean);
  player.refreshTrack(clean);
  return clean;
}

async function savePlaylist(p) {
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
        const existing = byId(rid) || newRefs.get(rid);
        if (!existing) {
          newRefs.set(rid, { id: rid, source: 'spotify', ref: true, title: s.title, artist: s.artist || '', album: s.album || '',
            duration: s.duration || 0, cover: s.cover || '', fav: liked, addedAt: now - total });
        } else if (liked && !existing.fav) existing.fav = true;
      }
      if (!ids.includes(id)) ids.push(id);
    }
    const ex = state.playlists.find((p) => p.spotify && p.name === pl.name);
    // Re-importing merges into the existing playlist (nothing you already had is lost).
    await savePlaylist(ex ? { ...ex, trackIds: [...new Set([...ids, ...ex.trackIds])] } : { id: 'pl:' + uid(), name: pl.name, trackIds: ids, createdAt: Date.now(), spotify: true });
  }
  if (newRefs.size) {
    await db.putMany('tracks', [...newRefs.values()]);
    state.tracks.push(...newRefs.values());
  }
  toast(`Imported ${plural(lists.length, 'playlist')} with ${total} songs${found ? ` · ${found} already playable` : ''}`, 5000);
  state.tab = 'playlists';
  state.openPlaylist = lists.length === 1 ? state.playlists.find((p) => p.spotify && p.name === lists[0].name)?.id : null;
  render();
  window.scrollTo(0, 0);
}

function findOnline(t) {
  const d = state.disc;
  state.tab = 'discover';
  d.source = 'archive';
  d.item = null;
  runSearch(`${norm(t.title)} ${norm(firstArtist(t.artist))}`.trim());
  window.scrollTo(0, 0);
}

let pendingLink = null;
function refMenu(t, listId) {
  const pl = listId === 'pl' && state.openPlaylist;
  menu(t.title, [
    { label: 'I have this song — pick the file', icon: 'folder', fn: () => { pendingLink = t; $('#linkInput').click(); } },
    { label: 'Find a free version online', icon: 'search', fn: () => findOnline(t) },
    pl && { label: 'Remove from this playlist', icon: 'x', fn: () => removeFromPlaylist(pl, t.id) },
    { label: 'Remove this song', icon: 'trash', danger: true, fn: () => deleteTrack(t) },
  ], `${t.artist ? t.artist + ' · ' : ''}from Spotify, not on this device yet`);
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
    if (el.dataset.dl === id) el.textContent = p === undefined ? '' : Math.round(p * 100) + '%';
  });
}

async function downloadTrack(t, quiet) {
  t = libVersion(t);
  const wasInLib = !!byId(t.id);
  if (t.live) return toast("Live radio can't be downloaded");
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
  const todo = tracks.filter((t) => !t.live && !libVersion(t).offline);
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
  const cov = coverOf(libVersion(t));
  const letter = esc((t.title || '?').trim()[0] || '?');
  return `<div class="${cls}" data-letter="${letter}">${cov ? `<img src="${esc(cov)}" alt="" loading="lazy">` : ''}${t.live ? '<em class="live">LIVE</em>' : ''}</div>`;
}

function trackRow(t, listId, i) {
  const lt = libVersion(t);
  const playing = player.current?.id === t.id;
  const dl = state.downloads.get(t.id);
  const sub = lt.ref
    ? [t.artist, 'not on device'].filter(Boolean).join(' · ')
    : [t.artist, t.duration ? fmt(t.duration) : ''].filter(Boolean).join(' · ');
  return `<div class="row${playing ? ' playing' : ''}${lt.ref ? ' ref' : ''}" data-act="play" data-list="${listId}" data-i="${i}">
    ${thumb(t)}
    <div class="meta"><div class="t">${playing ? `<span class="eq${player.playing ? ' on' : ''}"><i></i><i></i><i></i></span>` : ''}${esc(t.title)}</div>
      <div class="s">${lt.ref ? '<span class="sp-tag">Spotify</span>' : ''}${lt.offline ? `<span class="badge" title="Downloaded">${I.check}</span>` : ''}${lt.fav && !lt.ref ? `<span class="badge fav">${I.heartFill}</span>` : ''}${esc(sub)}</div></div>
    <span class="pct" data-dl="${esc(t.id)}">${dl !== undefined ? Math.round(dl * 100) + '%' : ''}</span>
    <button class="icon-btn" data-act="menu" data-list="${listId}" data-i="${i}" aria-label="More options">${I.more}</button>
  </div>`;
}

function trackList(tracks, listId, empty = '') {
  lists[listId] = tracks;
  if (!tracks.length) return empty;
  return `<div class="list">${tracks.map((t, i) => trackRow(t, listId, i)).join('')}</div>`;
}

function trackMenu(t, listId) {
  const lt = libVersion(t);
  if (lt.ref) return refMenu(lt, listId);
  const inLib = !!byId(t.id);
  const canDl = !t.live && t.source !== 'local';
  const pl = listId === 'pl' && state.openPlaylist;
  menu(t.title, [
    { label: 'Play next', icon: 'next', fn: () => { player.playNext(lt); toast('Plays next'); } },
    { label: 'Add to queue', icon: 'queue', fn: () => { player.enqueue(lt); toast('Added to queue'); } },
    !inLib && { label: t.live ? 'Save station to library' : 'Add to library', icon: 'plus', fn: () => addToLibrary(t) },
    !t.live && { label: 'Add to playlist', icon: 'list', fn: () => pickPlaylist(t) },
    { label: lt.fav ? 'Remove from favorites' : 'Add to favorites', icon: 'heart', fn: () => toggleFav(t) },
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
const TITLES = { library: 'Your Library', discover: 'Discover', playlists: 'Playlists', settings: 'Settings' };

function render() {
  $('#viewTitle').textContent = TITLES[state.tab];
  document.querySelectorAll('.tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  const view = $('#view');
  const html = { library: viewLibrary, discover: viewDiscover, playlists: viewPlaylists, settings: viewSettings }[state.tab]();
  const focusId = document.activeElement?.id;
  const caret = document.activeElement?.selectionStart;
  view.innerHTML = html;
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
      : t.ref ? false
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

function viewLibrary() {
  const ts = filteredLibrary();
  const chips = [['all', 'All'], ['offline', 'Downloaded'], ['fav', 'Favorites'], ['stream', 'Online'], ['radio', 'Radio']];
  if (state.tracks.some((t) => t.ref)) chips.push(['spotify', 'Spotify (to find)']);
  const install = deferredInstall && !settings.hideInstall
    ? `<div class="banner"><span>${I.download}</span><div><b>Install Rock Scene</b><small>Add it to your home screen like a normal app.</small></div><button class="btn primary sm" data-act="install">Install</button><button class="icon-btn" data-act="hideInstall" aria-label="Dismiss">${I.x}</button></div>` : '';
  const empty = state.tracks.length
    ? `<div class="empty"><p>Nothing matches.</p></div>`
    : `<div class="empty big">${I.music}<h2>Your library is empty</h2><p>Add songs from your phone, or find free music and radio in Discover.</p>
       <div class="row-btns center"><button class="btn primary" data-act="addFiles">${I.plus} Add songs</button><button class="btn ghost" data-act="tab" data-tab="discover">${I.search} Discover</button></div></div>`;
  return `${install}
    <div class="toolbar">
      <label class="search">${I.search}<input id="libSearch" type="search" placeholder="Search your library" value="${esc(state.lib.query)}" autocomplete="off"></label>
      <button class="btn primary sm" data-act="addFiles" aria-label="Add songs">${I.plus}<span>Add</span></button>
    </div>
    <div class="chips">${chips.map(([k, l]) => `<button class="chip${state.lib.filter === k ? ' on' : ''}" data-act="libFilter" data-v="${k}">${l}</button>`).join('')}
      <button class="chip ghost" data-act="libSort">${I.list}${{ recent: 'Recent', title: 'A–Z', artist: 'Artist' }[state.lib.sort]}</button></div>
    ${ts.length ? `<div class="actions"><button class="btn round" data-act="playAll" data-list="lib">${I.play}<span>Play</span></button><button class="btn ghost round" data-act="shuffleAll" data-list="lib">${I.shuffle}<span>Shuffle</span></button><span class="count">${plural(ts.length, 'song')}</span></div>` : ''}
    <div id="libList">${trackList(ts, 'lib', empty)}</div>`;
}

const QUICK = {
  archive: ['rock', 'lofi', 'jazz', 'classical', 'piano', 'hindustani', 'bollywood', 'ambient', 'blues', 'electronic'],
  radio: ['rock', 'bollywood', 'hindi', 'lofi', 'pop', 'jazz', 'classical', 'tamil', 'punjabi', 'news'],
  jamendo: ['rock', 'lofi', 'chill', 'pop', 'acoustic', 'electronic', 'piano', 'hip hop', 'indian', 'cinematic'],
};

function viewDiscover() {
  const d = state.disc;
  if (d.item) return viewArchiveItem(d.item);
  const segs = [['archive', 'Free music', I.music], ['radio', 'Live radio', I.radio], ['jamendo', 'Jamendo', I.cloud]];
  const hint = {
    archive: 'Millions of free & legal tracks from the Internet Archive: public domain, Creative Commons, netlabels and live concerts. Stream or download.',
    radio: 'Thousands of live radio stations worldwide, many playing the latest hits. Stream only.',
    jamendo: 'Creative Commons songs from independent artists. Stream or download. Needs a free key (Settings).',
  }[d.source];
  return `<div class="seg">${segs.map(([k, l, ic]) => `<button class="${d.source === k ? 'on' : ''}" data-act="discSource" data-v="${k}">${ic}<span>${l}</span></button>`).join('')}</div>
    <form class="toolbar" id="discForm"><label class="search">${I.search}<input id="discSearch" type="search" enterkeyhint="search" placeholder="${d.source === 'radio' ? 'Station name or genre' : 'Song, artist or genre'}" value="${esc(d.query)}" autocomplete="off"></label><button class="btn primary sm">Go</button></form>
    <div class="chips">${QUICK[d.source].map((q) => `<button class="chip${d.query === q ? ' on' : ''}" data-act="quick" data-v="${esc(q)}">${esc(q)}</button>`).join('')}</div>
    <p class="hint">${hint}</p>
    <div id="discResults">${discResults()}</div>`;
}

function discResults() {
  const d = state.disc;
  if (d.loading) return `<div class="loading"><span class="spin"></span>Searching…</div>`;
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

function viewPlaylists() {
  if (state.openPlaylist) {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    if (!p) { state.openPlaylist = null; return viewPlaylists(); }
    const ts = p.trackIds.map(byId).filter(Boolean);
    const playable = ts.filter((t) => !t.ref).length;
    const missing = ts.length - playable;
    const spInfo = missing
      ? `<div class="banner sp"><span>${I.folder}</span><div><b>${playable} of ${ts.length} songs ready to play</b>
          <small>Grey songs come from Spotify. Add the song files from your phone and they're matched automatically. Or tap a grey song → “Find a free version”.</small></div></div>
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
    { id: 'fav', name: 'Favorites', icon: I.heartFill, n: state.tracks.filter((t) => t.fav && !t.ref).length },
    { id: 'offline', name: 'Downloaded', icon: I.download, n: state.tracks.filter((t) => t.offline).length },
  ];
  const plSub = (p) => {
    const ready = p.trackIds.filter((id) => { const t = byId(id); return t && !t.ref; }).length;
    return p.spotify ? `Spotify · ${ready} of ${p.trackIds.length} ready` : plural(p.trackIds.length, 'song');
  };
  return `<div class="toolbar"><button class="btn primary" data-act="newPlaylist">${I.plus}<span>New playlist</span></button>
      <button class="btn ghost" data-act="spotifyHelp">${I.upload}<span>Import from Spotify</span></button></div>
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
    <p class="muted">${state.persisted ? '✓ Protected: your phone won’t auto-delete these songs.' : 'Not yet protected from automatic cleanup.'}</p>
    ${state.persisted ? '' : `<button class="btn ghost" data-act="persist">Protect my downloads</button>`}</section>

  <section class="card-box"><h3>Jamendo (optional)</h3>
    <p>For 600,000+ free Creative Commons songs: create a free account at <a href="https://devportal.jamendo.com/" target="_blank" rel="noopener">devportal.jamendo.com</a>, make an app, and paste its <b>Client ID</b> here.</p>
    <form id="jamendoForm" class="toolbar"><label class="search"><input id="jamendoId" placeholder="Client ID" value="${esc(settings.jamendoId || '')}" autocomplete="off"></label><button class="btn primary sm">Save</button></form></section>

  ${spotifySection()}

  <section class="card-box"><h3>Backup & send to a friend</h3>
    <p>Export your online songs, radio stations and playlists to a file. Your friend imports it in their Rock Scene. (Songs added from your phone stay on your phone.)</p>
    <div class="row-btns"><button class="btn ghost" data-act="exportLib">${I.download}<span>Export</span></button>
    <label class="btn ghost">${I.upload}<span>Import</span><input type="file" id="importInput" accept=".json,application/json" hidden></label></div></section>

  <section class="card-box"><h3>About</h3>
    <p class="muted">Rock Scene is free, has no ads, no account and no limits. Your songs are stored only on your device. Online music comes from free, legal sources: Internet Archive, Radio Browser and Jamendo.</p></section>`;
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
  const canDl = !t.live && t.source !== 'local';
  $('#pDownload').style.visibility = canDl ? 'visible' : 'hidden';
  $('#pDownload').classList.toggle('on', !!lt.offline);
  $('#pDownload').innerHTML = lt.offline ? I.check : I.download;
  $('#pSleep').classList.toggle('on', !!sleepTimer || player.stopAfterCurrent);
  $('#player').classList.toggle('live', !!t.live);
  renderTime();
  // eq animation in rows
  document.querySelectorAll('.eq').forEach((e) => e.classList.toggle('on', player.playing));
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
  d.item = null;
  d.loading = true;
  d.error = null;
  d.results = null;
  const tok = ++d.token;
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
  if (state.tab === 'discover') { $('#discResults') ? ($('#discResults').innerHTML = discResults()) : render(); }
}

function guessCountry() {
  const lang = navigator.language || '';
  const m = lang.match(/-([A-Z]{2})$/i);
  if (m) return m[1].toUpperCase();
  try { if (Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Calcutta' || Intl.DateTimeFormat().resolvedOptions().timeZone === 'Asia/Kolkata') return 'IN'; } catch {}
  return '';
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
  render();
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
  tab: (el) => { state.tab = el.dataset.tab; render(); window.scrollTo(0, 0); },
  play: (el) => {
    const list = listFromEl(el);
    const i = +el.dataset.i;
    const t = list[i];
    if (!t) return;
    if (player.current?.id === t.id) return player.toggle();
    if (libVersion(t).ref) return refMenu(libVersion(t), el.dataset.list);
    // Radio: play just the station. Songs: play the whole list from here (skipping Spotify placeholders).
    if (t.live) return player.playList([libVersion(t)], 0);
    const playable = list.map(libVersion).filter((x) => !x.ref && !x.live);
    player.playList(playable, Math.max(0, playable.findIndex((x) => x.id === t.id)));
  },
  menu: (el) => { const t = listFromEl(el)[+el.dataset.i]; if (t) trackMenu(t, el.dataset.list); },
  playAll: (el) => {
    const l = listFromEl(el).map(libVersion).filter((t) => !t.live && !t.ref);
    if (!l.length) return toast('No playable songs here yet');
    if (player.shuffle) player.toggleShuffle();
    player.playList(l, 0);
  },
  importSpotify: () => $('#spotifyInput').click(),
  spotifyHelp: async () => {
    state.tab = 'settings';
    render();
    await updateStorageInfo();
    render();
    $('#spotifyBox')?.scrollIntoView({ block: 'start' });
  },
  shuffleAll: (el) => {
    const l = listFromEl(el).map(libVersion).filter((t) => !t.live && !t.ref);
    if (!l.length) return;
    if (!player.shuffle) player.shuffle = true;
    player.playList(l.map(libVersion), Math.floor(Math.random() * l.length));
  },
  saveList: async (el) => { const l = listFromEl(el); for (const t of l) await addToLibrary(t, true); toast(`Saved ${plural(l.length, 'song')} to library`); render(); },
  downloadList: (el) => downloadAll(listFromEl(el)),
  addFiles: () => $('#fileInput').click(),
  libFilter: (el) => { state.lib.filter = el.dataset.v; render(); },
  libSort: () => menu('Sort by', [
    { label: 'Recently added', fn: () => { state.lib.sort = 'recent'; render(); } },
    { label: 'Title A–Z', fn: () => { state.lib.sort = 'title'; render(); } },
    { label: 'Artist', fn: () => { state.lib.sort = 'artist'; render(); } },
  ]),
  discSource: (el) => {
    const d = state.disc;
    if (d.source === el.dataset.v) return;
    d.source = el.dataset.v; d.results = null; d.error = null; d.item = null; d.query = '';
    if (d.source === 'radio' || (d.source === 'jamendo' && settings.jamendoId)) runSearch('');
    else render();
  },
  quick: (el) => runSearch(el.dataset.v),
  retry: () => runSearch(),
  openItem: (el) => openItem(el.dataset.id),
  closeItem: () => { state.disc.item = null; render(); },
  newPlaylist: () => createPlaylist(),
  openPlaylist: (el) => { state.openPlaylist = el.dataset.id; render(); window.scrollTo(0, 0); },
  closePlaylist: () => { state.openPlaylist = null; render(); },
  smartList: (el) => { state.tab = 'library'; state.lib.filter = el.dataset.v; render(); },
  renamePlaylist: async () => {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    const name = await askText('Rename playlist', p.name);
    if (name) { await savePlaylist({ ...p, name }); render(); }
  },
  deletePlaylist: async () => {
    const p = state.playlists.find((x) => x.id === state.openPlaylist);
    if (!(await confirmBox('Delete playlist?', `“${p.name}” will be deleted. The songs stay in your library.`))) return;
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
  openPlayer: () => { $('#player').classList.remove('hidden'); requestAnimationFrame(() => $('#player').classList.add('open')); },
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
    $('#libList').innerHTML = trackList(ts, 'lib', '<div class="empty"><p>Nothing matches.</p></div>');
  }
});

document.addEventListener('submit', (e) => {
  if (e.target.id === 'discForm') { e.preventDefault(); const q = $('#discSearch').value.trim(); $('#discSearch').blur(); runSearch(q); }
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

// Swipe down to close full player
(() => {
  const p = $('#player');
  let y0 = null;
  p.addEventListener('touchstart', (e) => { if (!e.target.closest('input')) y0 = e.touches[0].clientY; }, { passive: true });
  p.addEventListener('touchend', (e) => {
    if (y0 !== null && e.changedTouches[0].clientY - y0 > 90) actions.closePlayer();
    y0 = null;
  });
})();

// Keyboard (desktop)
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if (e.code === 'Space') { e.preventDefault(); player.toggle(); }
  else if (e.code === 'ArrowRight' && e.shiftKey) player.next();
  else if (e.code === 'ArrowLeft' && e.shiftKey) player.prev();
  else if (e.code === 'Escape') { closeSheet(); actions.closePlayer(); }
});

player.addEventListener('state', renderPlayerUI);
player.addEventListener('time', renderTime);
player.addEventListener('track', () => {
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
  if (!state.tracks.length && !localStorage.getItem('rockscene:seen')) state.tab = 'library';
  localStorage.setItem('rockscene:seen', '1');
  render();
  await player.restore((t) => byId(t.id));
  renderPlayerUI();
  await updateStorageInfo();
  if (state.tab === 'settings') render();
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
})();

// Refresh storage numbers when opening Settings
const origTab = actions.tab;
actions.tab = async (el, e) => { origTab(el, e); if (el.dataset.tab === 'settings') { await updateStorageInfo(); render(); } };
