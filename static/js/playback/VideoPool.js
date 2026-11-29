/**
 * Hard-capped pool of HTMLVideoElement instances (max 4 decoded elements alive).
 * Roles: currentIntro, currentTail, nextIntro, spare.
 */
export class VideoPool {
  constructor(primaryEl, secondaryEl, maxElements = 4) {
    this.maxElements = maxElements;
    this.elements = new Set([primaryEl, secondaryEl]);
    this.inUse = new Set([primaryEl, secondaryEl]);
  }

  _createElement() {
    const v = document.createElement('video');
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    const primary = this.elements.values().next().value;
    if (primary && primary.crossOrigin) {
      v.crossOrigin = primary.crossOrigin;
    }
    v.style.cssText = 'position:fixed;top:0;left:0;width:2px;height:2px;opacity:0.001;pointer-events:none;';
    document.body.appendChild(v);
    this.elements.add(v);
    return v;
  }

  acquire() {
    for (const el of this.elements) {
      if (!this.inUse.has(el)) {
        this.inUse.add(el);
        return el;
      }
    }
    if (this.elements.size < this.maxElements) {
      const el = this._createElement();
      this.inUse.add(el);
      return el;
    }
    throw new Error(`VideoPool exhausted (max ${this.maxElements})`);
  }

  release(el) {
    if (!el) return;
    try {
      el.pause();
      el.removeAttribute('src');
      el.load();
    } catch (_) {}
    this.inUse.delete(el);
  }

  aliveCount() {
    let n = 0;
    for (const el of this.elements) {
      if (el.getAttribute('src')) n++;
    }
    return n;
  }
}
