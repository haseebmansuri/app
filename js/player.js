// Audio engine: queue, shuffle/repeat, lock-screen controls (Media Session), resume state.
const SILENT = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';
const KEY = 'rockscene:player';
const strip = ({ blob, ...t }) => t;

export class Player extends EventTarget {
  constructor({ getBlob, getCover }) {
    super();
    this.getBlob = getBlob;
    this.getCover = getCover;
    const a = (this.audio = new Audio());
    a.preload = 'auto';
    a.setAttribute('playsinline', '');
    this.queue = [];
    this.original = null;
    this.index = -1;
    this.shuffle = false;
    this.repeat = 'off'; // off | all | one
    this.stopAfterCurrent = false;
    this.objectUrl = null;
    this.errors = 0;
    this.token = 0;
    this.lastSave = 0;
    this.lastPos = 0;

    a.addEventListener('ended', () => {
      if (this.stopAfterCurrent) {
        this.stopAfterCurrent = false;
        this.emit('state');
        this.emit('sleep');
        return;
      }
      this.next(true);
    });
    ['play', 'pause', 'waiting', 'playing', 'durationchange', 'loadedmetadata'].forEach((ev) =>
      a.addEventListener(ev, () => this.emit('state'))
    );
    a.addEventListener('playing', () => (this.errors = 0));
    a.addEventListener('timeupdate', () => {
      this.emit('time');
      const now = Date.now();
      if (now - this.lastPos > 1000) { this.lastPos = now; this.updatePosition(); }
      if (now - this.lastSave > 5000) { this.lastSave = now; this.save(); }
    });
    a.addEventListener('error', () => this.onError());
    window.addEventListener('pagehide', () => this.save());
    document.addEventListener('visibilitychange', () => document.hidden && this.save());

    // iOS/Safari: unlock the audio element on the first touch so later play() calls are allowed.
    const unlock = () => {
      document.removeEventListener('pointerdown', unlock, true);
      if (a.src) return;
      a.src = SILENT;
      a.play().then(() => a.pause()).catch(() => {});
    };
    document.addEventListener('pointerdown', unlock, true);

    this.setupMediaSession();
  }

  emit(type) { this.dispatchEvent(new Event(type)); }
  get current() { return this.queue[this.index] || null; }
  get playing() { return !this.audio.paused && !!this.current; }
  get isLive() { return !!this.current?.live; }

  async playList(list, i = 0) {
    this.queue = list.slice();
    this.original = this.queue.slice();
    this.index = i;
    if (this.shuffle) this.shuffleQueue();
    await this.load(true);
  }

  shuffleQueue() {
    const cur = this.queue[this.index];
    const rest = this.queue.filter((_, k) => k !== this.index);
    for (let k = rest.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [rest[k], rest[j]] = [rest[j], rest[k]];
    }
    this.queue = cur ? [cur, ...rest] : rest;
    this.index = cur ? 0 : -1;
  }

  toggleShuffle() {
    this.shuffle = !this.shuffle;
    if (this.queue.length) {
      if (this.shuffle) { this.original = this.queue.slice(); this.shuffleQueue(); }
      else if (this.original) {
        const cur = this.current;
        this.queue = this.original.slice();
        this.index = Math.max(0, this.queue.findIndex((t) => t.id === cur?.id));
      }
    }
    this.save();
    this.emit('state');
  }

  cycleRepeat() {
    this.repeat = this.repeat === 'off' ? 'all' : this.repeat === 'all' ? 'one' : 'off';
    this.save();
    this.emit('state');
  }

  async load(autoplay) {
    const t = this.current;
    if (!t) return;
    const tok = ++this.token;
    if (this.objectUrl) { URL.revokeObjectURL(this.objectUrl); this.objectUrl = null; }
    let src = t.url || '';
    if (t.offline) {
      const blob = await this.getBlob(t.id);
      if (tok !== this.token) return;
      if (blob) { this.objectUrl = URL.createObjectURL(blob); src = this.objectUrl; }
    }
    if (!src) { this.onError(); return; }
    this.audio.src = src;
    this.updateMetadata();
    this.emit('track');
    this.emit('state');
    this.save();
    if (autoplay) {
      try { await this.audio.play(); } catch (e) { if (e.name === 'NotAllowedError') this.emit('state'); }
    }
  }

  onError() {
    const a = this.audio;
    if (!this.current || !a.src || a.src === SILENT) return;
    this.errors++;
    this.emit('error');
    if (this.errors < Math.min(this.queue.length, 5) && this.index < this.queue.length - 1) {
      setTimeout(() => this.next(true), 900);
    }
  }

  toggle() {
    if (!this.current) return;
    if (this.audio.paused) {
      if (!this.audio.src || this.audio.src === SILENT) this.load(true);
      else this.audio.play().catch(() => {});
    } else this.audio.pause();
  }

  next(auto = false) {
    if (!this.queue.length) return;
    if (auto && this.repeat === 'one') { this.audio.currentTime = 0; this.audio.play().catch(() => {}); return; }
    if (this.index < this.queue.length - 1) this.index++;
    else if (this.repeat === 'all' || !auto) this.index = 0;
    else { this.emit('state'); return; }
    this.load(true);
  }

  prev() {
    if (!this.queue.length) return;
    if (this.audio.currentTime > 3 || this.index === 0) { this.audio.currentTime = 0; return; }
    this.index--;
    this.load(true);
  }

  seek(sec) {
    if (this.isLive || !isFinite(this.audio.duration)) return;
    this.audio.currentTime = Math.max(0, Math.min(sec, this.audio.duration - 0.25));
    this.updatePosition();
  }

  jump(k) { if (k >= 0 && k < this.queue.length) { this.index = k; this.load(true); } }

  playNext(t) {
    if (!this.current) return this.playList([t], 0);
    this.queue.splice(this.index + 1, 0, t);
    this.original?.push(t);
    this.save();
    this.emit('state');
  }

  enqueue(t) {
    if (!this.current) return this.playList([t], 0);
    this.queue.push(t);
    this.original?.push(t);
    this.save();
    this.emit('state');
  }

  removeAt(k) {
    if (k === this.index) return;
    this.queue.splice(k, 1);
    if (k < this.index) this.index--;
    this.save();
    this.emit('state');
  }

  // Replace queued copies of a track after it changes (e.g. it got downloaded).
  refreshTrack(t) {
    this.queue = this.queue.map((q) => (q.id === t.id ? { ...q, ...t } : q));
    if (this.original) this.original = this.original.map((q) => (q.id === t.id ? { ...q, ...t } : q));
  }

  /* ----- lock screen / notification controls ----- */
  setupMediaSession() {
    if (!('mediaSession' in navigator)) return;
    const ms = navigator.mediaSession;
    const h = (action, fn) => { try { ms.setActionHandler(action, fn); } catch { /* unsupported */ } };
    h('play', () => this.audio.play().catch(() => {}));
    h('pause', () => this.audio.pause());
    h('stop', () => this.audio.pause());
    h('previoustrack', () => this.prev());
    h('nexttrack', () => this.next());
    h('seekto', (d) => this.seek(d.seekTime));
    h('seekbackward', (d) => this.seek(this.audio.currentTime - (d.seekOffset || 10)));
    h('seekforward', (d) => this.seek(this.audio.currentTime + (d.seekOffset || 10)));
    this.audio.addEventListener('play', () => (ms.playbackState = 'playing'));
    this.audio.addEventListener('pause', () => (ms.playbackState = 'paused'));
  }

  updateMetadata() {
    if (!('mediaSession' in navigator) || !this.current) return;
    const t = this.current;
    const cover = this.getCover(t);
    const fallback = new URL('icons/maskable-512.png', location.href).href;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: t.title || 'Unknown',
        artist: t.artist || '',
        album: t.album || (t.live ? 'Live radio' : 'Rock Scene'),
        artwork: [{ src: cover || fallback, sizes: '512x512' }],
      });
    } catch { /* ignore */ }
  }

  updatePosition() {
    const a = this.audio;
    if (!('mediaSession' in navigator) || !navigator.mediaSession.setPositionState) return;
    if (!isFinite(a.duration) || a.duration <= 0 || this.isLive) return;
    try {
      navigator.mediaSession.setPositionState({
        duration: a.duration, playbackRate: a.playbackRate || 1, position: Math.min(a.currentTime, a.duration),
      });
    } catch { /* ignore */ }
  }

  /* ----- remember queue between app launches ----- */
  save() {
    try {
      // Keep at most 500 songs around the current one, so a long queue still resumes on the right song.
      const from = Math.max(0, Math.min(this.index - 100, this.queue.length - 500));
      localStorage.setItem(KEY, JSON.stringify({
        queue: this.queue.slice(from, from + 500).map(strip),
        index: this.index - from,
        time: this.isLive ? 0 : this.audio.currentTime || 0,
        shuffle: this.shuffle,
        repeat: this.repeat,
      }));
    } catch { /* storage full */ }
  }

  async restore(resolve) {
    try {
      const s = JSON.parse(localStorage.getItem(KEY) || 'null');
      if (!s) return;
      this.shuffle = !!s.shuffle;
      this.repeat = s.repeat || 'off';
      this.queue = (s.queue || []).map((t) => resolve(t) || t).filter((t) => t.url || t.offline);
      this.original = this.queue.slice();
      this.index = Math.min(s.index ?? -1, this.queue.length - 1);
      if (!this.current) { this.emit('state'); return; }
      await this.load(false);
      if (s.time > 0 && !this.isLive) {
        this.audio.addEventListener('loadedmetadata', () => { try { this.audio.currentTime = s.time; } catch {} }, { once: true });
      }
    } catch { /* corrupt state */ }
  }
}
