// Import Spotify liked songs & playlists from export files (song lists only — Spotify audio can't leave Spotify).
// Supports:
//   • Exportify CSV files (exportify.app) – one per playlist, or the "Export All" .zip
//   • Spotify's own "Download your data" files – YourLibrary.json (liked songs) and Playlist*.json

/* ---------- matching helpers ---------- */
export function norm(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/\(.*?\)|\[.*?\]|\{.*?\}/g, ' ')
    .replace(/\s[-–]\s.*\b(remaster(ed)?|version|edit|live|mix|mono|stereo|acoustic|from)\b.*$/, ' ')
    .replace(/\b(feat|ft|featuring)\b.*$/, ' ')
    .replace(/\b(official|lyrics?|lyrical|audio|video|hd|hq|full song)\b/g, ' ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}
export const firstArtist = (a) => String(a || '').split(/\s*(?:,|&|;|\/|\bx\b|\band\b|\bfeat\.?|\bft\.?)\s*/i)[0];
export const matchKey = (title, artist) => `${norm(title)}|${norm(firstArtist(artist))}`;

function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}
export function refId(t) {
  const m = String(t.uri || '').match(/spotify:track:([A-Za-z0-9]+)/) || String(t.uri || '').match(/track\/([A-Za-z0-9]+)/);
  return 'sp:' + (m ? m[1] : hash(matchKey(t.title, t.artist)));
}

/* ---------- CSV ---------- */
function parseCSV(text) {
  text = text.replace(/^\uFEFF/, '');
  const rows = [];
  let row = [], field = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
      else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field); rows.push(row); row = []; field = '';
    } else field += c;
  }
  if (field || row.length) { row.push(field); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

function parseTrackCsv(text) {
  const rows = parseCSV(text);
  if (rows.length < 2) return [];
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const col = (...names) => {
    for (const n of names) { const i = head.findIndex((h) => h === n); if (i >= 0) return i; }
    for (const n of names) { const i = head.findIndex((h) => h.includes(n)); if (i >= 0) return i; }
    return -1;
  };
  const cTitle = col('track name', 'title', 'song', 'name');
  const cArtist = col('artist name(s)', 'artist names', 'artist');
  const cAlbum = col('album name', 'album');
  const cDur = col('track duration (ms)', 'duration (ms)', 'duration');
  const cUri = col('track uri', 'spotify uri', 'uri', 'spotify id');
  const cImg = col('album image url', 'image');
  const cPrev = col('track preview url', 'preview url', 'preview');
  if (cTitle < 0) throw new Error('No "Track Name" column found in the CSV');
  return rows.slice(1).map((r) => {
    let dur = cDur >= 0 ? parseFloat(r[cDur]) : 0;
    if (dur > 10000) dur /= 1000; // ms → s
    return {
      title: (r[cTitle] || '').trim(),
      artist: cArtist >= 0 ? (r[cArtist] || '').replace(/\s*,\s*/g, ', ').trim() : '',
      album: cAlbum >= 0 ? (r[cAlbum] || '').trim() : '',
      duration: isFinite(dur) ? dur : 0,
      uri: cUri >= 0 ? (r[cUri] || '').trim() : '',
      cover: cImg >= 0 && /^https:/.test(r[cImg] || '') ? r[cImg].trim() : '',
      previewUrl: cPrev >= 0 && /^https:/.test(r[cPrev] || '') ? r[cPrev].trim() : '',
    };
  }).filter((t) => t.title);
}

/* ---------- Spotify "Download your data" JSON ---------- */
function parseSpotifyJson(name, text) {
  const data = JSON.parse(text.replace(/^\uFEFF/, ''));
  if (Array.isArray(data?.playlists)) {
    return data.playlists.map((p) => ({
      name: p.name || 'Spotify playlist',
      tracks: (p.items || []).map((i) => i.track).filter(Boolean).map((t) => ({
        title: t.trackName || t.name || '', artist: t.artistName || t.artist || '', album: t.albumName || t.album || '', uri: t.trackUri || t.uri || '',
      })).filter((t) => t.title),
    }));
  }
  if (Array.isArray(data?.tracks)) {
    return [{
      name: 'Liked Songs',
      tracks: data.tracks.map((t) => ({ title: t.track || t.trackName || '', artist: t.artist || t.artistName || '', album: t.album || '', uri: t.uri || '' })).filter((t) => t.title),
    }];
  }
  return []; // streaming history and other files are ignored
}

/* ---------- ZIP (Exportify "Export All" / Spotify data package) ---------- */
async function unzip(blob) {
  const buf = new Uint8Array(await blob.arrayBuffer());
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let e = buf.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('Not a valid .zip file');
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(p, true) !== 0x02014b50) break;
    const method = dv.getUint16(p + 10, true);
    const csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const off = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(buf.subarray(p + 46, p + 46 + nlen));
    p += 46 + nlen + xlen + clen;
    if (!/\.(csv|json)$/i.test(name)) continue;
    const start = off + 30 + dv.getUint16(off + 26, true) + dv.getUint16(off + 28, true);
    const data = buf.subarray(start, start + csize);
    let bytes;
    if (method === 0) bytes = data;
    else if (method === 8 && 'DecompressionStream' in window) {
      bytes = new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    } else continue;
    out.push({ name, text: new TextDecoder().decode(bytes) });
  }
  return out;
}

const prettyName = (file) => {
  const base = file.split('/').pop().replace(/\.csv$/i, '').replace(/_+/g, ' ').trim();
  return base.replace(/\b\p{L}/gu, (c) => c.toUpperCase()) || 'Spotify playlist';
};

// → [{ name, tracks: [{ title, artist, album, duration, uri, cover }] }]
export async function parseSpotifyFiles(files) {
  const playlists = [];
  const add = (name, text) => {
    if (/\.csv$/i.test(name)) playlists.push({ name: prettyName(name), tracks: parseTrackCsv(text) });
    else if (/\.json$/i.test(name)) {
      try { playlists.push(...parseSpotifyJson(name, text)); } catch { /* not a library file */ }
    }
  };
  for (const f of files) {
    if (/\.zip$/i.test(f.name) || /zip/.test(f.type)) for (const e of await unzip(f)) add(e.name, e.text);
    else add(f.name, await f.text());
  }
  return playlists.filter((p) => p.tracks.length);
}
