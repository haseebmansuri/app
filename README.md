# Rock Scene — free music app

A free music player that runs on Android, iPhone and computers from one link. No ads, no account, no song limits.

## What it does
- **Your own songs**: add MP3, M4A, FLAC, OGG and WAV files from your phone. They're stored inside the app and play offline.
- **Free online music**: search millions of free, legal tracks on the Internet Archive. You can stream them or download them for offline play.
- **Live radio**: thousands of radio stations worldwide (Bollywood, rock, lofi, news…), streaming only.
- **Jamendo (optional)**: 600k+ Creative Commons songs. Needs a free Client ID from https://devportal.jamendo.com, pasted in Settings.
- **Playback**: keeps playing when the phone is locked, with lock-screen and notification controls (play, pause, next, previous, seek).
- **Mood mixes**: tap a mood (Happy, Chill, Sad, Romantic, Party, Workout, Focus, Sleep…). Pick a language (Hindi, English, Punjabi, Tamil, Telugu, no vocals) and a source (songs, live radio or Jamendo) to get a playlist you can play, shuffle or download.
- **Find a song** (the mic button):
  - *Song playing*: listens for 10 seconds and names the song. Works free for a few tries a day; a free AudD token (dashboard.audd.io) adds 300 more.
  - *Hum a tune*: recognises humming or singing. Needs your own ACRCloud key (free 14-day trial).
  - *Say words*: speak or type a line you remember to get matching songs with 30-second previews. Free, no key.
  - From a result you can play the preview, find a free version to download, search radio, or save it to your list.
- **One-tap downloads**: tap ⬇ next to any song in Discover to save it for offline play.
- Playlists, favorites, queue, shuffle, repeat, sleep timer. It remembers where you stopped.
- Export your playlists to a file and send it to a friend, who imports it in their own Rock Scene.

## Bring your Spotify liked songs & playlists
Spotify doesn't let other apps play or download its audio, so this imports your **song lists**, and each song then plays once you add its file or a free version.

1. On your phone or PC, open **https://exportify.app** → *Get Started* → log in with Spotify (free, read-only).
2. Tap **Export All** (downloads a .zip with every playlist plus *Liked Songs*), or **Export** next to single playlists (.csv).
3. In Rock Scene: **Playlists → Import from Spotify → Choose export files** → pick the .zip or .csv files.
   - Alternative: Spotify → Account → Privacy → *Download your data* (it arrives by email in a few days). Then import `YourLibrary.json` and `Playlist1.json`.
4. Your playlists appear with every song. Grey songs aren't on your device yet:
   - Tap **Add my song files** and pick song files from your phone. They're matched to the Spotify songs automatically by title and artist.
   - Or tap a grey song → **I have this song — pick the file** to link one file by hand. It takes Spotify's song name.
   - Or tap a grey song → **Find a free version online** to search free music, then download it.
   - **Play** and **Shuffle** skip grey songs. Spotify *Liked Songs* also become your Favorites once they're playable.
5. Importing again later merges new songs in. Nothing you already have is lost.

## Why it's built this way
- It's a **PWA** (an installable web app), so one free link works on every phone. There's no Play Store or App Store fee.
- Background playback uses the browser's Media Session API. This works well on **Android**.
- **iPhone caveat**: iOS sometimes pauses home-screen web apps in the background. If music stops when the phone locks, open the link in a normal **Safari tab**, where background play works. The fully reliable fix on iPhone is a native app, which needs Apple's $99/year developer account.
- Sources are free and legal. Spotify and YouTube songs can't be downloaded legally. For mainstream hits, use the live radio stations.

## Put it online (free) so phones can use it
Phones need an `https://` link. Any free static host works. Upload this whole folder:
- **Vercel**: `npx vercel deploy --prod` inside this folder, or drag the folder into vercel.com/new
- **Netlify**: drag the folder onto https://app.netlify.com/drop
- **GitHub Pages**: push the folder to a repo, then Settings → Pages → Deploy from branch

## Install on a phone
- **Android (Chrome)**: open the link → tap **Install** (or ⋮ → *Install app*). For long sessions, set Chrome's battery usage to *Unrestricted*.
- **iPhone (Safari)**: open the link → **Share** → **Add to Home Screen** (or just use it in a Safari tab, see the caveat above).
- **PC**: open in Chrome or Edge → install icon in the address bar.

## Run it on this computer
```
python -m http.server 8765
```
Then open http://localhost:8765. When you change the app, bump `CACHE` in `sw.js` so installed copies pick up the update.

## Files
- `index.html`, `styles.css`: layout and look
- `js/app.js`: screens, library, downloads, playlists
- `js/player.js`: audio engine, queue, lock-screen controls
- `js/sources.js`: Internet Archive, Radio Browser, Jamendo
- `js/id3.js`: reads song title, artist and cover from MP3 files
- `js/db.js`: on-device storage (IndexedDB)
- `sw.js`, `manifest.webmanifest`, `icons/`: install and offline support
