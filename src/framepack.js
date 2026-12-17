// WebP frame-pack streaming + windowed decode cache. No DOM access, so it can be unit-tested in Node.

const MAX_INFLIGHT = 6;
let nextId = 1;

async function makeBitmap(blob) {
  try {
    return await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch (_) {
    return await createImageBitmap(blob);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Clip {
  /**
   * @param {{url:string,frames:number,bytes:number,w:number,h:number,offsets:number[]}} info
   * @param {{baseUrl?:string, cacheBytes?:number, onError?:(e:Error)=>void}} opts
   */
  constructor(info, opts = {}) {
    this.id = nextId++;
    this.frames = info.frames;
    this.off = info.offsets;
    this.w = info.w;
    this.h = info.h;
    this.total = this.off[this.frames];
    this.url = (opts.baseUrl && info.url.startsWith('/')) ? opts.baseUrl + info.url : info.url;
    this.onError = opts.onError || (() => { });
    const cacheBytes = opts.cacheBytes || 140 * 1024 * 1024;
    this.maxCache = Math.max(24, Math.floor(cacheBytes / (this.w * this.h * 4)));

    this.buf = null;
    this.got = 0;
    this.avail = 0;        // number of complete frames downloaded
    this.complete = false;
    this.dead = false;
    this.paused = false;
    this.started = false;
    this.cache = new Map();
    this.pending = new Map();
    this.inflight = 0;
    this.ctrl = null;
    this.done = new Promise((r) => { this._doneRes = r; });
  }

  start() {
    if (this.started) return this.done;
    this.started = true;
    this.buf = new Uint8Array(this.total);
    this._run();
    return this.done;
  }

  async _run() {
    let retries = 0;
    while (this.got < this.total && !this.dead && !this.paused) {
      this.ctrl = new AbortController();
      try {
        const headers = this.got ? { Range: `bytes=${this.got}-` } : {};
        const res = await fetch(this.url, { signal: this.ctrl.signal, headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        if (this.got && res.status !== 206) { this.got = 0; this.avail = 0; } // server ignored Range: restart
        if (res.body && res.body.getReader) {
          const reader = res.body.getReader();
          for (; ;) {
            const { done, value } = await reader.read();
            if (done) break;
            this._append(value);
          }
        } else {
          this._append(new Uint8Array(await res.arrayBuffer()));
        }
        retries = 0;
      } catch (e) {
        if (this.dead || this.paused) return;
        if (++retries > 6) { this.onError(e); this._doneRes(); return; }
        await sleep(400 * retries);
      }
    }
    if (this.paused) return;
    this.complete = this.got >= this.total;
    this._doneRes();
  }

  pause() {
    this.paused = true;
    if (this.ctrl) { this.ctrl.abort(); this.ctrl = null; }
  }

  resume() {
    if (this.dead || !this.paused) return;
    this.paused = false;
    if (this.started && this.got < this.total) this._run();
  }

  _append(chunk) {
    const room = this.total - this.got;
    if (chunk.length > room) chunk = chunk.subarray(0, room);
    this.buf.set(chunk, this.got);
    this.got += chunk.length;
    while (this.avail < this.frames && this.off[this.avail + 1] <= this.got) this.avail++;
    if (this.got >= this.total) this.complete = true;
  }

  decode(i, urgent = false) {
    if (this.dead || i < 0 || i >= this.avail || this.cache.has(i) || this.pending.has(i)) return;
    if (!urgent && this.inflight >= MAX_INFLIGHT) return;
    this.inflight++;
    const blob = new Blob([this.buf.subarray(this.off[i], this.off[i + 1])], { type: 'image/webp' });
    const p = makeBitmap(blob)
      .then((bmp) => { if (this.dead) bmp.close && bmp.close(); else this.cache.set(i, bmp); })
      .catch(() => { })
      .finally(() => { this.inflight--; this.pending.delete(i); });
    this.pending.set(i, p);
  }

  get(i) { return this.cache.get(i) || null; }

  nearest(i) {
    for (let d = 1; d <= 12; d++) {
      const a = this.cache.get(i - d); if (a) return a;
      const b = this.cache.get(i + d); if (b) return b;
    }
    return null;
  }

  /** Keep the decode window around frame i warm. stride>1 when scrubbing fast. */
  want(i, dir = 1, stride = 1) {
    this.decode(i, true);
    const ahead = dir >= 0 ? 14 : 5;
    const behind = dir >= 0 ? 4 : 14;
    for (let k = 1; k <= ahead; k++) this.decode(Math.min(this.frames - 1, i + k * stride));
    for (let k = 1; k <= behind; k++) this.decode(Math.max(0, i - k * stride));
    this.evict(i, this.maxCache);
  }

  evict(center, keep) {
    if (this.cache.size <= keep) return;
    const keys = [...this.cache.keys()].sort((a, b) => Math.abs(b - center) - Math.abs(a - center));
    for (let n = this.cache.size - keep, k = 0; k < n; k++) {
      const bmp = this.cache.get(keys[k]);
      if (bmp && bmp.close) bmp.close();
      this.cache.delete(keys[k]);
    }
  }

  dispose() {
    this.dead = true;
    if (this.ctrl) this.ctrl.abort();
    for (const b of this.cache.values()) if (b.close) b.close();
    this.cache.clear();
    this.buf = null;
    this._doneRes();
  }
}

export class Deck {
  constructor(mode, aspect, set, fps, zoom, opts) {
    this.mode = mode;
    this.aspect = aspect;
    this.fps = fps;
    this.zoom = zoom;
    this.intro = new Clip(set.intro, opts);
    this.tail = set.tail ? new Clip(set.tail, opts) : null;
    this.dur = this.intro.frames / fps;
  }

  /** Download one clip at a time so the first one is not starved of bandwidth. */
  start(tailFirst = false) {
    const [a, b] = (tailFirst && this.tail) ? [this.tail, this.intro] : [this.intro, this.tail];
    a.start();
    if (b) a.done.then(() => { if (!a.dead && a.complete) b.start(); });
  }

  pause() {
    this.intro.pause();
    if (this.tail) this.tail.pause();
  }

  resume() {
    this.intro.resume();
    if (this.tail && this.intro.complete) this.tail.resume();
  }

  dispose() {
    this.intro.dispose();
    if (this.tail) this.tail.dispose();
  }
}
