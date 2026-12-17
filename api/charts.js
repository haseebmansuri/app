// Rock Scene charts: today's most-played songs in a country, with 30-second previews.
// GET /api/charts?cc=in → { country, songs: [{ title, artist, album, cover, preview, duration, link, itunesId }] }
// Apple's chart feed can't be read straight from a web page, so this small function fetches it and adds the previews.
const json = (data, status = 200, cache = 'no-store') =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': cache } });

const art = (url, size = 400) => String(url || '').replace(/\d+x\d+bb/, `${size}x${size}bb`);

export async function GET(request) {
  const raw = (new URL(request.url).searchParams.get('cc') || 'us').toLowerCase();
  const cc = /^[a-z]{2}$/.test(raw) ? raw : 'us';
  try {
    const feed = await fetch(`https://rss.applemarketingtools.com/api/v2/${cc}/music/most-played/50/songs.json`);
    if (!feed.ok) return json({ error: 'No chart for this country' }, 404);
    const ids = ((await feed.json()).feed?.results || []).map((x) => String(x.id)).filter((id) => /^\d+$/.test(id));
    if (!ids.length) return json({ error: 'Chart is empty' }, 404);
    const look = await fetch(`https://itunes.apple.com/lookup?id=${ids.join(',')}&country=${cc}`);
    if (!look.ok) return json({ error: 'Song details unavailable' }, 502);
    const found = new Map(((await look.json()).results || []).map((x) => [String(x.trackId), x]));
    const songs = ids.map((id) => found.get(id)).filter((x) => x && x.previewUrl).map((x) => ({
      title: x.trackName, artist: x.artistName, album: x.collectionName || '', cover: art(x.artworkUrl100),
      preview: x.previewUrl, duration: (x.trackTimeMillis || 0) / 1000, link: x.trackViewUrl || '', itunesId: x.trackId,
    }));
    // Charts change once a day: let Vercel's edge keep a copy for 6 hours.
    return json({ country: cc, songs }, 200, 'public, max-age=1800, s-maxage=21600, stale-while-revalidate=86400');
  } catch {
    return json({ error: 'Charts are unavailable right now' }, 502);
  }
}
