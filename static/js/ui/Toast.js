export class Toast {
  constructor(containerEl) {
    this.el = containerEl;
    this.msgEl = containerEl.querySelector('.toast-msg');
    this.retryBtn = containerEl.querySelector('.toast-retry');
    this._timer = null;
    this._onRetry = null;
    if (this.retryBtn) {
      this.retryBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        this.hide();
        if (this._onRetry) this._onRetry();
      });
    }
  }

  show(message, onRetry = null, durationMs = 6000) {
    if (!this.el) return;
    if (this.msgEl) this.msgEl.textContent = message;
    this._onRetry = onRetry;
    if (this.retryBtn) {
      this.retryBtn.style.display = onRetry ? 'inline-flex' : 'none';
    }
    this.el.classList.add('visible');
    clearTimeout(this._timer);
    if (durationMs > 0) {
      this._timer = setTimeout(() => this.hide(), durationMs);
    }
  }

  hide() {
    if (!this.el) return;
    clearTimeout(this._timer);
    this.el.classList.remove('visible');
  }
}
