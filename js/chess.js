/*
 * chess.js — complete chess rules engine (0x88 board).
 * Works in the browser (window.Chess), in Web Workers (self.Chess) and in Node (module.exports).
 *
 * Features: legal move generation, castling, en passant, promotion, check / checkmate /
 * stalemate, threefold repetition, fifty-move rule, insufficient material, SAN, FEN, PGN.
 */
(function (root) {
  'use strict';

  const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  const N_OFF = [-33, -31, -18, -14, 14, 18, 31, 33];
  const B_OFF = [-17, -15, 15, 17];
  const R_OFF = [-16, -1, 1, 16];
  const K_OFF = [-17, -16, -15, -1, 1, 15, 16, 17];

  // castling rights bits
  const WK = 1, WQ = 2, BK = 4, BQ = 8;

  // flags
  const F_NORMAL = 0, F_DOUBLE = 1, F_EP = 2, F_CASTLE_K = 3, F_CASTLE_Q = 4;

  const SQ = {};
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) SQ['abcdefgh'[f] + (8 - r)] = r * 16 + f;

  function sqName(s) { return 'abcdefgh'[s & 7] + (8 - (s >> 4)); }
  function sqIndex(n) { return SQ[n] === undefined ? -1 : SQ[n]; }
  function colorOf(p) { return p === p.toUpperCase() ? 'w' : 'b'; }
  function typeOf(p) { return p.toLowerCase(); }
  function isSquareLight(s) { return ((s >> 4) + (s & 7)) % 2 === 0; }

  // rook start squares used to strip castling rights
  const ROOK_RIGHTS = { 0x77: WK, 0x70: WQ, 0x07: BK, 0x00: BQ };

  class Chess {
    constructor(fen) {
      this.load(fen || START_FEN);
    }

    /* ------------------------------------------------------------------ setup */

    clear() {
      this.board = new Array(128).fill(null);
      this.turn = 'w';
      this.castling = 0;
      this.ep = -1;
      this.half = 0;
      this.full = 1;
      this.kings = { w: -1, b: -1 };
      this._stack = [];
      this._hist = [];
      this._pos = new Map();
      this.startFen = null;
    }

    load(fen) {
      const v = Chess.validateFen(fen);
      if (!v.ok) throw new Error('Invalid FEN: ' + v.error);
      this.clear();
      const parts = fen.trim().split(/\s+/);
      let sq = 0;
      for (const ch of parts[0]) {
        if (ch === '/') { sq += 8; continue; }
        if (/\d/.test(ch)) { sq += parseInt(ch, 10); continue; }
        this.board[sq] = ch;
        if (ch === 'K') this.kings.w = sq;
        if (ch === 'k') this.kings.b = sq;
        sq++;
      }
      this.turn = parts[1] || 'w';
      const c = parts[2] || '-';
      this.castling = (c.includes('K') ? WK : 0) | (c.includes('Q') ? WQ : 0) | (c.includes('k') ? BK : 0) | (c.includes('q') ? BQ : 0);
      // only keep rights that make sense for the actual position
      if (this.board[0x74] !== 'K') this.castling &= ~(WK | WQ);
      if (this.board[0x04] !== 'k') this.castling &= ~(BK | BQ);
      if (this.board[0x77] !== 'R') this.castling &= ~WK;
      if (this.board[0x70] !== 'R') this.castling &= ~WQ;
      if (this.board[0x07] !== 'r') this.castling &= ~BK;
      if (this.board[0x00] !== 'r') this.castling &= ~BQ;
      this.ep = parts[3] && parts[3] !== '-' ? sqIndex(parts[3]) : -1;
      this.half = parseInt(parts[4] || '0', 10) || 0;
      this.full = parseInt(parts[5] || '1', 10) || 1;
      this.startFen = this.fen();
      this._bumpPos(1);
      return true;
    }

    reset() { this.load(START_FEN); }

    static validateFen(fen) {
      if (typeof fen !== 'string') return { ok: false, error: 'not a string' };
      const parts = fen.trim().split(/\s+/);
      if (parts.length < 1) return { ok: false, error: 'empty' };
      const rows = parts[0].split('/');
      if (rows.length !== 8) return { ok: false, error: 'board must have 8 ranks' };
      let wk = 0, bk = 0;
      for (const row of rows) {
        let n = 0;
        for (const ch of row) {
          if (/[1-8]/.test(ch)) n += parseInt(ch, 10);
          else if (/[prnbqkPRNBQK]/.test(ch)) { n++; if (ch === 'K') wk++; if (ch === 'k') bk++; }
          else return { ok: false, error: 'bad character ' + ch };
        }
        if (n !== 8) return { ok: false, error: 'each rank needs 8 squares' };
      }
      if (wk !== 1 || bk !== 1) return { ok: false, error: 'each side needs exactly one king' };
      if (parts[1] && !/^[wb]$/.test(parts[1])) return { ok: false, error: 'bad side to move' };
      if (parts[2] && !/^(-|[KQkq]{1,4})$/.test(parts[2])) return { ok: false, error: 'bad castling field' };
      if (parts[3] && !/^(-|[a-h][36])$/.test(parts[3])) return { ok: false, error: 'bad en passant field' };
      return { ok: true };
    }

    fen() {
      let out = '';
      for (let r = 0; r < 8; r++) {
        let empty = 0;
        for (let f = 0; f < 8; f++) {
          const p = this.board[r * 16 + f];
          if (!p) { empty++; continue; }
          if (empty) { out += empty; empty = 0; }
          out += p;
        }
        if (empty) out += empty;
        if (r < 7) out += '/';
      }
      let c = '';
      if (this.castling & WK) c += 'K';
      if (this.castling & WQ) c += 'Q';
      if (this.castling & BK) c += 'k';
      if (this.castling & BQ) c += 'q';
      return `${out} ${this.turn} ${c || '-'} ${this.ep >= 0 ? sqName(this.ep) : '-'} ${this.half} ${this.full}`;
    }

    /* ------------------------------------------------------------- accessors */

    get(square) {
      const s = typeof square === 'string' ? sqIndex(square) : square;
      const p = this.board[s];
      return p ? { type: typeOf(p), color: colorOf(p) } : null;
    }

    /** 8x8 array, [0][0] = a8 */
    boardArray() {
      const out = [];
      for (let r = 0; r < 8; r++) {
        const row = [];
        for (let f = 0; f < 8; f++) {
          const p = this.board[r * 16 + f];
          row.push(p ? { type: typeOf(p), color: colorOf(p), square: sqName(r * 16 + f) } : null);
        }
        out.push(row);
      }
      return out;
    }

    /* ---------------------------------------------------------- attack test */

    attacked(sq, by) {
      const b = this.board;
      // pawns
      if (by === 'w') {
        let s = sq + 15; if (!(s & 0x88) && b[s] === 'P') return true;
        s = sq + 17; if (!(s & 0x88) && b[s] === 'P') return true;
      } else {
        let s = sq - 15; if (!(s & 0x88) && b[s] === 'p') return true;
        s = sq - 17; if (!(s & 0x88) && b[s] === 'p') return true;
      }
      const N = by === 'w' ? 'N' : 'n', K = by === 'w' ? 'K' : 'k';
      const Bp = by === 'w' ? 'B' : 'b', R = by === 'w' ? 'R' : 'r', Q = by === 'w' ? 'Q' : 'q';
      for (let i = 0; i < 8; i++) {
        let s = sq + N_OFF[i];
        if (!(s & 0x88) && b[s] === N) return true;
        s = sq + K_OFF[i];
        if (!(s & 0x88) && b[s] === K) return true;
      }
      for (let i = 0; i < 4; i++) {
        let d = B_OFF[i], s = sq + d;
        while (!(s & 0x88)) {
          const p = b[s];
          if (p) { if (p === Bp || p === Q) return true; break; }
          s += d;
        }
        d = R_OFF[i]; s = sq + d;
        while (!(s & 0x88)) {
          const p = b[s];
          if (p) { if (p === R || p === Q) return true; break; }
          s += d;
        }
      }
      return false;
    }

    inCheck(color) {
      const c = color || this.turn;
      return this.attacked(this.kings[c], c === 'w' ? 'b' : 'w');
    }

    /* --------------------------------------------------------- generation */

    /** pseudo-legal moves for side to move. capturesOnly for quiescence search */
    _pseudo(capturesOnly) {
      const moves = [];
      const b = this.board, us = this.turn, them = us === 'w' ? 'b' : 'w';
      const add = (from, to, piece, captured, flag, promoChar) => {
        moves.push({ from, to, piece, captured: captured || null, flag: flag || 0, promo: promoChar || null });
      };
      const addPawn = (from, to, piece, captured, flag) => {
        const r = to >> 4;
        if (r === 0 || r === 7) {
          for (const t of ['q', 'r', 'b', 'n']) add(from, to, piece, captured, flag, us === 'w' ? t.toUpperCase() : t);
        } else add(from, to, piece, captured, flag);
      };
      for (let sq = 0; sq < 128; sq++) {
        if (sq & 0x88) { sq += 7; continue; }
        const p = b[sq];
        if (!p || colorOf(p) !== us) continue;
        const t = typeOf(p);
        if (t === 'p') {
          const dir = us === 'w' ? -16 : 16;
          const startRank = us === 'w' ? 6 : 1;
          const one = sq + dir;
          if (!capturesOnly || ((one >> 4) === 0 || (one >> 4) === 7)) {
            if (!(one & 0x88) && !b[one]) {
              addPawn(sq, one, p, null, F_NORMAL);
              const two = one + dir;
              if (!capturesOnly && (sq >> 4) === startRank && !b[two]) add(sq, two, p, null, F_DOUBLE);
            }
          }
          for (const d of [dir - 1, dir + 1]) {
            const to = sq + d;
            if (to & 0x88) continue;
            const q = b[to];
            if (q && colorOf(q) === them) addPawn(sq, to, p, q, F_NORMAL);
            else if (to === this.ep) add(sq, to, p, us === 'w' ? 'p' : 'P', F_EP);
          }
          continue;
        }
        let offs, slide;
        if (t === 'n') { offs = N_OFF; slide = false; }
        else if (t === 'b') { offs = B_OFF; slide = true; }
        else if (t === 'r') { offs = R_OFF; slide = true; }
        else if (t === 'q') { offs = K_OFF; slide = true; }
        else { offs = K_OFF; slide = false; }
        for (const d of offs) {
          let to = sq + d;
          while (!(to & 0x88)) {
            const q = b[to];
            if (q) {
              if (colorOf(q) === them) add(sq, to, p, q, F_NORMAL);
              break;
            }
            if (!capturesOnly) add(sq, to, p, null, F_NORMAL);
            if (!slide) break;
            to += d;
          }
        }
        if (t === 'k' && !capturesOnly) {
          if (us === 'w' && sq === 0x74) {
            if ((this.castling & WK) && !b[0x75] && !b[0x76] && b[0x77] === 'R' &&
                !this.attacked(0x74, 'b') && !this.attacked(0x75, 'b') && !this.attacked(0x76, 'b')) add(0x74, 0x76, p, null, F_CASTLE_K);
            if ((this.castling & WQ) && !b[0x73] && !b[0x72] && !b[0x71] && b[0x70] === 'R' &&
                !this.attacked(0x74, 'b') && !this.attacked(0x73, 'b') && !this.attacked(0x72, 'b')) add(0x74, 0x72, p, null, F_CASTLE_Q);
          } else if (us === 'b' && sq === 0x04) {
            if ((this.castling & BK) && !b[0x05] && !b[0x06] && b[0x07] === 'r' &&
                !this.attacked(0x04, 'w') && !this.attacked(0x05, 'w') && !this.attacked(0x06, 'w')) add(0x04, 0x06, p, null, F_CASTLE_K);
            if ((this.castling & BQ) && !b[0x03] && !b[0x02] && !b[0x01] && b[0x00] === 'r' &&
                !this.attacked(0x04, 'w') && !this.attacked(0x03, 'w') && !this.attacked(0x02, 'w')) add(0x04, 0x02, p, null, F_CASTLE_Q);
          }
        }
      }
      return moves;
    }

    /** fast legal moves in internal format (used by the built-in bot) */
    legalMovesRaw(capturesOnly) {
      const us = this.turn;
      const out = [];
      for (const m of this._pseudo(capturesOnly)) {
        this._make(m);
        if (!this.attacked(this.kings[us], us === 'w' ? 'b' : 'w')) out.push(m);
        this._unmake();
      }
      return out;
    }

    /* -------------------------------------------------------- make / unmake */

    _make(m) {
      const b = this.board, us = this.turn;
      this._stack.push({ m, castling: this.castling, ep: this.ep, half: this.half, full: this.full });
      b[m.to] = m.promo || m.piece;
      b[m.from] = null;
      if (m.flag === F_EP) b[m.to + (us === 'w' ? 16 : -16)] = null;
      else if (m.flag === F_CASTLE_K) { b[m.to - 1] = b[m.to + 1]; b[m.to + 1] = null; }
      else if (m.flag === F_CASTLE_Q) { b[m.to + 1] = b[m.to - 2]; b[m.to - 2] = null; }
      const t = typeOf(m.piece);
      if (t === 'k') {
        this.kings[us] = m.to;
        this.castling &= us === 'w' ? ~(WK | WQ) : ~(BK | BQ);
      }
      if (ROOK_RIGHTS[m.from]) this.castling &= ~ROOK_RIGHTS[m.from];
      if (ROOK_RIGHTS[m.to]) this.castling &= ~ROOK_RIGHTS[m.to];
      this.ep = m.flag === F_DOUBLE ? (m.from + m.to) >> 1 : -1;
      this.half = (t === 'p' || m.captured) ? 0 : this.half + 1;
      if (us === 'b') this.full++;
      this.turn = us === 'w' ? 'b' : 'w';
    }

    _unmake() {
      const st = this._stack.pop();
      if (!st) return null;
      const m = st.m, b = this.board;
      this.turn = this.turn === 'w' ? 'b' : 'w';
      const us = this.turn;
      this.castling = st.castling; this.ep = st.ep; this.half = st.half; this.full = st.full;
      b[m.from] = m.piece;
      b[m.to] = null;
      if (m.flag === F_EP) b[m.to + (us === 'w' ? 16 : -16)] = m.captured;
      else if (m.captured) b[m.to] = m.captured;
      if (m.flag === F_CASTLE_K) { b[m.to + 1] = b[m.to - 1]; b[m.to - 1] = null; }
      else if (m.flag === F_CASTLE_Q) { b[m.to - 2] = b[m.to + 1]; b[m.to + 1] = null; }
      if (typeOf(m.piece) === 'k') this.kings[us] = m.from;
      return m;
    }

    /* -------------------------------------------------------- repetition */

    _posKey() {
      // board + side + castling + ep (only when an en passant capture is actually possible)
      let k = '';
      for (let s = 0; s < 128; s++) { if (s & 0x88) { s += 7; continue; } k += this.board[s] || '.'; }
      let ep = -1;
      if (this.ep >= 0) {
        const pawn = this.turn === 'w' ? 'P' : 'p';
        const back = this.turn === 'w' ? 16 : -16;
        for (const d of [-1, 1]) {
          const s = this.ep + back + d;
          if (!(s & 0x88) && this.board[s] === pawn) ep = this.ep;
        }
      }
      return k + this.turn + this.castling + ':' + ep;
    }

    _bumpPos(n) {
      const k = this._posKey();
      const v = (this._pos.get(k) || 0) + n;
      if (v <= 0) this._pos.delete(k); else this._pos.set(k, v);
    }

    /* -------------------------------------------------------- public moves */

    _toPublic(m, san) {
      let flags = '';
      if (m.flag === F_DOUBLE) flags += 'b';
      if (m.flag === F_EP) flags += 'e';
      if (m.flag === F_CASTLE_K) flags += 'k';
      if (m.flag === F_CASTLE_Q) flags += 'q';
      if (m.captured && m.flag !== F_EP) flags += 'c';
      if (m.promo) flags += 'p';
      if (!flags) flags = 'n';
      return {
        color: colorOf(m.piece),
        from: sqName(m.from),
        to: sqName(m.to),
        piece: typeOf(m.piece),
        captured: m.captured ? typeOf(m.captured) : undefined,
        promotion: m.promo ? typeOf(m.promo) : undefined,
        flags,
        san,
        uci: sqName(m.from) + sqName(m.to) + (m.promo ? typeOf(m.promo) : ''),
        _raw: m
      };
    }

    _san(m, legal) {
      let san;
      if (m.flag === F_CASTLE_K) san = 'O-O';
      else if (m.flag === F_CASTLE_Q) san = 'O-O-O';
      else {
        const t = typeOf(m.piece);
        const to = sqName(m.to);
        if (t === 'p') {
          san = m.captured ? sqName(m.from)[0] + 'x' + to : to;
          if (m.promo) san += '=' + typeOf(m.promo).toUpperCase();
        } else {
          let dis = '';
          const amb = legal.filter(o => o !== m && o.piece === m.piece && o.to === m.to && o.from !== m.from);
          if (amb.length) {
            const sameFile = amb.some(o => (o.from & 7) === (m.from & 7));
            const sameRank = amb.some(o => (o.from >> 4) === (m.from >> 4));
            if (!sameFile) dis = sqName(m.from)[0];
            else if (!sameRank) dis = sqName(m.from)[1];
            else dis = sqName(m.from);
          }
          san = t.toUpperCase() + dis + (m.captured ? 'x' : '') + to;
        }
      }
      this._make(m);
      if (this.inCheck()) san += this.legalMovesRaw().length ? '+' : '#';
      this._unmake();
      return san;
    }

    /**
     * moves({square, verbose}) — legal moves. By default returns SAN strings.
     */
    moves(opts) {
      opts = opts || {};
      let legal = this.legalMovesRaw();
      const all = legal;
      if (opts.square) {
        const s = sqIndex(opts.square);
        legal = legal.filter(m => m.from === s);
      }
      if (!opts.verbose) return legal.map(m => this._san(m, all));
      return legal.map(m => this._toPublic(m, this._san(m, all)));
    }

    /** find a legal raw move from SAN, UCI string, or {from,to,promotion} */
    _resolve(move) {
      const legal = this.legalMovesRaw();
      if (typeof move === 'string') {
        const s = move.trim();
        const uci = s.match(/^([a-h][1-8])([a-h][1-8])([qrbn])?$/i);
        if (uci) {
          return this._resolve({ from: uci[1].toLowerCase(), to: uci[2].toLowerCase(), promotion: uci[3] && uci[3].toLowerCase() }) || this._resolveSan(s, legal);
        }
        return this._resolveSan(s, legal);
      }
      if (!move || !move.from || !move.to) return null;
      const from = sqIndex(move.from), to = sqIndex(move.to);
      const promo = (move.promotion || 'q').toLowerCase();
      for (const m of legal) {
        if (m.from !== from || m.to !== to) continue;
        if (m.promo && typeOf(m.promo) !== promo) continue;
        return { m, legal };
      }
      return null;
    }

    _resolveSan(s, legal) {
      const clean = x => x.replace(/[+#!?]+$/g, '').replace(/0/g, 'O').replace(/=/g, '');
      const target = clean(s);
      for (const m of legal) {
        if (clean(this._san(m, legal)) === target) return { m, legal };
      }
      // lenient: allow "e8Q" style / lowercase piece letters
      for (const m of legal) {
        const san = clean(this._san(m, legal));
        if (san.toLowerCase() === target.toLowerCase()) return { m, legal };
      }
      return null;
    }

    /** make a move; returns the verbose move or null if illegal */
    move(move) {
      const r = this._resolve(move);
      if (!r) return null;
      const san = this._san(r.m, r.legal);
      const pub = this._toPublic(r.m, san);
      pub.before = this.fen();
      this._make(r.m);
      pub.after = this.fen();
      this._hist.push(pub);
      this._bumpPos(1);
      return pub;
    }

    undo() {
      if (!this._hist.length) return null;
      this._bumpPos(-1);
      this._unmake();
      return this._hist.pop();
    }

    history(opts) {
      if (opts && opts.verbose) return this._hist.slice();
      return this._hist.map(m => m.san);
    }

    /* -------------------------------------------------------- game state */

    isCheck() { return this.inCheck(); }
    isCheckmate() { return this.inCheck() && this.legalMovesRaw().length === 0; }
    isStalemate() { return !this.inCheck() && this.legalMovesRaw().length === 0; }
    isFiftyMoves() { return this.half >= 100; }
    isThreefold() { return (this._pos.get(this._posKey()) || 0) >= 3; }

    isInsufficientMaterial() {
      const pieces = { w: [], b: [] };
      for (let s = 0; s < 128; s++) {
        if (s & 0x88) { s += 7; continue; }
        const p = this.board[s];
        if (!p) continue;
        const t = typeOf(p);
        if (t === 'k') continue;
        if (t === 'p' || t === 'r' || t === 'q') return false;
        pieces[colorOf(p)].push({ t, light: isSquareLight(s) });
      }
      const w = pieces.w, b = pieces.b;
      if (w.length + b.length === 0) return true;
      if (w.length + b.length === 1) return true; // K+minor vs K
      // only bishops, all on the same colour
      const all = w.concat(b);
      if (all.every(x => x.t === 'b')) {
        const l = all[0].light;
        if (all.every(x => x.light === l)) return true;
      }
      return false;
    }

    isDraw() {
      return this.isStalemate() || this.isFiftyMoves() || this.isThreefold() || this.isInsufficientMaterial();
    }

    isGameOver() { return this.isCheckmate() || this.isDraw(); }

    /** {over, result:'1-0'|'0-1'|'1/2-1/2', reason, winner} */
    gameStatus() {
      const noMoves = this.legalMovesRaw().length === 0;
      if (noMoves && this.inCheck()) {
        const winner = this.turn === 'w' ? 'b' : 'w';
        return { over: true, result: winner === 'w' ? '1-0' : '0-1', reason: 'checkmate', winner };
      }
      if (noMoves) return { over: true, result: '1/2-1/2', reason: 'stalemate', winner: null };
      if (this.isInsufficientMaterial()) return { over: true, result: '1/2-1/2', reason: 'insufficient material', winner: null };
      if (this.isThreefold()) return { over: true, result: '1/2-1/2', reason: 'threefold repetition', winner: null };
      if (this.isFiftyMoves()) return { over: true, result: '1/2-1/2', reason: '50-move rule', winner: null };
      return { over: false };
    }

    /** true if `color` has enough material to ever checkmate (used for timeout vs insufficient material) */
    canMate(color) {
      let minors = 0, bishopsLight = 0, bishopsDark = 0, knights = 0;
      for (let s = 0; s < 128; s++) {
        if (s & 0x88) { s += 7; continue; }
        const p = this.board[s];
        if (!p || colorOf(p) !== color) continue;
        const t = typeOf(p);
        if (t === 'p' || t === 'r' || t === 'q') return true;
        if (t === 'n') { knights++; minors++; }
        if (t === 'b') { minors++; if (isSquareLight(s)) bishopsLight++; else bishopsDark++; }
      }
      if (minors >= 2 && !(knights === 0 && (bishopsLight === 0 || bishopsDark === 0))) return true;
      if (knights >= 2) return true;
      return false;
    }

    /* -------------------------------------------------------------- PGN */

    pgn(headers) {
      headers = Object.assign({ Event: 'Casual game', Site: 'Gambit', Date: new Date().toISOString().slice(0, 10).replace(/-/g, '.'), White: '?', Black: '?', Result: '*' }, headers || {});
      if (this.startFen && this.startFen !== START_FEN) { headers.SetUp = '1'; headers.FEN = this.startFen; }
      let out = Object.entries(headers).map(([k, v]) => `[${k} "${String(v).replace(/"/g, "'")}"]`).join('\n') + '\n\n';
      const startTurn = this.startFen ? this.startFen.split(' ')[1] : 'w';
      let num = this.startFen ? parseInt(this.startFen.split(' ')[5], 10) || 1 : 1;
      const parts = [];
      this._hist.forEach((m, i) => {
        const white = (i === 0 ? startTurn === 'w' : m.color === 'w');
        if (i === 0 && !white) parts.push(num + '...');
        if (white) parts.push(num + '.');
        parts.push(m.san);
        if (!white) num++;
      });
      parts.push(headers.Result);
      // wrap at ~80 chars
      let line = '', body = '';
      for (const p of parts) {
        if ((line + ' ' + p).length > 80) { body += line.trim() + '\n'; line = ''; }
        line += ' ' + p;
      }
      body += line.trim();
      return out + body + '\n';
    }

    /** load a PGN; returns headers object. Throws on illegal move. */
    loadPgn(pgn) {
      const headers = {};
      pgn.replace(/\[(\w+)\s+"([^"]*)"\]/g, (_, k, v) => { headers[k] = v; return ''; });
      let body = pgn.replace(/\[[^\]]*\]/g, ' ')
        .replace(/\{[^}]*\}/g, ' ')
        .replace(/;[^\n]*/g, ' ');
      // strip variations (nested parentheses)
      let prev;
      do { prev = body; body = body.replace(/\([^()]*\)/g, ' '); } while (body !== prev);
      body = body.replace(/\$\d+/g, ' ').replace(/\d+\.(\.\.)?/g, ' ');
      this.load(headers.FEN || START_FEN);
      for (const tok of body.split(/\s+/)) {
        if (!tok || /^(1-0|0-1|1\/2-1\/2|\*)$/.test(tok)) continue;
        if (!this.move(tok)) throw new Error('Illegal move in PGN: ' + tok);
      }
      return headers;
    }

    perft(depth) {
      if (depth === 0) return 1;
      let n = 0;
      for (const m of this.legalMovesRaw()) {
        this._make(m);
        n += depth === 1 ? 1 : this.perft(depth - 1);
        this._unmake();
      }
      return n;
    }
  }

  Chess.START_FEN = START_FEN;
  Chess.sqName = sqName;
  Chess.sqIndex = sqIndex;
  Chess.FLAGS = { F_NORMAL, F_DOUBLE, F_EP, F_CASTLE_K, F_CASTLE_Q };

  if (typeof module !== 'undefined' && module.exports) module.exports = Chess;
  else root.Chess = Chess;
})(typeof self !== 'undefined' ? self : this);
