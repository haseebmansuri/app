// Rock Scene sync: keeps one library per secret sync code in a private Vercel Blob store.
// GET  /api/sync?code=…  → the saved library (404 if none yet)
// PUT  /api/sync?code=…  → save the library (JSON body)
import { get, put } from '@vercel/blob';
import { createHash } from 'node:crypto';

const MAX = 4_000_000;
const validCode = (c) => typeof c === 'string' && /^[a-z0-9]{16,64}$/.test(c);
// The code itself is never stored: the file name is a hash of it.
const pathFor = (c) => `libs/${createHash('sha256').update('rockscene:' + c).digest('hex')}.json`;
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

export async function GET(request) {
  const code = new URL(request.url).searchParams.get('code');
  if (!validCode(code)) return json({ error: 'Invalid sync code' }, 400);
  let r = null;
  try { r = await get(pathFor(code), { access: 'private', useCache: false }); } catch { r = null; }
  if (!r || r.statusCode !== 200 || !r.stream) return json({ error: 'Nothing saved for this code yet' }, 404);
  return new Response(r.stream, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
}

export async function PUT(request) {
  const code = new URL(request.url).searchParams.get('code');
  if (!validCode(code)) return json({ error: 'Invalid sync code' }, 400);
  const text = await request.text();
  if (text.length > MAX) return json({ error: 'Library too big to sync' }, 413);
  let data;
  try { data = JSON.parse(text); } catch { return json({ error: 'Bad data' }, 400); }
  if (data?.app !== 'rockscene' || !Array.isArray(data.tracks)) return json({ error: 'Not a Rock Scene library' }, 400);
  await put(pathFor(code), text, {
    access: 'private', allowOverwrite: true, addRandomSuffix: false, contentType: 'application/json', cacheControlMaxAge: 60,
  });
  return json({ ok: true, updated: data.updated || Date.now() });
}
