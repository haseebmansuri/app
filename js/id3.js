// Minimal ID3v2 (2.2 / 2.3 / 2.4) reader: title, artist, album, cover picture.
const syncsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
const be32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const be24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];

function decodeText(enc, bytes) {
  let label = 'utf-8';
  if (enc === 0) label = 'latin1';
  else if (enc === 2) label = 'utf-16be';
  else if (enc === 1) {
    if (bytes[0] === 0xfe && bytes[1] === 0xff) { label = 'utf-16be'; bytes = bytes.subarray(2); }
    else if (bytes[0] === 0xff && bytes[1] === 0xfe) { label = 'utf-16le'; bytes = bytes.subarray(2); }
    else label = 'utf-16le';
  }
  try {
    return new TextDecoder(label).decode(bytes).split('\0')[0].trim();
  } catch {
    return '';
  }
}

const textFrame = (d) => (d.length > 1 ? decodeText(d[0], d.subarray(1)) : '');

function picture(d, v22) {
  const enc = d[0];
  let i = 1;
  let mime;
  if (v22) {
    mime = 'image/' + String.fromCharCode(d[1], d[2], d[3]).toLowerCase().replace('jpg', 'jpeg');
    i = 4;
  } else {
    while (i < d.length && d[i] !== 0) i++;
    mime = new TextDecoder('latin1').decode(d.subarray(1, i)) || 'image/jpeg';
    i++;
  }
  i++; // picture type
  if (enc === 1 || enc === 2) {
    while (i + 1 < d.length && !(d[i] === 0 && d[i + 1] === 0)) i += 2;
    i += 2;
  } else {
    while (i < d.length && d[i] !== 0) i++;
    i++;
  }
  if (!mime.includes('/')) mime = 'image/' + mime.toLowerCase().replace('jpg', 'jpeg');
  if (i >= d.length) return null;
  return new Blob([d.slice(i)], { type: mime });
}

export async function readTags(file) {
  const out = {};
  try {
    const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
    if (head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return out; // "ID3"
    const ver = head[3];
    const flags = head[5];
    const size = syncsafe(head, 6);
    const buf = new Uint8Array(await file.slice(10, 10 + size).arrayBuffer());
    let p = 0;
    if (flags & 0x40 && ver >= 3) p = ver === 4 ? syncsafe(buf, 0) : be32(buf, 0) + 4;
    const v22 = ver === 2;
    const hdr = v22 ? 6 : 10;
    while (p + hdr <= buf.length) {
      const id = String.fromCharCode(...buf.subarray(p, p + (v22 ? 3 : 4)));
      if (!/^[A-Z0-9]{3,4}$/.test(id)) break;
      const fsize = v22 ? be24(buf, p + 3) : ver === 4 ? syncsafe(buf, p + 4) : be32(buf, p + 4);
      if (fsize <= 0) break;
      const data = buf.subarray(p + hdr, p + hdr + fsize);
      p += hdr + fsize;
      if (id === 'TIT2' || id === 'TT2') out.title = textFrame(data);
      else if (id === 'TPE1' || id === 'TP1') out.artist = textFrame(data);
      else if (id === 'TALB' || id === 'TAL') out.album = textFrame(data);
      else if ((id === 'APIC' || id === 'PIC') && !out.cover) out.cover = picture(data, v22);
    }
  } catch {
    /* unreadable tags – fall back to file name */
  }
  return out;
}

// "Artist - Title.mp3" → { artist, title }
export function parseFilename(name) {
  const base = name.replace(/\.[^.]+$/, '').replace(/_/g, ' ').trim();
  const m = base.match(/^(.+?)\s+-\s+(.+)$/);
  if (m) return { artist: m[1].replace(/^\d+[\s.-]+/, '').trim(), title: m[2].trim() };
  return { title: base.replace(/^\d+[\s.-]+/, '').trim() || base };
}
