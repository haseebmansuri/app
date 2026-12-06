// Mood mixes: pick a feeling (and a language) and get a playlist from the free sources.
import { archiveSearch, archiveItem, radioTagSearch, jamendoSearch } from './sources.js';

export const MOODS = [
  { id: 'happy', label: 'Happy', emoji: '😊', sub: 'Bright, feel-good songs', colors: ['#ffb347', '#ff6f91'], ia: 'happy OR upbeat OR cheerful OR feelgood', radio: ['pop', 'hits', 'happy'], jm: { fuzzytags: 'happy+upbeat', speed: 'high' } },
  { id: 'chill', label: 'Chill', emoji: '😌', sub: 'Lofi, soft beats, slow down', colors: ['#5ee7df', '#6a5af9'], ia: 'chill OR lofi OR chillout OR downtempo', radio: ['chillout', 'lofi', 'lounge'], jm: { fuzzytags: 'chillout+lounge', speed: 'low' } },
  { id: 'sad', label: 'Sad', emoji: '🥺', sub: 'For the heavy-heart days', colors: ['#4b6cb7', '#182848'], ia: 'sad OR melancholy OR heartbreak OR emotional', radio: ['sad', 'ballads', 'soft'], jm: { fuzzytags: 'sad+melancholic', speed: 'low' } },
  { id: 'romantic', label: 'Romantic', emoji: '❤️', sub: 'Love songs', colors: ['#ff5f6d', '#c2185b'], ia: 'romantic OR love OR romance', radio: ['love songs', 'romantic', 'love'], jm: { fuzzytags: 'love+romantic' } },
  { id: 'party', label: 'Party', emoji: '🎉', sub: 'Dance, remix, turn it up', colors: ['#f857a6', '#ff5858'], ia: 'party OR dance OR remix OR edm', radio: ['dance', 'party', 'edm'], jm: { fuzzytags: 'dance+party', speed: 'veryhigh' } },
  { id: 'workout', label: 'Workout', emoji: '💪', sub: 'High energy to keep moving', colors: ['#f7971e', '#e53935'], ia: 'workout OR energetic OR motivation OR gym', radio: ['workout', 'energy', 'rock'], jm: { fuzzytags: 'energetic+motivational', speed: 'veryhigh' } },
  { id: 'focus', label: 'Focus', emoji: '🎯', sub: 'Study and deep work', colors: ['#43cea2', '#185a9d'], ia: 'focus OR study OR concentration OR instrumental', radio: ['study', 'lofi', 'instrumental'], jm: { fuzzytags: 'ambient+instrumental', vocalinstrumental: 'instrumental' } },
  { id: 'sleep', label: 'Sleep', emoji: '😴', sub: 'Calm sounds to drift off', colors: ['#3a1c71', '#5f2c82'], ia: 'sleep OR relaxing OR calm OR ambient', radio: ['sleep', 'ambient', 'relax'], jm: { fuzzytags: 'relaxation+ambient', speed: 'verylow' } },
  { id: 'roadtrip', label: 'Road trip', emoji: '🚗', sub: 'Windows down, volume up', colors: ['#f12711', '#f5af19'], ia: 'road OR drive OR travel OR summer', radio: ['classic rock', 'hits', 'pop'], jm: { fuzzytags: 'roadtrip+rock' } },
  { id: 'rock', label: 'Rock', emoji: '🎸', sub: 'Guitars and big drums', colors: ['#434343', '#d4145a'], ia: 'rock OR metal OR grunge OR punk', radio: ['rock', 'classic rock', 'alternative'], jm: { fuzzytags: 'rock' } },
  { id: 'rainy', label: 'Rainy day', emoji: '🌧️', sub: 'Cozy, acoustic, mellow', colors: ['#606c88', '#3f4c6b'], ia: 'acoustic OR rain OR mellow OR jazz', radio: ['jazz', 'acoustic', 'smooth jazz'], jm: { fuzzytags: 'acoustic+jazz', speed: 'low' } },
  { id: 'devotional', label: 'Devotional', emoji: '🙏', sub: 'Bhajans and peaceful prayers', colors: ['#ff9966', '#ff5e62'], ia: 'devotional OR bhajan OR kirtan OR spiritual', radio: ['devotional', 'bhajan', 'spiritual'], jm: { fuzzytags: 'spiritual+meditation' } },
];

export const LANGS = [
  { id: '', label: 'Any language' },
  { id: 'hindi', label: 'Hindi', ia: 'hindi OR bollywood', radio: 'hindi', jm: 'hi' },
  { id: 'english', label: 'English', ia: 'english', radio: 'english', jm: 'en' },
  { id: 'punjabi', label: 'Punjabi', ia: 'punjabi', radio: 'punjabi' },
  { id: 'tamil', label: 'Tamil', ia: 'tamil', radio: 'tamil' },
  { id: 'telugu', label: 'Telugu', ia: 'telugu', radio: 'telugu' },
  { id: 'instrumental', label: 'No vocals', ia: 'instrumental OR beats', jm: 'instrumental' },
];

export const moodById = (id) => MOODS.find((m) => m.id === id);
const langById = (id) => LANGS.find((l) => l.id === id) || LANGS[0];

function shuffle(a) {
  for (let k = a.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [a[k], a[j]] = [a[j], a[k]];
  }
  return a;
}

// Songs: find matching albums on the Internet Archive, then mix a few songs from each.
async function archiveMix(mood, lang, fresh) {
  const L = langById(lang);
  const moodQ = `subject:(${mood.ia}) OR title:(${mood.ia})`;
  const tries = L.ia ? [`(${moodQ}) AND (${L.ia})`, `subject:(${L.ia}) AND subject:(songs OR music)`] : [moodQ];
  let albums = [];
  for (const q of tries) {
    albums = await archiveSearch(q, fresh ? 1 + Math.floor(Math.random() * 3) : 1, { strict: true, rows: 24 });
    if (albums.length >= 4) break;
  }
  const picks = shuffle(albums.slice()).slice(0, 7);
  const items = await Promise.allSettled(picks.map((a) => archiveItem(a.id)));
  const groups = items
    .filter((r) => r.status === 'fulfilled')
    .map((r) => shuffle(r.value.tracks.filter((t) => !t.duration || (t.duration > 60 && t.duration < 900))).slice(0, 6));
  const mix = [];
  for (let k = 0; k < 6; k++) for (const g of groups) if (g[k]) mix.push(g[k]);
  return mix.slice(0, 40);
}

export async function moodMix(moodId, { lang = '', source = 'archive', jamendoId = '', fresh = false } = {}) {
  const mood = moodById(moodId);
  if (!mood) return [];
  const L = langById(lang);
  if (source === 'radio') return radioTagSearch(mood.radio, L.radio || '');
  if (source === 'jamendo') {
    const extra = { ...mood.jm };
    if (extra.fuzzytags) extra.fuzzytags = extra.fuzzytags.replace(/\+/g, ' '); // URLSearchParams turns spaces into "+"
    if (L.jm === 'instrumental') extra.vocalinstrumental = 'instrumental';
    else if (L.jm) extra.lang = L.jm;
    if (fresh) extra.offset = String(Math.floor(Math.random() * 4) * 50);
    return jamendoSearch('', jamendoId, extra);
  }
  return archiveMix(mood, lang, fresh);
}
