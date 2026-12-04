/* Small UI helpers shared by the app: DOM, storage, settings, toasts, modals. */
(function () {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => [...(root || document).querySelectorAll(sel)];

  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'html') el.innerHTML = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else el.setAttribute(k, v === true ? '' : v);
      }
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  const store = {
    get(key, fallback) {
      try { const v = localStorage.getItem('gambit.' + key); return v === null ? fallback : JSON.parse(v); }
      catch { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('gambit.' + key, JSON.stringify(value)); } catch { /* storage full or disabled */ }
    },
    del(key) { try { localStorage.removeItem('gambit.' + key); } catch { /* ignore */ } }
  };

  function fmtClock(ms) {
    if (ms === null || ms === undefined) return '';
    ms = Math.max(0, ms);
    if (ms >= 3600000) {
      const s = Math.floor(ms / 1000);
      return `${Math.floor(s / 3600)}:${String(Math.floor(s / 60) % 60).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
    }
    if (ms < 20000) {
      const s = Math.floor(ms / 1000), t = Math.floor(ms / 100) % 10;
      return `0:${String(s).padStart(2, '0')}.${t}`;
    }
    const s = Math.ceil(ms / 1000);
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function toast(msg, kind) {
    let wrap = $('#toasts');
    if (!wrap) { wrap = h('div', { id: 'toasts' }); document.body.appendChild(wrap); }
    const t = h('div', { class: 'toast ' + (kind || '') }, msg);
    wrap.appendChild(t);
    setTimeout(() => t.classList.add('show'), 10);
    setTimeout(() => { t.classList.remove('show'); setTimeout(() => t.remove(), 300); }, 3500);
  }

  function modal(content, opts) {
    opts = opts || {};
    const close = () => { back.classList.remove('show'); setTimeout(() => back.remove(), 200); if (opts.onClose) opts.onClose(); };
    const box = h('div', { class: 'modal ' + (opts.cls || '') });
    if (opts.closable !== false) box.appendChild(h('button', { class: 'modal-x', 'aria-label': 'Close', onclick: close }, '✕'));
    box.appendChild(content);
    const back = h('div', { class: 'modal-back' }, box);
    back.addEventListener('pointerdown', (e) => { if (e.target === back && opts.closable !== false) close(); });
    document.body.appendChild(back);
    requestAnimationFrame(() => back.classList.add('show'));
    return { close, el: box };
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard'); }
    catch {
      const ta = h('textarea', { style: { position: 'fixed', opacity: '0' } }); ta.value = text;
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('Copied to clipboard'); } catch { toast('Could not copy', 'error'); }
      ta.remove();
    }
  }

  function download(name, text, type) {
    const a = h('a', { href: URL.createObjectURL(new Blob([text], { type: type || 'text/plain' })), download: name });
    document.body.appendChild(a); a.click(); a.remove();
  }

  /* ---------------------------------------------------------- settings */

  const DEFAULT_SETTINGS = {
    theme: 'green', sound: true, showLegal: true, showCoords: true, autoQueen: false,
    premoves: true, animMs: 160, highlightLast: true, evalBarBots: false
  };
  const settings = Object.assign({}, DEFAULT_SETTINGS, store.get('settings', {}));

  const THEMES = {
    green: { name: 'Green', light: '#ebecd0', dark: '#739552' },
    brown: { name: 'Wood', light: '#f0d9b5', dark: '#b58863' },
    blue: { name: 'Ocean', light: '#dee3e6', dark: '#8ca2ad' },
    purple: { name: 'Amethyst', light: '#e8e1f5', dark: '#8877b7' },
    gray: { name: 'Slate', light: '#d9d9d9', dark: '#8a8a8a' },
    coral: { name: 'Coral', light: '#f3e4cf', dark: '#d88c6c' },
    night: { name: 'Night', light: '#9aa5b1', dark: '#4b5968' }
  };

  function applySettings() {
    const t = THEMES[settings.theme] || THEMES.green;
    document.documentElement.style.setProperty('--sq-light', t.light);
    document.documentElement.style.setProperty('--sq-dark', t.dark);
    if (window.Sound) window.Sound.setEnabled(settings.sound);
  }
  function saveSettings() { store.set('settings', settings); applySettings(); }

  window.UI = { $, $$, h, esc, store, fmtClock, toast, modal, copyText, download, settings, saveSettings, applySettings, THEMES };
})();
