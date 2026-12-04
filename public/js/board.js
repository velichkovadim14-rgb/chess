/*
 * Interactive chessboard.
 * Drag & drop and click-to-move, legal-move hints, animations, premoves,
 * right-click arrows & square highlights, promotion picker, coordinates.
 */
(function () {
  'use strict';

  const FILES = 'abcdefgh';

  function parseFen(fen) {
    const map = {};
    const rows = fen.split(' ')[0].split('/');
    rows.forEach((row, r) => {
      let f = 0;
      for (const ch of row) {
        if (/\d/.test(ch)) { f += +ch; continue; }
        const color = ch === ch.toUpperCase() ? 'w' : 'b';
        map[FILES[f] + (8 - r)] = color + ch.toUpperCase();
        f++;
      }
    });
    return map;
  }

  function sqFile(sq) { return sq.charCodeAt(0) - 97; }
  function sqRank(sq) { return +sq[1] - 1; }

  class Board {
    constructor(el, opts) {
      this.el = el;
      this.opts = opts || {};
      this.orientation = this.opts.orientation || 'w';
      this.pieces = {};       // square -> code
      this.pieceEls = {};     // square -> element
      this.lastMove = null;
      this.check = null;
      this.movable = null;    // 'w' | 'b' | 'both' | null
      this.premovable = null; // colour allowed to premove
      this.turn = 'w';
      this.selected = null;
      this.dests = [];
      this.premove = null;
      this.userArrows = [];   // {from,to,color}
      this.userMarks = {};    // square -> color
      this.engineArrows = [];
      this.annotations = {};  // square -> {cls, text}
      this.drag = null;
      this.promoting = null;
      this._build();
    }

    settings() { return Object.assign({ showLegal: true, showCoords: true, animMs: 160, autoQueen: false }, this.opts.settings ? this.opts.settings() : {}); }

    /* ------------------------------------------------------------- build */

    _build() {
      this.el.classList.add('cb');
      this.el.innerHTML = '';
      this.sqLayer = document.createElement('div'); this.sqLayer.className = 'cb-squares';
      this.pcLayer = document.createElement('div'); this.pcLayer.className = 'cb-pieces';
      this.svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      this.svg.setAttribute('class', 'cb-arrows'); this.svg.setAttribute('viewBox', '0 0 8 8');
      this.annLayer = document.createElement('div'); this.annLayer.className = 'cb-ann';
      this.promoLayer = document.createElement('div'); this.promoLayer.className = 'cb-promo hidden';
      this.el.append(this.sqLayer, this.pcLayer, this.svg, this.annLayer, this.promoLayer);
      this._buildSquares();

      this.el.addEventListener('pointerdown', (e) => this._down(e));
      this.el.addEventListener('pointermove', (e) => this._move(e));
      this.el.addEventListener('pointerup', (e) => this._up(e));
      this.el.addEventListener('pointercancel', () => this._cancelDrag());
      this.el.addEventListener('contextmenu', (e) => e.preventDefault());
    }

    _buildSquares() {
      this.sqLayer.innerHTML = '';
      this.sqEls = {};
      const showCoords = this.settings().showCoords;
      for (let row = 0; row < 8; row++) {
        for (let col = 0; col < 8; col++) {
          const sq = this._sqAt(col, row);
          const d = document.createElement('div');
          const light = (sqFile(sq) + sqRank(sq)) % 2 === 1;
          d.className = 'sq ' + (light ? 'light' : 'dark');
          d.dataset.square = sq;
          if (showCoords) {
            if (col === 0) { const s = document.createElement('span'); s.className = 'coord rank'; s.textContent = sq[1]; d.appendChild(s); }
            if (row === 7) { const s = document.createElement('span'); s.className = 'coord file'; s.textContent = sq[0]; d.appendChild(s); }
          }
          this.sqLayer.appendChild(d);
          this.sqEls[sq] = d;
        }
      }
    }

    _sqAt(col, row) {
      return this.orientation === 'w' ? FILES[col] + (8 - row) : FILES[7 - col] + (row + 1);
    }
    _pos(sq) {
      const f = sqFile(sq), r = sqRank(sq);
      return this.orientation === 'w' ? [f, 7 - r] : [7 - f, r];
    }
    _transform(sq) { const [c, r] = this._pos(sq); return `translate(${c * 100}%, ${r * 100}%)`; }

    _squareFromEvent(e) {
      const rect = this.el.getBoundingClientRect();
      const col = Math.floor((e.clientX - rect.left) / rect.width * 8);
      const row = Math.floor((e.clientY - rect.top) / rect.height * 8);
      if (col < 0 || col > 7 || row < 0 || row > 7) return null;
      return this._sqAt(col, row);
    }

    /* --------------------------------------------------------------- api */

    setOrientation(c) {
      if (c === this.orientation) return;
      this.orientation = c;
      this._buildSquares();
      for (const [sq, el] of Object.entries(this.pieceEls)) { el.classList.add('no-anim'); el.style.transform = this._transform(sq); }
      requestAnimationFrame(() => { for (const el of Object.values(this.pieceEls)) el.classList.remove('no-anim'); });
      this._renderHighlights();
      this._renderArrows();
      this._renderAnnotations();
    }
    flip() { this.setOrientation(this.orientation === 'w' ? 'b' : 'w'); }

    refreshSettings() { this._buildSquares(); this._renderHighlights(); }

    /** set({fen, lastMove:[from,to], check, movable, premovable, turn, animate}) */
    set(state) {
      if (state.fen !== undefined) this._setPieces(parseFen(state.fen), state.animate !== false);
      if (state.lastMove !== undefined) this.lastMove = state.lastMove;
      if (state.check !== undefined) this.check = state.check;
      if (state.movable !== undefined) this.movable = state.movable;
      if (state.premovable !== undefined) this.premovable = state.premovable;
      if (state.turn !== undefined) this.turn = state.turn;
      // a selection is only valid if that piece is still there and still movable
      if (this.selected && (!this.pieces[this.selected] || !this._canPick(this.selected))) this._deselect();
      else if (this.selected) this.dests = this._destsFor(this.selected);
      this._renderHighlights();
    }

    setEngineArrows(arrows) { this.engineArrows = arrows || []; this._renderArrows(); }
    clearUserDrawings() { this.userArrows = []; this.userMarks = {}; this._renderArrows(); this._renderHighlights(); }
    setAnnotations(map) { this.annotations = map || {}; this._renderAnnotations(); }

    setPremove(pm) { this.premove = pm; this._renderHighlights(); }
    clearPremove() { if (this.premove) { this.premove = null; this._renderHighlights(); } }

    cancelPromotion() {
      if (this.promoting) { const p = this.promoting; this.promoting = null; this.promoLayer.classList.add('hidden'); p.resolve(null); }
    }

    /* ----------------------------------------------------------- pieces */

    _makePiece(code, sq) {
      const el = document.createElement('div');
      el.className = 'piece no-anim ' + code;
      el.style.transform = this._transform(sq);
      this.pcLayer.appendChild(el);
      requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('no-anim')));
      return el;
    }

    _setPieces(next, animate) {
      const prev = this.pieces;
      const anim = animate && this.settings().animMs > 0;
      this.el.style.setProperty('--anim', this.settings().animMs + 'ms');
      const departures = [], arrivals = [];
      for (const sq of Object.keys(prev)) if (prev[sq] !== next[sq]) departures.push(sq);
      for (const sq of Object.keys(next)) if (prev[sq] !== next[sq]) arrivals.push(sq);
      const newEls = {};
      for (const sq of Object.keys(next)) if (prev[sq] === next[sq] && this.pieceEls[sq]) newEls[sq] = this.pieceEls[sq];

      const used = new Set();
      for (const to of arrivals) {
        const code = next[to];
        // closest departing piece of the same kind
        let best = null, bestD = Infinity;
        for (const from of departures) {
          if (used.has(from) || prev[from] !== code) continue;
          const d = Math.abs(sqFile(from) - sqFile(to)) + Math.abs(sqRank(from) - sqRank(to));
          if (d < bestD) { bestD = d; best = from; }
        }
        if (best && anim && this.pieceEls[best]) {
          used.add(best);
          const el = this.pieceEls[best];
          el.style.transform = this._transform(to);
          newEls[to] = el;
        } else if (best && this.pieceEls[best]) {
          used.add(best);
          const el = this.pieceEls[best];
          el.classList.add('no-anim');
          el.style.transform = this._transform(to);
          requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove('no-anim')));
          newEls[to] = el;
        } else {
          newEls[to] = this._makePiece(code, to);
        }
      }
      for (const from of departures) {
        if (used.has(from)) continue;
        const el = this.pieceEls[from];
        if (!el) continue;
        if (anim) { el.classList.add('fading'); setTimeout(() => el.remove(), this.settings().animMs); }
        else el.remove();
      }
      // pieces that stay put but whose element we lost (shouldn't happen) are recreated
      for (const sq of Object.keys(next)) if (!newEls[sq]) newEls[sq] = this._makePiece(next[sq], sq);
      this.pieces = Object.assign({}, next);
      this.pieceEls = newEls;
    }

    /* ------------------------------------------------------- highlights */

    _renderHighlights() {
      const showLegal = this.settings().showLegal;
      for (const [sq, el] of Object.entries(this.sqEls)) {
        el.classList.remove('last', 'selected', 'check', 'dest', 'occupied', 'premove', 'mark', 'mark-g', 'mark-b', 'mark-y', 'hover');
        if (this.lastMove && (this.lastMove[0] === sq || this.lastMove[1] === sq)) el.classList.add('last');
        if (this.selected === sq) el.classList.add('selected');
        if (this.check === sq) el.classList.add('check');
        if (this.premove && (this.premove.from === sq || this.premove.to === sq)) el.classList.add('premove');
        if (this.userMarks[sq]) el.classList.add('mark', 'mark-' + this.userMarks[sq]);
      }
      if (this.selected && showLegal) {
        for (const d of this.dests) {
          const el = this.sqEls[d.to];
          if (!el) continue;
          el.classList.add('dest');
          if (this.pieces[d.to]) el.classList.add('occupied');
        }
      }
    }

    _renderArrows() {
      const svg = this.svg;
      svg.innerHTML = '';
      const defs = document.createElementNS(svg.namespaceURI, 'defs');
      const colors = { g: '#15781b', r: '#d3352c', b: '#2f6fdd', y: '#e6a817', engine: '#2f6fdd', best: '#3fa34d', played: '#c3622a' };
      for (const [k, c] of Object.entries(colors)) {
        const m = document.createElementNS(svg.namespaceURI, 'marker');
        m.setAttribute('id', 'ah-' + k + '-' + this._uid());
        m.dataset.key = k;
        m.setAttribute('viewBox', '0 0 10 10'); m.setAttribute('refX', '5'); m.setAttribute('refY', '5');
        m.setAttribute('markerWidth', '2.6'); m.setAttribute('markerHeight', '2.6'); m.setAttribute('orient', 'auto');
        const p = document.createElementNS(svg.namespaceURI, 'path');
        p.setAttribute('d', 'M0,0 L10,5 L0,10 z'); p.setAttribute('fill', c);
        m.appendChild(p); defs.appendChild(m);
      }
      svg.appendChild(defs);
      const markerId = (k) => [...defs.children].find(m => m.dataset.key === k).id;
      const draw = (a, opacity) => {
        const [c1, r1] = this._pos(a.from), [c2, r2] = this._pos(a.to);
        const x1 = c1 + 0.5, y1 = r1 + 0.5, x2 = c2 + 0.5, y2 = r2 + 0.5;
        const col = colors[a.color] || colors.g;
        const dx = Math.abs(c2 - c1), dy = Math.abs(r2 - r1);
        const el = document.createElementNS(svg.namespaceURI, 'path');
        let d;
        const shorten = 0.32;
        if ((dx === 1 && dy === 2) || (dx === 2 && dy === 1)) {
          // knight: L-shaped arrow
          const mx = dx === 2 ? x2 : x1, my = dx === 2 ? y1 : y2;
          const ex = x2 - Math.sign(x2 - mx) * shorten, ey = y2 - Math.sign(y2 - my) * shorten;
          d = `M${x1},${y1} L${mx},${my} L${ex},${ey}`;
        } else {
          const len = Math.hypot(x2 - x1, y2 - y1);
          const ex = x2 - (x2 - x1) / len * shorten, ey = y2 - (y2 - y1) / len * shorten;
          d = `M${x1},${y1} L${ex},${ey}`;
        }
        el.setAttribute('d', d);
        el.setAttribute('stroke', col);
        el.setAttribute('stroke-width', a.width || 0.16);
        el.setAttribute('stroke-linecap', 'butt');
        el.setAttribute('stroke-linejoin', 'round');
        el.setAttribute('fill', 'none');
        el.setAttribute('opacity', a.opacity || opacity);
        el.setAttribute('marker-end', `url(#${markerId(colors[a.color] ? a.color : 'g')})`);
        svg.appendChild(el);
      };
      for (const a of this.engineArrows) draw(a, 0.75);
      for (const a of this.userArrows) draw(a, 0.8);
      if (this._arrowPreview) draw(this._arrowPreview, 0.6);
    }

    _uid() { if (!this.__uid) this.__uid = Math.random().toString(36).slice(2, 8); return this.__uid; }

    _renderAnnotations() {
      this.annLayer.innerHTML = '';
      for (const [sq, a] of Object.entries(this.annotations)) {
        const [c, r] = this._pos(sq);
        const el = document.createElement('div');
        el.className = 'ann ' + (a.cls || '');
        // keep badges inside the board on the right edge / top row
        el.style.left = (c === 7 ? 100 - 3.2 : (c + 1) * 12.5) + '%';
        el.style.top = (r === 0 ? 3.2 : r * 12.5) + '%';
        el.innerHTML = a.html || '';
        el.title = a.title || '';
        this.annLayer.appendChild(el);
      }
    }

    /* ------------------------------------------------------- selection */

    _colorOf(sq) { return this.pieces[sq] ? this.pieces[sq][0] : null; }

    _canPick(sq) {
      const c = this._colorOf(sq);
      if (!c) return false;
      if (this.movable === 'both') return c === this.turn;
      if (this.movable && c === this.movable && this.turn === c) return true;
      if (this.premovable && c === this.premovable && this.turn !== c) return true;
      return false;
    }

    _isPremoveMode(sq) {
      const c = this._colorOf(sq);
      return this.premovable && c === this.premovable && this.turn !== c;
    }

    _destsFor(sq) {
      if (this._isPremoveMode(sq)) return this._premoveDests(sq);
      return this.opts.getDests ? this.opts.getDests(sq) : [];
    }

    _premoveDests(sq) {
      const code = this.pieces[sq];
      const c = code[0], t = code[1];
      const f = sqFile(sq), r = sqRank(sq);
      const out = [];
      const add = (ff, rr) => { if (ff >= 0 && ff < 8 && rr >= 0 && rr < 8) { const s = FILES[ff] + (rr + 1); if (this._colorOf(s) !== c || true) out.push({ to: s }); } };
      const ray = (df, dr) => { for (let i = 1; i < 8; i++) add(f + df * i, r + dr * i); };
      if (t === 'P') {
        const dir = c === 'w' ? 1 : -1;
        add(f, r + dir); add(f - 1, r + dir); add(f + 1, r + dir);
        if ((c === 'w' && r === 1) || (c === 'b' && r === 6)) add(f, r + 2 * dir);
      } else if (t === 'N') {
        for (const [a, b] of [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]]) add(f + a, r + b);
      } else if (t === 'B' || t === 'Q') {
        ray(1, 1); ray(1, -1); ray(-1, 1); ray(-1, -1);
        if (t === 'Q') { ray(1, 0); ray(-1, 0); ray(0, 1); ray(0, -1); }
      } else if (t === 'R') {
        ray(1, 0); ray(-1, 0); ray(0, 1); ray(0, -1);
      } else if (t === 'K') {
        for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) if (a || b) add(f + a, r + b);
        if (f === 4 && (r === 0 || r === 7)) { add(6, r); add(2, r); }
      }
      // can't premove onto your own piece? (it may move away first — allow, chess.com-style)
      return out.filter(d => d.to !== sq);
    }

    _select(sq) {
      this.selected = sq;
      this.dests = this._destsFor(sq);
      this._renderHighlights();
    }
    _deselect() { this.selected = null; this.dests = []; this._renderHighlights(); }

    /* ---------------------------------------------------------- pointer */

    _down(e) {
      if (this.promoting) return;
      const sq = this._squareFromEvent(e);
      if (!sq) return;
      if (e.button === 2) {
        // right button: start drawing an arrow / mark
        this._arrowStart = sq;
        this._arrowColor = e.shiftKey ? 'r' : e.altKey ? 'b' : e.ctrlKey ? 'y' : 'g';
        if (this.premove) { this.clearPremove(); if (this.opts.onPremoveCancel) this.opts.onPremoveCancel(); }
        return;
      }
      if (e.button !== 0) return;
      e.preventDefault();
      if (this.userArrows.length || Object.keys(this.userMarks).length) this.clearUserDrawings();

      // clicking a destination of the current selection
      if (this.selected && sq !== this.selected && this.dests.some(d => d.to === sq) && !(this._canPick(sq) && this._colorOf(sq) === this._colorOf(this.selected) && !this._isPremoveMode(this.selected))) {
        this._tryMove(this.selected, sq);
        return;
      }
      if (this.premove && !this._canPick(sq)) { this.clearPremove(); if (this.opts.onPremoveCancel) this.opts.onPremoveCancel(); }
      if (this._canPick(sq)) {
        const wasSelected = this.selected === sq;
        this._select(sq);
        const el = this.pieceEls[sq];
        if (el) {
          const rect = this.el.getBoundingClientRect();
          this.drag = { from: sq, el, rect, startX: e.clientX, startY: e.clientY, started: false, wasSelected, pointerId: e.pointerId };
          try { this.el.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
        }
      } else {
        this._deselect();
      }
    }

    _move(e) {
      if (this._arrowStart) {
        const sq = this._squareFromEvent(e);
        const prev = this._arrowPreview;
        this._arrowPreview = sq && sq !== this._arrowStart ? { from: this._arrowStart, to: sq, color: this._arrowColor } : null;
        if ((prev && prev.to) !== (this._arrowPreview && this._arrowPreview.to)) this._renderArrows();
        return;
      }
      const d = this.drag;
      if (!d) return;
      if (!d.started) {
        if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < 4) return;
        d.started = true;
        d.el.classList.add('dragging');
      }
      const size = d.rect.width / 8;
      const x = e.clientX - d.rect.left - size / 2, y = e.clientY - d.rect.top - size / 2;
      d.el.style.transform = `translate(${x}px, ${y}px)`;
      const sq = this._squareFromEvent(e);
      if (sq !== d.hover) {
        if (d.hover && this.sqEls[d.hover]) this.sqEls[d.hover].classList.remove('hover');
        d.hover = sq;
        if (sq && this.sqEls[sq]) this.sqEls[sq].classList.add('hover');
      }
    }

    _up(e) {
      if (this._arrowStart) {
        const sq = this._squareFromEvent(e);
        const from = this._arrowStart, color = this._arrowColor;
        this._arrowStart = null; this._arrowPreview = null;
        if (sq && sq !== from) {
          const i = this.userArrows.findIndex(a => a.from === from && a.to === sq);
          if (i >= 0) this.userArrows.splice(i, 1); else this.userArrows.push({ from, to: sq, color });
        } else if (sq) {
          if (this.userMarks[sq]) delete this.userMarks[sq]; else this.userMarks[sq] = color;
          this._renderHighlights();
        }
        this._renderArrows();
        return;
      }
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      if (d.hover && this.sqEls[d.hover]) this.sqEls[d.hover].classList.remove('hover');
      const sq = this._squareFromEvent(e);
      if (d.started) {
        d.el.classList.remove('dragging');
        if (sq && sq !== d.from && this.dests.some(x => x.to === sq)) {
          d.el.classList.add('no-anim');
          d.el.style.transform = this._transform(sq);
          requestAnimationFrame(() => requestAnimationFrame(() => d.el.classList.remove('no-anim')));
          this._tryMove(d.from, sq, true);
        } else {
          d.el.classList.add('no-anim');
          d.el.style.transform = this._transform(d.from);
          requestAnimationFrame(() => requestAnimationFrame(() => d.el.classList.remove('no-anim')));
          if (sq && sq !== d.from && this.opts.onIllegal) this.opts.onIllegal();
        }
      } else if (d.wasSelected && sq === d.from) {
        this._deselect();
      }
    }

    _cancelDrag() {
      const d = this.drag;
      if (!d) return;
      this.drag = null;
      d.el.classList.remove('dragging');
      d.el.style.transform = this._transform(d.from);
    }

    /* ------------------------------------------------------------ moves */

    async _tryMove(from, to, dropped) {
      const premove = this._isPremoveMode(from);
      const dests = this.dests.filter(d => d.to === to);
      const code = this.pieces[from];
      this._deselect();
      if (!code) return;
      let promotion;
      const isPromo = code[1] === 'P' && ((code[0] === 'w' && to[1] === '8') || (code[0] === 'b' && to[1] === '1'));
      if (isPromo && (premove || dests.some(d => d.promotion))) {
        if (this.settings().autoQueen) promotion = 'q';
        else {
          promotion = await this._askPromotion(to, code[0], from, dropped);
          if (!promotion) {
            // cancelled: put the piece back
            const el = this.pieceEls[from];
            if (el) el.style.transform = this._transform(from);
            return;
          }
        }
      }
      if (premove) {
        this.setPremove({ from, to, promotion });
        if (this.opts.onPremove) this.opts.onPremove(from, to, promotion);
        const el = this.pieceEls[from];
        if (el) el.style.transform = this._transform(from);
        return;
      }
      const ok = this.opts.onMove ? this.opts.onMove(from, to, promotion) : false;
      if (!ok) {
        const el = this.pieceEls[from];
        if (el) el.style.transform = this._transform(from);
      }
    }

    _askPromotion(to, color, from, dropped) {
      return new Promise((resolve) => {
        this.promoting = { resolve };
        const [col, row] = this._pos(to);
        const down = row === 0;
        this.promoLayer.innerHTML = '';
        this.promoLayer.classList.remove('hidden');
        // show the pawn on the promotion square while choosing
        const el = this.pieceEls[from];
        if (el && !dropped) el.style.transform = this._transform(to);
        ['Q', 'N', 'R', 'B'].forEach((t, i) => {
          const b = document.createElement('button');
          b.className = 'promo-choice piece-img ' + color + t;
          b.style.left = (col * 12.5) + '%';
          b.style.top = ((down ? row + i : row - i) * 12.5) + '%';
          b.addEventListener('pointerdown', (e) => {
            e.stopPropagation(); e.preventDefault();
            this.promoting = null;
            this.promoLayer.classList.add('hidden');
            resolve(t.toLowerCase());
          });
          this.promoLayer.appendChild(b);
        });
        const cancel = document.createElement('button');
        cancel.className = 'promo-cancel';
        cancel.style.left = (col * 12.5) + '%';
        cancel.style.top = ((down ? row + 4 : row - 4) * 12.5) + '%';
        cancel.textContent = '✕';
        cancel.addEventListener('pointerdown', (e) => {
          e.stopPropagation(); e.preventDefault();
          this.promoting = null;
          this.promoLayer.classList.add('hidden');
          resolve(null);
        });
        this.promoLayer.appendChild(cancel);
        this.promoLayer.onpointerdown = (e) => {
          e.stopPropagation();
          if (e.target === this.promoLayer) { this.promoting = null; this.promoLayer.classList.add('hidden'); resolve(null); }
        };
      });
    }
  }

  Board.parseFen = parseFen;
  window.Board = Board;
})();
