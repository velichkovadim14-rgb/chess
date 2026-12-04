/* Gambit — main application: routing, game modes, online client, analysis & game review. */
(function () {
  'use strict';
  const { $, $$, h, esc, store, fmtClock, toast, modal, copyText, download, settings, saveSettings, applySettings, THEMES } = window.UI;
  const Sound = window.Sound, Engines = window.Engines;

  applySettings();
  document.addEventListener('pointerdown', () => Sound.unlock(), { once: true });

  /* ===================================================================
   * Shared game state
   * =================================================================== */

  const G = {
    mode: null,         // 'bot' | 'online' | 'local' | 'analysis' | 'watch' | 'bot-setup' | 'local-setup' | 'lobby'
    chess: new Chess(),
    myColor: null,      // 'w' | 'b' | 'both' | null
    viewPly: null,      // null = following the live position
    players: { w: {}, b: {} },
    over: null,         // { result, reason, winner }
    token: 0,           // bumped on every new game to cancel async work
    clock: null,        // { w, b, inc, running, turn, stamp }
    bot: null, assisted: true, thinking: false, hintsUsed: 0,
    online: null,       // online game info
    local: null,
    review: null,
    premove: null,
    evalOn: false,
    archived: false,
    tc: null
  };

  const board = new window.Board($('#board'), {
    settings: () => settings,
    getDests: (sq) => getDests(sq),
    onMove: (from, to, promo) => userMove(from, to, promo),
    onPremove: (from, to, promo) => { G.premove = { from, to, promotion: promo }; Sound.play('premove'); },
    onPremoveCancel: () => { G.premove = null; },
    onIllegal: () => Sound.play('illegal')
  });

  /* ------------------------------------------------------------ helpers */

  function hist() { return G.chess.history({ verbose: true }); }
  function plyCount() { return G.chess.history().length; }
  function curPly() { return G.viewPly === null ? plyCount() : G.viewPly; }
  function isLive() { return G.viewPly === null || G.viewPly === plyCount(); }
  function fenAt(ply) {
    const hs = hist();
    if (ply === 0) return G.chess.startFen;
    return hs[ply - 1].after;
  }
  function other(c) { return c === 'w' ? 'b' : 'w'; }
  function kingSquareInCheck(fen) {
    const c = new Chess(fen);
    if (!c.inCheck()) return null;
    return Chess.sqName(c.kings[c.turn]);
  }
  function viewChess() {
    if (isLive()) return G.chess;
    return new Chess(fenAt(curPly()));
  }

  function getDests(sq) {
    const c = (G.mode === 'analysis' && !isLive()) ? viewChess() : G.chess;
    return c.moves({ square: sq, verbose: true }).map(m => ({ to: m.to, promotion: m.promotion }));
  }

  function movableState() {
    if (G.over && G.mode !== 'analysis') return { movable: null, premovable: null };
    const turn = isLive() ? G.chess.turn : viewChess().turn;
    switch (G.mode) {
      case 'analysis': return { movable: 'both', premovable: null };
      case 'local': return { movable: isLive() ? 'both' : null, premovable: null };
      case 'bot':
        if (!isLive()) return { movable: null, premovable: null };
        return { movable: G.myColor, premovable: settings.premoves ? G.myColor : null, turn };
      case 'online':
        if (!isLive()) return { movable: null, premovable: null };
        return { movable: G.myColor, premovable: settings.premoves ? G.myColor : null };
      default: return { movable: null, premovable: null };
    }
  }

  /* ===================================================================
   * Rendering
   * =================================================================== */

  function render(opts) {
    opts = opts || {};
    const ply = curPly();
    const fen = fenAt(ply);
    const hs = hist();
    const last = ply > 0 ? hs[ply - 1] : null;
    const ms = movableState();
    board.set({
      fen,
      animate: opts.animate !== false,
      lastMove: last && settings.highlightLast ? [last.from, last.to] : null,
      check: kingSquareInCheck(fen),
      movable: ms.movable,
      premovable: ms.premovable,
      turn: fen.split(' ')[1]
    });
    renderBars();
    renderMoveList();
    renderReviewMarks();
    updateEval();
    if (typeof renderControls === 'function') renderControls();
  }

  /* ----------------------------------------------------- player bars */

  const PIECE_VAL = { p: 1, n: 3, b: 3, r: 5, q: 9 };

  function materialInfo(fen) {
    const counts = { w: { p: 0, n: 0, b: 0, r: 0, q: 0 }, b: { p: 0, n: 0, b: 0, r: 0, q: 0 } };
    for (const ch of fen.split(' ')[0]) {
      if (!/[pnbrqPNBRQ]/.test(ch)) continue;
      const c = ch === ch.toUpperCase() ? 'w' : 'b';
      counts[c][ch.toLowerCase()]++;
    }
    const start = { p: 8, n: 2, b: 2, r: 2, q: 1 };
    const captured = { w: [], b: [] }; // pieces captured BY colour
    let mat = { w: 0, b: 0 };
    for (const c of ['w', 'b']) {
      for (const t of ['p', 'n', 'b', 'r', 'q']) {
        mat[c] += counts[c][t] * PIECE_VAL[t];
        const missing = Math.max(0, start[t] - counts[c][t]);
        for (let i = 0; i < missing; i++) captured[other(c)].push(other(c) === 'w' ? 'b' + t.toUpperCase() : 'w' + t.toUpperCase());
      }
    }
    return { captured, diff: mat.w - mat.b };
  }

  function avatarEl(p) {
    if (p.avatar) return h('div', { class: 'avatar', style: { background: p.avatarColor || '#555' } }, p.avatar);
    const initial = (p.name || '?').trim()[0] || '?';
    let hash = 0; for (const ch of p.name || '') hash = (hash * 31 + ch.charCodeAt(0)) | 0;
    const hue = Math.abs(hash) % 360;
    return h('div', { class: 'avatar letter', style: { background: `hsl(${hue} 45% 45%)` } }, initial.toUpperCase());
  }

  function renderBars() {
    const bottom = board.orientation, top = other(bottom);
    const fen = fenAt(curPly());
    const mi = materialInfo(fen);
    for (const [elId, color] of [['#bar-top', top], ['#bar-bottom', bottom]]) {
      const p = G.players[color] || {};
      const el = $(elId);
      el.innerHTML = '';
      el.dataset.color = color;
      const caps = mi.captured[color];
      const order = { P: 0, N: 1, B: 2, R: 3, Q: 4 };
      caps.sort((a, b) => order[a[1]] - order[b[1]]);
      const capEl = h('div', { class: 'pb-captured' });
      let lastT = null, group = null;
      for (const c of caps) {
        if (c[1] !== lastT) { group = h('span', { class: 'cap-group' }); capEl.appendChild(group); lastT = c[1]; }
        group.appendChild(h('span', { class: 'cap piece-img ' + c }));
      }
      const adv = color === 'w' ? mi.diff : -mi.diff;
      if (adv > 0) capEl.appendChild(h('span', { class: 'adv' }, '+' + adv));
      const status = p.online === false ? h('span', { class: 'pb-status off', title: 'Disconnected' }) : p.online === true ? h('span', { class: 'pb-status on', title: 'Online' }) : null;
      const left = h('div', { class: 'pb-left' },
        avatarEl(p),
        h('div', { class: 'pb-info' },
          h('div', { class: 'pb-name' }, h('span', { class: 'pb-n' }, p.name || (color === 'w' ? 'White' : 'Black')),
            p.rating ? h('span', { class: 'pb-rating' }, `(${p.rating})`) : null,
            p.title ? h('span', { class: 'pb-title' }, p.title) : null, status,
            (G.thinking && G.mode === 'bot' && color !== G.myColor) ? h('span', { class: 'thinking' }, h('i'), h('i'), h('i')) : null),
          capEl));
      el.appendChild(left);
      if (G.clock) {
        const turn = G.chess.turn;
        const clk = h('div', { class: 'clock' + (G.clock.running && turn === color && !G.over ? ' active' : '') + (color === 'w' ? ' white' : ' black'), id: 'clock-' + color }, fmtClock(clockRemaining(color)));
        el.appendChild(clk);
      }
    }
  }

  /* ----------------------------------------------------------- clocks */

  function clockRemaining(color) {
    const c = G.clock;
    if (!c) return null;
    if (c.running && c.turn === color && !G.over) return Math.max(0, c[color] - (performance.now() - c.stamp));
    return c[color];
  }

  function clockSwitch(mover) {
    // called after `mover` completed a move (local / bot games)
    const c = G.clock;
    if (!c) return;
    const now = performance.now();
    if (c.running) {
      c[mover] = Math.max(0, c[mover] - (now - c.stamp)) + c.inc;
    }
    c.turn = other(mover);
    c.stamp = now;
    if (plyCount() >= 1) c.running = true;
  }

  let lowTimeWarned = false;
  setInterval(() => {
    if (!G.clock) return;
    for (const color of ['w', 'b']) {
      const el = $('#clock-' + color);
      const ms = clockRemaining(color);
      if (el) {
        el.textContent = fmtClock(ms);
        el.classList.toggle('low', ms < 20000 && ms < G.clock.initial * 0.2 + 1);
        el.classList.toggle('active', !!(G.clock.running && G.clock.turn === color && !G.over));
      }
    }
    if (G.over || !G.clock.running) return;
    const turn = G.clock.turn;
    const left = clockRemaining(turn);
    const mine = G.myColor === turn || G.myColor === 'both';
    if (mine && left < 10000 && G.clock.initial >= 60000 && !lowTimeWarned) { lowTimeWarned = true; Sound.play('lowtime'); }
    if (left <= 0 && (G.mode === 'local' || G.mode === 'bot')) {
      G.clock[turn] = 0;
      const winner = other(turn);
      if (!G.chess.canMate(winner)) finishGame({ result: '1/2-1/2', reason: 'timeout vs insufficient material', winner: null });
      else finishGame({ result: winner === 'w' ? '1-0' : '0-1', reason: 'timeout', winner });
    }
  }, 100);

  function makeClock(tc) {
    if (!tc) return null;
    const m = /^(\d+)\+(\d+)$/.exec(tc);
    if (!m) return null;
    const base = +m[1] * 60000, inc = +m[2] * 1000;
    return { w: base, b: base, inc, running: false, turn: 'w', stamp: performance.now(), initial: base };
  }

  /* -------------------------------------------------------- move list */

  const CLASS_INFO = {
    brilliant: { sym: '!!', label: 'Brilliant', color: '#26c2a3' },
    best: { sym: '★', label: 'Best', color: '#81b64c' },
    excellent: { sym: '!', label: 'Excellent', color: '#81b64c' },
    good: { sym: '✓', label: 'Good', color: '#77915f' },
    book: { sym: '📖', label: 'Book', color: '#a88865' },
    inaccuracy: { sym: '?!', label: 'Inaccuracy', color: '#f7c631' },
    mistake: { sym: '?', label: 'Mistake', color: '#ffa459' },
    miss: { sym: '✗', label: 'Miss', color: '#ff7769' },
    blunder: { sym: '??', label: 'Blunder', color: '#fa412d' }
  };

  function renderMoveList() {
    const list = $('#move-list');
    if (!list) return;
    const hs = hist();
    const startBlack = G.chess.startFen.split(' ')[1] === 'b';
    let num = parseInt(G.chess.startFen.split(' ')[5], 10) || 1;
    list.innerHTML = '';
    const cur = curPly();
    let row = null;
    const pieceGlyph = { n: 'N', b: 'B', r: 'R', q: 'Q', k: 'K' };
    hs.forEach((m, i) => {
      const white = m.color === 'w';
      if (white || i === 0) {
        row = h('div', { class: 'ml-row' }, h('span', { class: 'ml-num' }, num + '.'));
        list.appendChild(row);
        if (!white) row.appendChild(h('span', { class: 'ml-move empty' }, '…'));
      }
      const cls = G.review && G.review.classes[i];
      const info = cls && CLASS_INFO[cls];
      const san = m.san;
      const glyph = pieceGlyph[m.piece] && /^[NBRQK]/.test(san) ? h('span', { class: 'ml-fig piece-img w' + pieceGlyph[m.piece] }) : null;
      const cell = h('span', { class: 'ml-move' + (i + 1 === cur ? ' current' : ''), 'data-ply': i + 1 },
        glyph, glyph ? san.slice(1) : san,
        info && cls !== 'good' && cls !== 'excellent' ? h('span', { class: 'ml-cls', style: { background: info.color }, title: info.label }, info.sym) : null);
      cell.addEventListener('click', () => gotoPly(i + 1));
      row.appendChild(cell);
      if (!white) num++;
    });
    void startBlack;
    const curEl = list.querySelector('.current');
    if (curEl) {
      const top = curEl.offsetTop - list.offsetTop;
      if (top < list.scrollTop || top > list.scrollTop + list.clientHeight - 30) list.scrollTop = top - list.clientHeight / 2;
    } else if (isLive()) list.scrollTop = list.scrollHeight;
  }

  function gotoPly(p) {
    const n = plyCount();
    p = Math.max(0, Math.min(n, p));
    G.viewPly = p === n ? null : p;
    board.clearPremove(); G.premove = null;
    render();
    const mv = p > 0 ? hist()[p - 1] : null;
    if (mv) Sound.forMove(mv, new Chess(mv.after));
  }

  document.addEventListener('keydown', (e) => {
    if (e.target.matches('input, textarea, select')) return;
    if (!$('#view-play').classList.contains('active')) return;
    if (e.key === 'ArrowLeft') { gotoPly(curPly() - 1); e.preventDefault(); }
    else if (e.key === 'ArrowRight') { gotoPly(curPly() + 1); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { gotoPly(0); e.preventDefault(); }
    else if (e.key === 'ArrowDown') { gotoPly(plyCount()); e.preventDefault(); }
    else if (e.key === 'f' && !e.ctrlKey && !e.metaKey) { flipBoard(); }
  });

  function flipBoard() { board.flip(); renderBars(); updateEvalBar(); }

  /* ===================================================================
   * Making moves
   * =================================================================== */

  function userMove(from, to, promotion) {
    if (G.mode === 'analysis' && !isLive()) {
      // branch: drop the moves after the viewed position
      const keep = curPly();
      if (G.review) G.review = null;
      while (plyCount() > keep) G.chess.undo();
      G.viewPly = null;
    }
    if (!isLive()) return false;
    const mover = G.chess.turn;
    if (G.mode === 'bot' && (mover !== G.myColor || G.thinking)) return false;
    if (G.mode === 'online' && (mover !== G.myColor || G.over)) return false;
    const mv = G.chess.move({ from, to, promotion });
    if (!mv) { Sound.play('illegal'); return false; }
    G.viewPly = null;
    board.clearUserDrawings();
    board.setEngineArrows([]);
    afterMove(mv, 'user');
    return true;
  }

  function afterMove(mv, by) {
    const mover = mv.color;
    Sound.forMove(mv, G.chess);
    if (G.mode === 'local' || G.mode === 'bot') clockSwitch(mover);
    if (G.mode === 'online' && by === 'user') {
      Net.send('move', { gameId: G.online.gameId, uci: mv.uci });
      // keep our copy of the server state in sync
      if (Online.game && Online.game.id === G.online.gameId) Online.game.moves.push(mv.uci);
    }
    if (G.mode !== 'online' && G.mode !== 'watch' && G.mode !== 'analysis') {
      const st = G.chess.gameStatus();
      if (st.over) { render(); finishGame(st); return; }
    }
    if (G.mode === 'local' && G.local.autoFlip) {
      setTimeout(() => { if (G.mode === 'local' && !G.over) { board.setOrientation(G.chess.turn); renderBars(); } }, 350);
    }
    if (G.mode === 'bot') {
      saveBotGame();
      if (by === 'bot') {
        if (mv.captured && (mv.captured === 'q' || mv.captured === 'r') && Math.random() < 0.6) botSay('capture');
      }
      if (G.chess.turn !== G.myColor) scheduleBotMove();
    }
    render();
    if (by !== 'user') tryPremove();
  }

  function tryPremove() {
    const pm = G.premove;
    if (!pm) return;
    G.premove = null;
    board.clearPremove();
    if (G.chess.turn !== G.myColor || G.over) return;
    setTimeout(() => {
      if (G.chess.turn !== G.myColor || G.over) return;
      const ok = userMove(pm.from, pm.to, pm.promotion || 'q');
      if (!ok) render();
    }, 30);
  }

  /* ===================================================================
   * Game lifecycle
   * =================================================================== */

  function resetGame(mode, fen) {
    G.token++;
    stopEngineWork();
    G.mode = mode;
    G.chess = new Chess(fen);
    G.viewPly = null;
    G.over = null;
    G.review = null;
    G.premove = null;
    G.thinking = false;
    G.hintsUsed = 0;
    G.clock = null;
    G.archived = false;
    G.online = null;
    G.local = null;
    G.tc = null;
    lowTimeWarned = false;
    clearInterval(seekTimer);
    board.clearPremove();
    board.clearUserDrawings();
    board.setEngineArrows([]);
    board.setAnnotations({});
    board.cancelPromotion();
  }

  function finishGame(over) {
    if (G.over) return;
    G.over = over;
    G.thinking = false;
    if (G.clock && G.clock.running) {
      const t = G.clock.turn;
      G.clock[t] = clockRemaining(t);
      G.clock.running = false;
    }
    G.premove = null; board.clearPremove();
    if (G.mode === 'bot') {
      store.del('botgame');
      const botColor = other(G.myColor);
      if (over.winner === botColor) botSay('win'); else if (over.winner === G.myColor) botSay('lose');
    }
    if (G.mode === 'local') store.del('localgame');
    const mine = G.myColor === 'w' || G.myColor === 'b';
    if (mine && over.winner === G.myColor) Sound.play('win'); else Sound.play('end');
    archiveGame();
    render();
    if (over.reason !== 'aborted' || G.mode === 'online') setTimeout(() => showResult(over), 450);
  }

  function resultText(over) {
    const mine = G.myColor === 'w' || G.myColor === 'b';
    if (over.reason === 'aborted') return { title: 'Game aborted', cls: 'draw' };
    if (!over.winner) return { title: 'Draw', cls: 'draw' };
    if (mine && G.mode !== 'local') return over.winner === G.myColor ? { title: 'You won!', cls: 'win' } : { title: 'You lost', cls: 'loss' };
    return { title: (over.winner === 'w' ? 'White' : 'Black') + ' won', cls: 'win' };
  }

  function reasonText(over) {
    const r = over.reason;
    if (!over.winner) return r === 'agreement' ? 'by agreement' : r === 'aborted' ? '' : 'by ' + r;
    const loser = G.players[other(over.winner)].name || (over.winner === 'w' ? 'Black' : 'White');
    if (r === 'checkmate') return 'by checkmate';
    if (r === 'resignation') return `${loser} resigned`;
    if (r === 'timeout') return `${loser} ran out of time`;
    if (r === 'abandonment') return `${loser} left the game`;
    return 'by ' + r;
  }

  function showResult(over) {
    if (!G.over || G.over !== over) return;
    const rt = resultText(over);
    const rd = G.online && G.online.ratingDiff;
    const playerBlock = (c) => {
      const p = G.players[c];
      let diff = null;
      if (rd) {
        const d = rd[c];
        diff = h('span', { class: 'rd ' + (d > 0 ? 'up' : d < 0 ? 'down' : '') }, (d > 0 ? '+' : '') + d);
      }
      return h('div', { class: 'res-player' + (over.winner === c ? ' winner' : '') }, avatarEl(p), h('div', { class: 'res-name' }, p.name || c), h('div', { class: 'res-rating' }, p.rating ? (rd ? (c === 'w' ? rd.newW : rd.newB) : p.rating) : '', diff));
    };
    const buttons = h('div', { class: 'res-buttons' });
    let m;
    const btn = (label, cls, fn) => buttons.appendChild(h('button', { class: 'btn ' + cls, onclick: () => { m.close(); fn(); } }, label));
    if (plyCount() >= 2) btn('⚡ Game Review', 'primary big', () => startReview());
    if (G.mode === 'online') {
      btn('Rematch', '', () => Net.send('rematch', { gameId: G.online.gameId }));
      btn('New ' + (G.online.tc || '') + ' game', '', () => { leaveOnlineGame(); Online.seek(G.online.tc); });
    } else if (G.mode === 'bot') {
      btn('Rematch', '', () => startBotGame(G.bot.id, G.myColor === 'w' ? 'b' : 'w', G.assisted, G.tc));
      btn('New bot', '', () => { store.del('botgame'); showBotSetup(); });
    } else if (G.mode === 'local') {
      btn('Play again', '', () => startLocalGame(G.local.opts));
    }
    m = modal(h('div', { class: 'result ' + rt.cls },
      h('div', { class: 'res-title' }, rt.title),
      h('div', { class: 'res-reason' }, reasonText(over)),
      h('div', { class: 'res-players' }, playerBlock('w'), h('div', { class: 'res-vs' }, over.result === '*' ? '–' : over.result.replace('1/2', '½').replace('1/2', '½')), playerBlock('b')),
      buttons), { cls: 'result-modal' });
  }

  /* ---------------------------------------------------------- archive */

  function archiveGame() {
    if (G.archived || G.mode === 'analysis' || G.mode === 'watch') return;
    if (plyCount() < 2 || (G.over && G.over.reason === 'aborted')) return;
    G.archived = true;
    const list = store.get('archive', []);
    const over = G.over;
    const headers = {
      Event: G.mode === 'online' ? `${G.online.rated ? 'Rated' : 'Casual'} ${G.online.category || ''} game` : G.mode === 'bot' ? 'vs Bot' : 'Pass & Play',
      White: G.players.w.name || 'White', Black: G.players.b.name || 'Black',
      Result: over.result, Termination: over.reason
    };
    if (G.players.w.rating) headers.WhiteElo = G.players.w.rating;
    if (G.players.b.rating) headers.BlackElo = G.players.b.rating;
    if (G.tc) headers.TimeControl = G.tc;
    list.unshift({
      id: Date.now().toString(36), date: Date.now(), mode: G.mode,
      white: { name: G.players.w.name, rating: G.players.w.rating }, black: { name: G.players.b.name, rating: G.players.b.rating },
      myColor: G.myColor, result: over.result, reason: over.reason, winner: over.winner, tc: G.tc,
      pgn: G.chess.pgn(headers), moves: plyCount()
    });
    store.set('archive', list.slice(0, 200));
  }

  /* ===================================================================
   * Bot games
   * =================================================================== */

  function botPlayer(bot) { return { name: bot.name, rating: bot.rating, avatar: bot.avatar, avatarColor: bot.color, title: 'BOT' }; }
  function mePlayer() { return { name: Net.player ? Net.player.name : (store.get('name', '') || 'You'), rating: null }; }

  function startBotGame(botId, color, assisted, tc, resume) {
    const bot = Engines.bot(botId);
    if (color === 'random') color = Math.random() < 0.5 ? 'w' : 'b';
    resetGame('bot');
    G.bot = bot;
    G.botLine = null;
    G.myColor = color;
    G.assisted = assisted !== false;
    G.tc = tc || null;
    G.clock = makeClock(G.tc);
    G.players[color] = mePlayer();
    G.players[other(color)] = botPlayer(bot);
    G.evalOn = settings.evalBarBots && G.assisted;
    if (resume && resume.pgn) {
      try { G.chess.loadPgn(resume.pgn); } catch (e) { G.chess = new Chess(); }
      if (resume.clock && G.clock) Object.assign(G.clock, resume.clock, { running: false, stamp: performance.now() });
      G.hintsUsed = resume.hintsUsed || 0;
    }
    board.setOrientation(color);
    showGamePanel();
    if (!resume) { Sound.play('start'); botSay('hello'); }
    if (Engines.bot(botId).engine === 'stockfish') Engines.play().newGame();
    if (!resume) saveBotGame();
    if (G.clock && plyCount() >= 1) { G.clock.running = true; G.clock.turn = G.chess.turn; G.clock.stamp = performance.now(); }
    render({ animate: false });
    const st = G.chess.gameStatus();
    if (st.over) finishGame(st);
    else if (G.chess.turn !== G.myColor) scheduleBotMove();
  }

  function saveBotGame() {
    if (G.mode !== 'bot' || G.over) return;
    store.set('botgame', {
      botId: G.bot.id, color: G.myColor, assisted: G.assisted, tc: G.tc, pgn: G.chess.pgn(),
      clock: G.clock ? { w: clockRemaining('w'), b: clockRemaining('b'), inc: G.clock.inc, initial: G.clock.initial } : null,
      hintsUsed: G.hintsUsed
    });
  }

  function scheduleBotMove() {
    if (G.over || G.mode !== 'bot') return;
    const token = G.token;
    const fen = G.chess.fen();
    const ply = plyCount();
    G.thinking = true;
    renderBars();
    Engines.botMove(G.bot, fen).then((uci) => {
      if (token !== G.token || G.mode !== 'bot' || G.over || plyCount() !== ply) return;
      G.thinking = false;
      if (!uci) { render(); return; }
      const mv = G.chess.move(uci);
      if (!mv) { console.warn('bot made illegal move', uci); render(); return; }
      afterMove(mv, 'bot');
    });
  }

  let botBubbleTimer = null;
  function botSay(kind) {
    if (!G.bot) return;
    const lines = G.bot.lines[kind];
    if (!lines || !lines.length) return;
    const text = lines[Math.floor(Math.random() * lines.length)];
    G.botLine = text;
    const el = $('#bot-bubble');
    if (el) { el.textContent = text; el.parentElement.classList.add('show'); }
    clearTimeout(botBubbleTimer);
  }

  function takeback() {
    if (G.mode !== 'bot' || G.over || !G.assisted) return;
    if (plyCount() === 0) return;
    G.token++; // cancel thinking
    G.thinking = false;
    Engines.play().stop();
    G.chess.undo();
    if (G.chess.turn !== G.myColor && plyCount() > 0) G.chess.undo();
    G.viewPly = null;
    G.premove = null; board.clearPremove();
    board.setEngineArrows([]);
    saveBotGame();
    render();
    if (G.chess.turn !== G.myColor) scheduleBotMove();
  }

  async function showHint() {
    if (G.over || !isLive()) return;
    const fen = G.chess.fen();
    const token = G.token, ply = plyCount();
    const btn = $('#btn-hint'); if (btn) btn.disabled = true;
    try {
      let uci;
      try {
        const sf = Engines.analysis();
        await sf.ready;
        sf.stop();
        uci = (await sf.search(fen, { depth: 16, movetime: 1500 })).bestmove;
      } catch (e) {
        uci = (await Engines.builtin().think({ fen, depth: 4, timeMs: 1500 })).uci;
      }
      if (token !== G.token || ply !== plyCount() || !uci) return;
      G.hintsUsed++;
      board.setEngineArrows([{ from: uci.slice(0, 2), to: uci.slice(2, 4), color: 'best' }]);
      saveBotGame();
    } finally { if (btn) btn.disabled = false; }
  }

  /* ===================================================================
   * Pass & play
   * =================================================================== */

  function startLocalGame(opts, resume) {
    resetGame('local');
    G.local = { autoFlip: !!opts.autoFlip, opts };
    G.myColor = 'both';
    G.tc = opts.tc || null;
    G.clock = makeClock(G.tc);
    G.players = { w: { name: opts.white || 'White' }, b: { name: opts.black || 'Black' } };
    if (resume && resume.pgn) { try { G.chess.loadPgn(resume.pgn); } catch (e) { /* new game */ } }
    board.setOrientation(G.local.autoFlip ? G.chess.turn : 'w');
    showGamePanel();
    if (!resume) Sound.play('start');
    render({ animate: false });
  }

  window.addEventListener('beforeunload', () => {
    if (G.mode === 'local' && !G.over && plyCount()) store.set('localgame', { opts: G.local.opts, pgn: G.chess.pgn() });
    if (G.mode === 'bot') saveBotGame();
  });

  /* ===================================================================
   * Engine: eval bar & analysis lines
   * =================================================================== */

  let evalGen = 0;
  let lastEvalFen = null;
  let evalScore = null; // white POV {cp|mate}

  function evalWanted() {
    if (G.mode === 'analysis') return G.analysisEngine !== false;
    if (G.mode === 'bot') return G.evalOn && (G.assisted || G.over);
    if ((G.mode === 'local' || G.mode === 'online') && G.over) return G.evalOn;
    return false;
  }

  function stopEngineWork() {
    evalGen++;
    lastEvalFen = null;
    if (Engines && window.Worker) { try { if (sfAnalysisStarted) Engines.analysis().stop(); } catch (e) { /* ignore */ } }
  }
  let sfAnalysisStarted = false;

  function scoreToWhite(score, fen) {
    const flip = fen.split(' ')[1] === 'b' ? -1 : 1;
    if (score.mate !== undefined) return { mate: score.mate * flip };
    return { cp: score.cp * flip };
  }
  function scoreText(s) {
    if (!s) return '';
    if (s.result) return s.result.replace('1/2-1/2', '½-½');
    if (s.mate !== undefined) return (s.mate > 0 ? '' : '-') + 'M' + Math.abs(s.mate);
    const v = s.cp / 100;
    return (v > 0 ? '+' : '') + v.toFixed(Math.abs(v) >= 10 ? 0 : 1);
  }
  function winPct(s) {
    // white's winning chances from a white-POV score
    if (!s) return 50;
    if (s.mate !== undefined) return s.mate > 0 ? 100 : s.mate < 0 ? 0 : 50;
    return 50 + 50 * (2 / (1 + Math.exp(-0.00368208 * s.cp)) - 1);
  }

  function updateEvalBar() {
    const bar = $('#eval-bar');
    const on = evalWanted();
    bar.classList.toggle('hidden', !on);
    if (!on) return;
    bar.classList.toggle('flipped', board.orientation === 'b');
    const fill = $('#eval-fill'), text = $('#eval-text');
    let pct = winPct(evalScore);
    fill.style.height = pct + '%';
    text.textContent = scoreText(evalScore).replace('+', '');
    text.classList.toggle('dark', pct < 50);
  }

  function updateEval() {
    if (!evalWanted()) { $('#eval-bar').classList.add('hidden'); return; }
    const fen = fenAt(curPly());
    updateEvalBar();
    if (fen === lastEvalFen) return;
    lastEvalFen = fen;
    const gen = ++evalGen;
    const c = new Chess(fen);
    const st = c.gameStatus();
    if (st.over) {
      evalScore = { cp: st.winner === 'w' ? 10000 : st.winner === 'b' ? -10000 : 0, result: st.result };
      updateEvalBar();
      renderEngineLines([]);
      return;
    }
    // if game review already has this position, show it immediately
    if (G.review && G.review.evals[curPly()]) { evalScore = G.review.evals[curPly()]; updateEvalBar(); }
    // don't compete with a running game review for the engine
    if (G.review && !G.review.done) { lastEvalFen = null; return; }
    let sf;
    try { sf = Engines.analysis(); sfAnalysisStarted = true; } catch (e) { return; }
    sf.stop();
    const multipv = G.mode === 'analysis' ? 3 : 1;
    const depth = G.mode === 'analysis' ? 22 : 16;
    sf.search(fen, {
      depth, multipv,
      onInfo: (info, lines) => {
        if (gen !== evalGen) return;
        if (info.multipv === 1 || !info.multipv) { evalScore = scoreToWhite(info.score, fen); updateEvalBar(); }
        if (G.mode === 'analysis') renderEngineLines(lines.filter(Boolean), fen);
      }
    }).catch(() => {
      if (gen !== evalGen) return;
      const ev = $('#engine-lines'); if (ev) ev.innerHTML = '<div class="muted">Engine unavailable in this browser.</div>';
    });
  }

  function pvToSan(fen, pv, max) {
    const c = new Chess(fen);
    const out = [];
    let num = c.full;
    for (let i = 0; i < Math.min(pv.length, max || 12); i++) {
      const turn = c.turn;
      const m = c.move(pv[i]);
      if (!m) break;
      if (turn === 'w') out.push(num + '. ' + m.san);
      else { out.push((i === 0 ? num + '... ' : '') + m.san); num++; }
    }
    return out.join(' ');
  }

  function renderEngineLines(lines, fen) {
    const el = $('#engine-lines');
    if (!el) return;
    el.innerHTML = '';
    if (!lines.length) { el.appendChild(h('div', { class: 'muted small' }, G.over ? '' : 'Thinking…')); return; }
    const depth = lines[0].depth;
    $('#engine-depth') && ($('#engine-depth').textContent = 'depth ' + depth);
    for (const l of lines) {
      const s = scoreToWhite(l.score, fen);
      const row = h('div', { class: 'eline' },
        h('span', { class: 'escore ' + ((s.mate !== undefined ? s.mate > 0 : s.cp >= 0) ? 'pos' : 'neg') }, scoreText(s)),
        h('span', { class: 'epv' }, pvToSan(fen, l.pv, 10)));
      row.addEventListener('click', () => {
        const from = l.pv[0].slice(0, 2), to = l.pv[0].slice(2, 4), pr = l.pv[0][4];
        userMove(from, to, pr);
      });
      el.appendChild(row);
    }
    // best-move arrow
    if (G.mode === 'analysis' && G.showBestArrow !== false && lines[0] && lines[0].pv[0]) {
      const u = lines[0].pv[0];
      if (!G.review) board.setEngineArrows([{ from: u.slice(0, 2), to: u.slice(2, 4), color: 'engine' }]);
    }
  }

  /* ===================================================================
   * Game review
   * =================================================================== */

  function cpOf(s) {
    if (s.mate !== undefined) return s.mate > 0 ? 10000 - s.mate * 10 : s.mate < 0 ? -10000 - s.mate * 10 : 0;
    return s.cp;
  }

  function classify(lossPct, isBest, i, bestMoveWinPct, playedWinPct) {
    if (isBest) return 'best';
    if (lossPct < 2) return 'excellent';
    if (lossPct < 5) return 'good';
    // missing a winning shot that keeps you only "fine"
    if (bestMoveWinPct > 85 && playedWinPct > 40 && lossPct >= 20) return 'miss';
    if (lossPct < 10) return 'inaccuracy';
    if (lossPct < 20) return 'mistake';
    return 'blunder';
  }

  async function startReview() {
    const pgn = G.chess.pgn({ White: G.players.w.name || 'White', Black: G.players.b.name || 'Black', Result: G.over ? G.over.result : '*' });
    const players = JSON.parse(JSON.stringify(G.players));
    const myColor = G.myColor;
    const over = G.over;
    openAnalysis(pgn, { players, myColor, over, review: true });
  }

  async function runReview() {
    const token = G.token;
    const hs = hist();
    const fens = [G.chess.startFen].concat(hs.map(m => m.after));
    const n = fens.length;
    const evals = new Array(n), bests = new Array(n);
    G.review = { evals, bests, classes: [], losses: [], progress: 0, done: false };
    renderReviewPanel();
    let sf;
    try { sf = Engines.analysis(); sfAnalysisStarted = true; await sf.ready; }
    catch (e) { toast('Engine unavailable — review needs WebAssembly support.', 'error'); G.review = null; renderReviewPanel(); return; }
    evalGen++; sf.stop();
    for (let i = 0; i < n; i++) {
      if (token !== G.token || !G.review) return;
      const c = new Chess(fens[i]);
      const st = c.gameStatus();
      if (st.over) {
        evals[i] = st.winner ? { mate: 0, over: true, winner: st.winner } : { cp: 0 };
        if (st.winner) evals[i] = { cp: st.winner === 'w' ? 10000 : -10000 };
        bests[i] = null;
      } else {
        const r = await sf.search(fens[i], { depth: 13, movetime: 900 });
        if (token !== G.token || !G.review) return;
        const top = r.lines[0];
        evals[i] = top ? scoreToWhite(top.score, fens[i]) : { cp: 0 };
        bests[i] = r.bestmove;
      }
      G.review.progress = (i + 1) / n;
      updateReviewProgress();
    }
    // classify
    const classes = [], losses = [];
    const acc = { w: [], b: [] };
    const counts = { w: {}, b: {} };
    for (let i = 0; i < n - 1; i++) {
      const mover = new Chess(fens[i]).turn;
      const before = winPct(evals[i]), after = winPct(evals[i + 1]);
      const wpBefore = mover === 'w' ? before : 100 - before;
      const wpAfter = mover === 'w' ? after : 100 - after;
      const loss = Math.max(0, wpBefore - wpAfter);
      const isBest = bests[i] && hs[i].uci === bests[i];
      let cls = classify(loss, isBest, i, wpBefore, wpAfter);
      // opening "book" heuristic: very early, near-perfect moves
      if (i < 8 && loss < 3 && Math.abs(cpOf(evals[i + 1])) < 80) cls = 'book';
      // brilliant: best move that sacrifices material and isn't already completely winning
      if (cls === 'best' && i >= 8 && isSacrifice(fens[i], hs[i]) && wpBefore < 90 && wpAfter > 45) cls = 'brilliant';
      classes.push(cls);
      losses.push(loss);
      acc[mover].push(Math.max(0, Math.min(100, 103.1668 * Math.exp(-0.04354 * loss) - 3.1669)));
      counts[mover][cls] = (counts[mover][cls] || 0) + 1;
    }
    const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0;
    Object.assign(G.review, { classes, losses, counts, accuracy: { w: avg(acc.w), b: avg(acc.b) }, done: true });
    renderReviewPanel();
    render({ animate: false });
  }

  function isSacrifice(fen, mv) {
    // the moved piece can be captured by a cheaper piece, or a piece was left en prise, and no immediate equal recapture
    const c = new Chess(fen);
    const m = c.move(mv.uci);
    if (!m) return false;
    const val = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
    const moved = val[m.promotion || m.piece];
    const gained = m.captured ? val[m.captured] : 0;
    if (moved <= 1) return false;
    for (const r of c.moves({ verbose: true })) {
      if (r.to === m.to && r.captured && val[r.piece] < moved && moved - gained >= 2) return true;
    }
    return false;
  }

  function updateReviewProgress() {
    const p = $('#review-progress');
    if (p) p.style.width = Math.round(G.review.progress * 100) + '%';
    const t = $('#review-progress-text');
    if (t) t.textContent = `Analyzing… ${Math.round(G.review.progress * 100)}%`;
  }

  function renderReviewMarks() {
    if (!G.review || !G.review.done) { board.setAnnotations({}); if (G.mode === 'analysis' && G.review) board.setEngineArrows([]); return; }
    const ply = curPly();
    const ann = {};
    const arrows = [];
    if (ply > 0) {
      const mv = hist()[ply - 1];
      const cls = G.review.classes[ply - 1];
      const info = CLASS_INFO[cls];
      if (info) ann[mv.to] = { cls: 'cls-badge', html: `<span style="background:${info.color}">${info.sym}</span>`, title: info.label };
      const best = G.review.bests[ply - 1];
      if (best && best !== mv.uci && ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(cls)) {
        arrows.push({ from: best.slice(0, 2), to: best.slice(2, 4), color: 'best' });
      }
    }
    board.setAnnotations(ann);
    board.setEngineArrows(arrows);
    renderReviewMoveInfo();
  }

  function renderReviewMoveInfo() {
    const el = $('#review-move');
    if (!el || !G.review || !G.review.done) return;
    const ply = curPly();
    el.innerHTML = '';
    if (ply === 0) { el.appendChild(h('div', { class: 'muted' }, 'Starting position. Use → or click a move to step through the game.')); return; }
    const mv = hist()[ply - 1];
    const cls = G.review.classes[ply - 1];
    const info = CLASS_INFO[cls];
    const best = G.review.bests[ply - 1];
    const fenBefore = fenAt(ply - 1);
    const bestSan = best ? pvToSan(fenBefore, [best], 1).replace(/^\d+\.(\.\.)?\s*/, '') : null;
    const ev = G.review.evals[ply];
    el.appendChild(h('div', { class: 'rm-head' },
      h('span', { class: 'rm-badge', style: { background: info.color } }, info.sym),
      h('b', null, `${mv.san} is ${/^[aeiou]/i.test(info.label) ? 'an' : 'a'} ${info.label.toLowerCase()} move`),
      h('span', { class: 'rm-eval' }, scoreText(ev))));
    if (best && best !== mv.uci) {
      el.appendChild(h('div', { class: 'rm-best' }, 'Best was ', h('b', null, bestSan),
        ['inaccuracy', 'mistake', 'blunder', 'miss'].includes(cls) ? ' (green arrow)' : ''));
    }
  }

  function evalGraph() {
    const evals = G.review.evals;
    const n = evals.length;
    const W = 300, H = 70;
    const pts = evals.map((e, i) => [n > 1 ? i / (n - 1) * W : 0, H - winPct(e) / 100 * H]);
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'eval-graph');
    svg.setAttribute('preserveAspectRatio', 'none');
    const area = document.createElementNS(svgNS, 'path');
    area.setAttribute('d', `M0,${H} ` + pts.map(p => `L${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ') + ` L${W},${H} Z`);
    area.setAttribute('class', 'eg-area');
    svg.appendChild(area);
    const mid = document.createElementNS(svgNS, 'line');
    mid.setAttribute('x1', 0); mid.setAttribute('x2', W); mid.setAttribute('y1', H / 2); mid.setAttribute('y2', H / 2);
    mid.setAttribute('class', 'eg-mid');
    svg.appendChild(mid);
    G.review.classes.forEach((cls, i) => {
      if (!['blunder', 'mistake', 'miss', 'brilliant'].includes(cls)) return;
      const d = document.createElementNS(svgNS, 'circle');
      d.setAttribute('cx', pts[i + 1][0]); d.setAttribute('cy', pts[i + 1][1]); d.setAttribute('r', 2.6);
      d.setAttribute('fill', CLASS_INFO[cls].color);
      svg.appendChild(d);
    });
    const cursor = document.createElementNS(svgNS, 'line');
    cursor.setAttribute('class', 'eg-cursor');
    cursor.setAttribute('y1', 0); cursor.setAttribute('y2', H);
    const cx = n > 1 ? curPly() / (n - 1) * W : 0;
    cursor.setAttribute('x1', cx); cursor.setAttribute('x2', cx);
    svg.appendChild(cursor);
    svg.addEventListener('click', (e) => {
      const r = svg.getBoundingClientRect();
      gotoPly(Math.round((e.clientX - r.left) / r.width * (n - 1)));
    });
    return svg;
  }

  /* ===================================================================
   * Online
   * =================================================================== */

  const Net = {
    // static hosting (GitHub Pages, opened from disk) has no game server unless one is configured
    staticMode: true, // online play has been removed from this version
    ws: null, connected: false, player: null, token: store.get('token', null), handlers: {}, queue: [], retry: 0,
    stats: null, timeControls: null,
    connect() {
      if (this.staticMode) return;
      const url = window.GAMBIT_SERVER || ((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host);
      let ws;
      try { ws = new WebSocket(url); } catch (e) { return this._retry(); }
      this.ws = ws;
      ws.onopen = () => {
        this.connected = true; this.retry = 0;
        ws.send(JSON.stringify({ type: 'hello', token: this.token, name: store.get('name', null) }));
        for (const m of this.queue.splice(0)) ws.send(m);
        updateConnState();
      };
      ws.onmessage = (e) => {
        let msg; try { msg = JSON.parse(e.data); } catch { return; }
        const fn = this.handlers[msg.type];
        if (fn) fn(msg);
      };
      ws.onclose = () => { this.connected = false; updateConnState(); this._retry(); };
      ws.onerror = () => { /* onclose follows */ };
    },
    _retry() {
      const d = Math.min(10000, 500 * Math.pow(2, this.retry++));
      setTimeout(() => this.connect(), d);
    },
    send(type, data) {
      const m = JSON.stringify(Object.assign({ type }, data || {}));
      if (this.connected && this.ws.readyState === 1) this.ws.send(m);
      else this.queue.push(m);
    },
    on(type, fn) { this.handlers[type] = fn; }
  };

  const Online = {
    game: null,      // latest server snapshot of my current online game
    seeking: null,   // tc
    seekStart: 0,
    challenge: null, // {code, tc}
    liveGames: [],
    seek(tc) {
      Net.send('seek', { tc });
      location.hash = '#/online';
    }
  };

  function updateConnState() {
    const el = $('#conn-state');
    if (el) {
      el.textContent = Net.connected ? '' : 'Connecting to server…';
      el.classList.toggle('hidden', Net.connected);
    }
    $('#nav-online').classList.toggle('offline', !Net.connected);
  }

  Net.on('welcome', (m) => {
    Net.token = m.token; store.set('token', m.token);
    Net.player = m.player;
    store.set('name', m.player.name);
    Net.timeControls = m.timeControls;
    onStats(m.stats);
    if (G.mode === 'lobby') showLobby();
    // pending invite link?
    if (pendingJoin) { Net.send('joinChallenge', { code: pendingJoin }); pendingJoin = null; }
  });
  Net.on('profile', (m) => {
    Net.player = m.player; store.set('name', m.player.name);
    if (G.mode === 'lobby') renderProfileCard();
  });
  Net.on('stats', (m) => onStats(m));
  function onStats(s) {
    if (!s) return;
    Net.stats = s;
    $('#online-count').textContent = s.online;
    const ho = $('#home-online'); if (ho) ho.textContent = s.online;
    const hg = $('#home-games'); if (hg) hg.textContent = s.games;
    const ls = $('#lobby-stats'); if (ls) ls.textContent = `${s.online} online · ${s.games} games · ${s.seeking} seeking`;
  }
  Net.on('error', (m) => toast(m.message, 'error'));
  Net.on('seeking', (m) => { Online.seeking = m.tc; Online.seekStart = Date.now(); if (G.mode === 'lobby') showLobby(); });
  Net.on('seekCancelled', () => { Online.seeking = null; if (G.mode === 'lobby') showLobby(); });
  Net.on('challengeCreated', (m) => { Online.challenge = m; if (G.mode === 'lobby') showLobby(); });
  Net.on('challengeCancelled', () => { Online.challenge = null; if (G.mode === 'lobby') showLobby(); });
  Net.on('liveGames', (m) => { Online.liveGames = m.games; renderLiveGames(); });

  Net.on('gameStart', (m) => {
    const g = m.game;
    if (m.spectating) {
      Online.watching = g;
      loadOnlineGame(g, true);
      return;
    }
    Online.game = g;
    Online.seeking = null;
    Online.challenge = null;
    if (m.resumed && g.result) return; // finished game from before; ignore
    if (m.resumed && G.mode === 'online' && G.online && G.online.gameId === g.id) { loadOnlineGame(g); return; }
    if (!m.resumed) Sound.play('start');
    if (m.resumed) toast('Reconnected to your game');
    if (location.hash !== '#/online') { suppressRoute = true; location.hash = '#/online'; }
    loadOnlineGame(g);
  });

  function loadOnlineGame(g, spectating) {
    resetGame(spectating ? 'watch' : 'online');
    G.chess = new Chess();
    for (const u of g.moves) G.chess.move(u);
    G.myColor = spectating ? null : g.you;
    G.tc = g.tc;
    G.online = { gameId: g.id, rated: g.rated, category: g.category, tc: g.tc, drawOffer: g.drawOffer, rematch: g.rematch, chat: g.chat || [], ratingDiff: g.ratingDiff, firstMoveDeadline: g.firstMoveDeadline, abandonDeadline: null, spectating: !!spectating };
    G.players = {
      w: { name: g.white.name, rating: g.white.rating, online: g.white.online },
      b: { name: g.black.name, rating: g.black.rating, online: g.black.online }
    };
    G.clock = makeClock(g.tc);
    syncClocks(g.clocks, g.clockRunning);
    if (g.result) G.over = { result: g.result, reason: g.reason, winner: g.result === '1-0' ? 'w' : g.result === '0-1' ? 'b' : null };
    board.setOrientation(G.myColor === 'b' ? 'b' : 'w');
    showGamePanel();
    render({ animate: false });
  }

  function syncClocks(clocks, running) {
    if (!G.clock) return;
    G.clock.w = clocks.w; G.clock.b = clocks.b;
    G.clock.turn = G.chess.turn;
    G.clock.running = !!running && !G.over;
    G.clock.stamp = performance.now();
  }

  function onlineGameMatches(id) {
    return (G.mode === 'online' || G.mode === 'watch') && G.online && G.online.gameId === id;
  }

  Net.on('move', (m) => {
    if (Online.game && Online.game.id === m.gameId) {
      if (Online.game.moves.length < m.ply) Online.game.moves.push(m.uci);
    }
    if (!onlineGameMatches(m.gameId)) return;
    const n = plyCount();
    if (m.ply === n) {
      // echo of our own move (or one we already have): just update clocks
    } else if (m.ply === n + 1) {
      const mv = G.chess.move(m.uci);
      if (!mv) { Net.send('hello', { token: Net.token }); return; }
      Sound.forMove(mv, G.chess);
      if (G.viewPly !== null && G.viewPly === n) G.viewPly = null;
    } else {
      // out of sync — ask for a fresh state
      Net.send('hello', { token: Net.token });
      return;
    }
    G.online.drawOffer = m.drawOffer;
    G.online.firstMoveDeadline = m.firstMoveDeadline;
    syncClocks(m.clocks, m.clockRunning);
    render();
    if (m.ply === n + 1) tryPremove();
  });

  Net.on('moveRejected', (m) => {
    toast(m.message, 'error');
    if (m.game && onlineGameMatches(m.game.id)) { Online.game = m.game; loadOnlineGame(m.game); }
  });

  Net.on('gameOver', (m) => {
    if (Online.game && Online.game.id === m.gameId) Object.assign(Online.game, { result: m.result, reason: m.reason });
    if (!onlineGameMatches(m.gameId)) {
      if (Online.game && Online.game.id === m.gameId) toast(`Your online game ended: ${m.result} (${m.reason})`);
      return;
    }
    G.online.ratingDiff = m.ratingDiff;
    if (m.clocks && G.clock) { G.clock.w = m.clocks.w; G.clock.b = m.clocks.b; }
    if (G.clock) G.clock.running = false;
    finishGame({ result: m.result, reason: m.reason, winner: m.winner || null });
  });

  Net.on('drawOffer', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.online.drawOffer = m.by;
    if (m.by !== G.myColor) Sound.play('notify');
    renderControls();
  });
  Net.on('drawDeclined', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.online.drawOffer = null;
    if (m.by !== G.myColor) toast('Draw offer declined');
    renderControls();
  });
  Net.on('rematchOffer', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.online.rematch = Object.assign({}, G.online.rematch, { [m.by]: true });
    if (m.by !== G.myColor) { Sound.play('notify'); toast(`${G.players[m.by].name} wants a rematch!`); }
    renderControls();
  });
  Net.on('rematchDeclined', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.online.rematch = { w: false, b: false };
    if (m.by !== G.myColor) toast('Rematch declined');
    renderControls();
  });
  Net.on('chat', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.online.chat.push(m.line);
    renderChat();
    if (m.line.from !== G.myColor) Sound.play('notify');
  });
  Net.on('opponentStatus', (m) => {
    if (!onlineGameMatches(m.gameId)) return;
    G.players[m.color].online = m.online;
    G.online.abandonDeadline = m.online ? null : m.abandonDeadline;
    renderBars();
    renderControls();
  });
  Net.on('leaderboard', (m) => renderLeaderboard(m));
  Net.on('pong', () => {});

  function leaveOnlineGame() {
    if (G.online && G.over) Net.send('leaveGame', { gameId: G.online.gameId });
    if (G.mode === 'watch') Net.send('unwatch', {});
    Online.game = Online.game && !Online.game.result ? Online.game : null;
  }

  /* ===================================================================
   * Panels
   * =================================================================== */

  const panel = $('#panel');
  let renderControls = () => {};

  function setPanel(...children) {
    panel.innerHTML = '';
    for (const c of children) if (c) panel.appendChild(c);
  }

  function tcLabel(tc) {
    const [b, i] = tc.split('+').map(Number);
    return i ? `${b} | ${i}` : `${b} min`;
  }
  function tcCategory(tc) {
    const [b, i] = tc.split('+').map(Number);
    const est = b * 60 + 40 * i;
    return est < 180 ? 'bullet' : est < 600 ? 'blitz' : est < 1800 ? 'rapid' : 'classical';
  }
  const CAT_ICON = { bullet: '⚡', blitz: '🔥', rapid: '⏱', classical: '🐢' };

  /* ---------------------------------------------------------- bot setup */

  let selectedBot = store.get('lastBot', 'mira');
  let botColorChoice = store.get('botColor', 'random');
  let botAssisted = store.get('botAssisted', true);
  let botTc = store.get('botTc', '');

  function showBotSetup() {
    resetGame('bot-setup');
    G.myColor = null;
    const bot = Engines.bot(selectedBot);
    G.players = { w: mePlayer(), b: botPlayer(bot) };
    board.setOrientation('w');
    const groups = {};
    for (const b of Engines.BOTS) (groups[b.group] = groups[b.group] || []).push(b);

    const detail = h('div', { class: 'bot-detail' });
    const renderDetail = () => {
      const b = Engines.bot(selectedBot);
      detail.innerHTML = '';
      detail.appendChild(h('div', { class: 'bot-hero' },
        h('div', { class: 'bot-avatar big', style: { background: b.color } }, b.avatar),
        h('div', null, h('div', { class: 'bot-name' }, b.name, ' ', h('span', { class: 'bot-rating' }, b.rating)),
          h('div', { class: 'bot-group' }, b.group + (b.engine === 'stockfish' ? ' · Stockfish' : '')),
          h('div', { class: 'bot-bio' }, b.bio))));
      G.players.b = botPlayer(b);
      renderBars();
    };
    const grid = h('div', { class: 'bot-grid' });
    for (const [gname, list] of Object.entries(groups)) {
      grid.appendChild(h('div', { class: 'bot-group-label' }, gname));
      const row = h('div', { class: 'bot-row' });
      for (const b of list) {
        const card = h('button', { class: 'bot-card' + (b.id === selectedBot ? ' selected' : ''), title: `${b.name} (${b.rating})` },
          h('div', { class: 'bot-avatar', style: { background: b.color } }, b.avatar),
          h('div', { class: 'bot-card-name' }, b.name), h('div', { class: 'bot-card-rating' }, b.rating));
        card.addEventListener('click', () => {
          selectedBot = b.id; store.set('lastBot', b.id);
          $$('.bot-card', grid).forEach(c => c.classList.remove('selected'));
          card.classList.add('selected');
          renderDetail();
        });
        row.appendChild(card);
      }
      grid.appendChild(row);
    }

    const colorSel = h('div', { class: 'seg' });
    for (const [v, label] of [['w', 'White'], ['random', 'Random'], ['b', 'Black']]) {
      const b = h('button', { class: 'seg-btn' + (botColorChoice === v ? ' active' : ''), 'data-v': v }, h('span', { class: 'king-ico ' + v }), label);
      b.addEventListener('click', () => { botColorChoice = v; store.set('botColor', v); $$('.seg-btn', colorSel).forEach(x => x.classList.toggle('active', x === b)); });
      colorSel.appendChild(b);
    }
    const modeSel = h('div', { class: 'seg' });
    for (const [v, label, tip] of [[true, 'Friendly', 'Hints, takebacks and eval bar allowed'], [false, 'Challenge', 'No help — just you and the bot']]) {
      const b = h('button', { class: 'seg-btn' + (botAssisted === v ? ' active' : ''), title: tip }, label);
      b.addEventListener('click', () => { botAssisted = v; store.set('botAssisted', v); $$('.seg-btn', modeSel).forEach(x => x.classList.toggle('active', x === b)); });
      modeSel.appendChild(b);
    }
    const tcSel = h('select', { class: 'select' });
    for (const [v, label] of [['', 'No clock'], ['1+0', '1 min'], ['3+2', '3 | 2'], ['5+0', '5 min'], ['10+0', '10 min'], ['15+10', '15 | 10'], ['30+0', '30 min']]) {
      const o = h('option', { value: v }, label); if (v === botTc) o.selected = true; tcSel.appendChild(o);
    }
    tcSel.addEventListener('change', () => { botTc = tcSel.value; store.set('botTc', botTc); });

    const play = h('button', { class: 'btn primary big wide' }, 'Play');
    play.addEventListener('click', () => startBotGame(selectedBot, botColorChoice, botAssisted, botTc || null));

    setPanel(
      h('div', { class: 'panel-head' }, h('span', { class: 'ni ni-bot' }), 'Play Bots'),
      h('div', { class: 'panel-body scroll' }, detail, grid),
      h('div', { class: 'panel-foot' },
        h('div', { class: 'opt-row' }, h('label', null, 'I play as'), colorSel),
        h('div', { class: 'opt-row' }, h('label', null, 'Mode'), modeSel),
        h('div', { class: 'opt-row' }, h('label', null, 'Time'), tcSel),
        play)
    );
    renderDetail();
    renderControls = () => {};
    render({ animate: false });
  }

  /* -------------------------------------------------------- local setup */

  function showLocalSetup() {
    resetGame('local-setup');
    G.players = { w: { name: store.get('localWhite', 'White') }, b: { name: store.get('localBlack', 'Black') } };
    board.setOrientation('w');
    const wIn = h('input', { class: 'input', value: G.players.w.name, maxlength: 20 });
    const bIn = h('input', { class: 'input', value: G.players.b.name, maxlength: 20 });
    const tcSel = h('select', { class: 'select' });
    for (const [v, label] of [['', 'No clock'], ['1+0', '1 min'], ['3+2', '3 | 2'], ['5+0', '5 min'], ['10+0', '10 min'], ['15+10', '15 | 10'], ['30+0', '30 min']]) {
      const o = h('option', { value: v }, label); if (v === store.get('localTc', '')) o.selected = true; tcSel.appendChild(o);
    }
    const flip = h('input', { type: 'checkbox', id: 'opt-flip' }); flip.checked = store.get('localFlip', false);
    const play = h('button', { class: 'btn primary big wide' }, 'Start game');
    play.addEventListener('click', () => {
      const opts = { white: wIn.value.trim() || 'White', black: bIn.value.trim() || 'Black', tc: tcSel.value || null, autoFlip: flip.checked };
      store.set('localWhite', opts.white); store.set('localBlack', opts.black); store.set('localTc', tcSel.value); store.set('localFlip', flip.checked);
      startLocalGame(opts);
    });
    setPanel(
      h('div', { class: 'panel-head' }, h('span', { class: 'ni ni-local' }), 'Pass & Play'),
      h('div', { class: 'panel-body' },
        h('p', { class: 'muted' }, 'Two players, one device. Take turns making moves.'),
        h('div', { class: 'field' }, h('label', null, h('span', { class: 'king-ico w' }), ' White'), wIn),
        h('div', { class: 'field' }, h('label', null, h('span', { class: 'king-ico b' }), ' Black'), bIn),
        h('div', { class: 'field' }, h('label', null, 'Time control'), tcSel),
        h('label', { class: 'check' }, flip, ' Flip the board after each move')),
      h('div', { class: 'panel-foot' }, play));
    renderControls = () => {};
    render({ animate: false });
  }

  /* -------------------------------------------------------------- lobby */

  function renderProfileCard() {
    const el = $('#profile-card');
    if (!el) return;
    const p = Net.player;
    el.innerHTML = '';
    if (!p) { el.appendChild(h('div', { class: 'muted' }, Net.connected ? 'Loading…' : 'Connecting to server…')); return; }
    const nameEl = h('span', { class: 'pc-name' }, p.name);
    const edit = h('button', { class: 'icon-btn', title: 'Change name' }, '✎');
    edit.addEventListener('click', () => {
      const input = h('input', { class: 'input', value: p.name, maxlength: 20 });
      const save = h('button', { class: 'btn primary' }, 'Save');
      const m = modal(h('div', { class: 'form' }, h('h3', null, 'Your name'), h('p', { class: 'muted' }, 'This is how other players see you.'), input, save));
      const go = () => { const v = input.value.trim(); if (v.length >= 2) { Net.send('setName', { name: v }); store.set('name', v); m.close(); } else toast('Name must be at least 2 characters', 'error'); };
      save.addEventListener('click', go);
      input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
      setTimeout(() => input.focus(), 50);
    });
    el.appendChild(h('div', { class: 'pc-top' }, avatarEl(p), h('div', null, h('div', null, nameEl, edit), h('div', { class: 'pc-record muted small' }, `${p.record.win}W · ${p.record.loss}L · ${p.record.draw}D`))));
    el.appendChild(h('div', { class: 'pc-ratings' },
      ...['bullet', 'blitz', 'rapid', 'classical'].map(c => h('div', { class: 'pc-r' }, h('span', null, CAT_ICON[c] + ' ' + c[0].toUpperCase() + c.slice(1)), h('b', null, p.ratings[c])))));
  }

  let lobbyTab = 'quick';
  let friendTc = '10+0', friendColor = 'random';
  let seekTimer = null;

  function showOfflineNotice() {
    resetGame('lobby');
    G.players = { w: mePlayer(), b: { name: 'Opponent' } };
    board.setOrientation('w');
    render({ animate: false });
    setPanel(
      h('div', { class: 'panel-head' }, h('span', { class: 'ni ni-online' }), 'Play Online'),
      h('div', { class: 'panel-body' }, h('div', { class: 'empty' },
        h('div', { class: 'empty-ico' }, '🌐'),
        h('h3', null, 'Online play isn\'t available on this copy of the site'),
        h('p', null, 'This version is hosted on static pages, which can\'t run the live game server. Bots, Game Review, Analysis and Pass & Play all work here.'),
        h('p', { class: 'small' }, 'To play online, run the server (npm start) or deploy it, then set its address in config.js.'),
        h('a', { class: 'btn primary big wide', href: '#/bots' }, '🤖 Play Bots instead'))));
    renderControls = () => {};
  }

  function showLobby(tab) {
    if (Net.staticMode) return showOfflineNotice();
    if (tab) lobbyTab = tab;
    if (G.mode !== 'lobby') {
      resetGame('lobby');
      G.players = { w: { name: 'Opponent' }, b: { name: 'Opponent' } };
      board.setOrientation('w');
      render({ animate: false });
    }
    G.players = { w: Net.player ? { name: Net.player.name } : mePlayer(), b: { name: 'Opponent' } };
    renderBars();

    const tabs = h('div', { class: 'tabs' });
    for (const [v, label] of [['quick', 'Quick Play'], ['friend', 'Play a Friend'], ['watch', 'Watch']]) {
      const b = h('button', { class: lobbyTab === v ? 'active' : '' }, label);
      b.addEventListener('click', () => showLobby(v));
      tabs.appendChild(b);
    }
    const body = h('div', { class: 'panel-body scroll' });
    clearInterval(seekTimer);

    if (lobbyTab === 'quick') {
      if (Online.seeking) {
        const t = h('div', { class: 'seek-time' }, '0:00');
        seekTimer = setInterval(() => { const s = Math.floor((Date.now() - Online.seekStart) / 1000); t.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; }, 500);
        body.appendChild(h('div', { class: 'seeking' },
          h('div', { class: 'spinner' }),
          h('div', { class: 'seek-title' }, `Finding a ${tcLabel(Online.seeking)} opponent…`),
          t,
          h('p', { class: 'muted small' }, 'Tip: open this page in a second browser window to play yourself and test it!'),
          h('button', { class: 'btn', onclick: () => Net.send('cancelSeek') }, 'Cancel')));
      } else {
        const grid = h('div', { class: 'tc-grid' });
        const tcs = ['1+0', '1+1', '2+1', '3+0', '3+2', '5+0', '10+0', '15+10', '30+0'];
        for (const tc of tcs) {
          const cat = tcCategory(tc);
          const b = h('button', { class: 'tc-btn' }, h('span', { class: 'tc-cat' }, CAT_ICON[cat]), h('b', null, tcLabel(tc)), h('small', null, cat));
          b.addEventListener('click', () => { store.set('lastTc', tc); Net.send('seek', { tc }); });
          grid.appendChild(b);
        }
        const last = store.get('lastTc', '10+0');
        body.appendChild(h('button', { class: 'btn primary big wide', onclick: () => Net.send('seek', { tc: last }) }, `Play ${tcLabel(last)}`));
        body.appendChild(h('div', { class: 'section-label' }, 'Time controls'));
        body.appendChild(grid);
      }
      body.appendChild(h('div', { class: 'profile-card', id: 'profile-card' }));
    } else if (lobbyTab === 'friend') {
      if (Online.challenge) {
        const link = location.origin + location.pathname + '#/join/' + Online.challenge.code;
        body.appendChild(h('div', { class: 'invite' },
          h('div', { class: 'spinner small' }),
          h('h3', null, 'Waiting for your friend…'),
          h('p', { class: 'muted' }, `Send them this link (${tcLabel(Online.challenge.tc)}). The game starts as soon as they open it.`),
          h('div', { class: 'copy-row' }, h('input', { class: 'input', value: link, readonly: true, onclick: (e) => e.target.select() }), h('button', { class: 'btn primary', onclick: () => copyText(link) }, 'Copy')),
          navigator.share ? h('button', { class: 'btn wide', onclick: () => navigator.share({ title: 'Play chess with me on Gambit', url: link }).catch(() => {}) }, 'Share…') : null,
          h('button', { class: 'btn wide ghost', onclick: () => Net.send('cancelChallenge') }, 'Cancel invite')));
      } else {
        const tcSel = h('select', { class: 'select' });
        for (const tc of ['1+0', '3+0', '3+2', '5+0', '5+3', '10+0', '10+5', '15+10', '30+0', '30+20']) {
          const o = h('option', { value: tc }, tcLabel(tc) + ' · ' + tcCategory(tc)); if (tc === friendTc) o.selected = true; tcSel.appendChild(o);
        }
        tcSel.addEventListener('change', () => { friendTc = tcSel.value; });
        const colorSel = h('div', { class: 'seg' });
        for (const [v, label] of [['w', 'White'], ['random', 'Random'], ['b', 'Black']]) {
          const b = h('button', { class: 'seg-btn' + (friendColor === v ? ' active' : '') }, h('span', { class: 'king-ico ' + v }), label);
          b.addEventListener('click', () => { friendColor = v; $$('.seg-btn', colorSel).forEach(x => x.classList.toggle('active', x === b)); });
          colorSel.appendChild(b);
        }
        body.appendChild(h('div', { class: 'friend-setup' },
          h('p', { class: 'muted' }, 'Create a private game and send the invite link to a friend.'),
          h('div', { class: 'field' }, h('label', null, 'Time control'), tcSel),
          h('div', { class: 'field' }, h('label', null, 'I play as'), colorSel),
          h('button', { class: 'btn primary big wide', onclick: () => Net.send('createChallenge', { tc: friendTc, color: friendColor }) }, 'Create invite link')));
      }
    } else if (lobbyTab === 'watch') {
      body.appendChild(h('div', { id: 'live-games' }, h('div', { class: 'muted' }, 'Loading…')));
      Net.send('liveGames');
    }

    setPanel(
      h('div', { class: 'panel-head' }, h('span', { class: 'ni ni-online' }), 'Play Online', h('span', { class: 'lobby-stats', id: 'lobby-stats' })),
      h('div', { class: 'conn-state hidden', id: 'conn-state' }),
      tabs, body);
    onStats(Net.stats);
    updateConnState();
    renderProfileCard();
    renderControls = () => {};
  }

  function renderLiveGames() {
    const el = $('#live-games');
    if (!el) return;
    el.innerHTML = '';
    if (!Online.liveGames.length) { el.appendChild(h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '👀'), 'No games being played right now.', h('br'), h('span', { class: 'muted small' }, 'Start one yourself!'))); return; }
    for (const g of Online.liveGames) {
      const row = h('button', { class: 'live-row' },
        h('span', { class: 'lr-tc' }, tcLabel(g.tc)),
        h('span', { class: 'lr-players' }, h('span', null, h('span', { class: 'king-ico w' }), ` ${g.white.name} (${g.white.rating})`), h('span', null, h('span', { class: 'king-ico b' }), ` ${g.black.name} (${g.black.rating})`)),
        h('span', { class: 'lr-moves muted small' }, `move ${Math.ceil(g.moves / 2) || 1}`));
      row.addEventListener('click', () => { location.hash = '#/watch/' + g.id; });
      el.appendChild(row);
    }
    el.appendChild(h('button', { class: 'btn ghost wide', onclick: () => Net.send('liveGames') }, '↻ Refresh'));
  }

  /* -------------------------------------------------------- game panel */

  function showGamePanel() {
    const isOnline = G.mode === 'online' || G.mode === 'watch';
    let title;
    if (G.mode === 'bot') title = h('span', null, `vs ${G.bot.name} `, h('span', { class: 'muted' }, `(${G.bot.rating})`), G.assisted ? null : h('span', { class: 'tag' }, 'Challenge'));
    else if (G.mode === 'online') title = h('span', null, `${G.online.rated ? 'Rated' : 'Casual'} ${tcLabel(G.online.tc)} `, h('span', { class: 'muted' }, G.online.category));
    else if (G.mode === 'watch') title = h('span', null, '👁 Watching ', h('span', { class: 'muted' }, tcLabel(G.online.tc)));
    else if (G.mode === 'local') title = h('span', null, 'Pass & Play', G.tc ? h('span', { class: 'muted' }, ' ' + tcLabel(G.tc)) : null);
    else title = 'Game';

    const children = [h('div', { class: 'panel-head' }, title)];
    if (G.mode === 'bot') {
      children.push(h('div', { class: 'bot-say' + (G.botLine ? ' show' : '') },
        h('div', { class: 'bot-avatar small', style: { background: G.bot.color } }, G.bot.avatar),
        h('div', { class: 'bubble', id: 'bot-bubble' }, G.botLine || '')));
    }
    children.push(h('div', { class: 'banner-slot', id: 'banner-slot' }));
    children.push(h('div', { class: 'move-list', id: 'move-list' }));
    children.push(navBar());
    children.push(h('div', { class: 'actions', id: 'actions' }));
    if (isOnline && G.mode === 'online') children.push(chatBox());
    setPanel(...children);
    renderControls = renderGameControls;
    renderChat();
  }

  function navBar() {
    const b = (label, title, fn) => h('button', { class: 'nav-btn', title, onclick: fn }, label);
    return h('div', { class: 'navbar' },
      b('⇅', 'Flip board (F)', flipBoard),
      b('⏮', 'Start (↑)', () => gotoPly(0)),
      b('◀', 'Back (←)', () => gotoPly(curPly() - 1)),
      b('▶', 'Forward (→)', () => gotoPly(curPly() + 1)),
      b('⏭', 'Latest (↓)', () => gotoPly(plyCount())));
  }

  function chatBox() {
    const input = h('input', { class: 'input', placeholder: 'Say something nice…', maxlength: 200 });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && input.value.trim()) { Net.send('chat', { gameId: G.online.gameId, text: input.value }); input.value = ''; }
    });
    const quick = h('div', { class: 'quick-chat' });
    for (const q of ['Hi!', 'Good luck!', 'Nice move', 'Thanks', 'Good game']) {
      quick.appendChild(h('button', { onclick: () => Net.send('chat', { gameId: G.online.gameId, text: q }) }, q));
    }
    return h('div', { class: 'chat' }, h('div', { class: 'chat-log', id: 'chat-log' }), quick, input);
  }

  function renderChat() {
    const log = $('#chat-log');
    if (!log || !G.online) return;
    log.innerHTML = '';
    if (!G.online.chat.length) log.appendChild(h('div', { class: 'muted small' }, 'Chat with your opponent'));
    for (const l of G.online.chat) log.appendChild(h('div', { class: 'chat-line' + (l.from === G.myColor ? ' me' : '') }, h('b', null, l.name + ': '), l.text));
    log.scrollTop = log.scrollHeight;
  }

  function renderGameControls() {
    const act = $('#actions');
    const banner = $('#banner-slot');
    if (!act) return;
    act.innerHTML = '';
    if (banner) banner.innerHTML = '';
    const btn = (label, cls, fn, title, id) => { const b = h('button', { class: 'btn ' + (cls || ''), title: title || '', id }, label); b.addEventListener('click', fn); act.appendChild(b); return b; };

    if (G.over) {
      const rt = resultText(G.over);
      banner && banner.appendChild(h('div', { class: 'result-banner ' + rt.cls }, h('b', null, rt.title), ' ', reasonText(G.over), G.over.result !== '*' ? h('span', { class: 'rb-score' }, G.over.result.replace(/1\/2/g, '½')) : null));
      if (plyCount() >= 2) btn('⚡ Game Review', 'primary', () => startReview());
      if (G.mode === 'online') {
        const r = G.online.rematch || {};
        if (r[other(G.myColor)] && !r[G.myColor]) {
          btn('Accept rematch', 'primary', () => Net.send('rematch', { gameId: G.online.gameId }));
          btn('Decline', '', () => Net.send('declineRematch', { gameId: G.online.gameId }));
        } else if (r[G.myColor]) btn('Rematch offered…', 'disabled', () => {});
        else btn('Rematch', '', () => Net.send('rematch', { gameId: G.online.gameId }));
        btn('New game', '', () => { leaveOnlineGame(); showLobby('quick'); });
      } else if (G.mode === 'watch') {
        btn('Back to lobby', '', () => { leaveOnlineGame(); location.hash = '#/online'; showLobby('watch'); });
      } else if (G.mode === 'bot') {
        btn('Rematch', '', () => startBotGame(G.bot.id, G.myColor === 'w' ? 'b' : 'w', G.assisted, G.tc));
        btn('New bot', '', () => { store.del('botgame'); showBotSetup(); });
      } else if (G.mode === 'local') {
        btn('Play again', '', () => startLocalGame(G.local.opts));
        btn('New setup', '', () => showLocalSetup());
      }
      btn('PGN', 'ghost', () => pgnDialog(), 'Copy / download PGN');
      return;
    }

    if (G.mode === 'bot') {
      if (G.assisted) {
        btn('💡 Hint', '', showHint, 'Show the best move', 'btn-hint');
        btn('↶ Takeback', '', takeback, 'Undo your last move');
        const ev = btn(G.evalOn ? 'Hide eval' : 'Eval bar', 'ghost', () => { G.evalOn = !G.evalOn; settings.evalBarBots = G.evalOn; saveSettings(); lastEvalFen = null; render(); });
        void ev;
      }
      btn('⚑ Resign', 'danger', () => confirmDo('Resign this game?', () => finishGame({ result: G.myColor === 'w' ? '0-1' : '1-0', reason: 'resignation', winner: other(G.myColor) })));
    } else if (G.mode === 'local') {
      btn('↶ Undo', '', () => { if (plyCount()) { G.chess.undo(); G.viewPly = null; if (G.clock) { G.clock.turn = G.chess.turn; G.clock.stamp = performance.now(); } render(); } });
      btn('½ Draw', '', () => confirmDo('Agree to a draw?', () => finishGame({ result: '1/2-1/2', reason: 'agreement', winner: null })));
      btn('⚑ Resign', 'danger', () => {
        const loser = G.chess.turn;
        confirmDo(`${G.players[loser].name} resigns?`, () => finishGame({ result: loser === 'w' ? '0-1' : '1-0', reason: 'resignation', winner: other(loser) }));
      });
    } else if (G.mode === 'online') {
      const o = G.online;
      if (o.drawOffer && o.drawOffer !== G.myColor && banner) {
        banner.appendChild(h('div', { class: 'offer' }, h('span', null, `${G.players[o.drawOffer].name} offers a draw`),
          h('button', { class: 'btn primary small', onclick: () => Net.send('acceptDraw', { gameId: o.gameId }) }, 'Accept'),
          h('button', { class: 'btn small', onclick: () => Net.send('declineDraw', { gameId: o.gameId }) }, 'Decline')));
      }
      if (o.abandonDeadline && banner) {
        const s = Math.max(0, Math.ceil((o.abandonDeadline - Date.now()) / 1000));
        banner.appendChild(h('div', { class: 'offer warn' }, `Opponent disconnected. They lose in ${s}s if they don't return.`));
        clearTimeout(renderGameControls._t);
        renderGameControls._t = setTimeout(() => { if (G.online && G.online.abandonDeadline) renderGameControls(); }, 1000);
      }
      if (plyCount() < 2) {
        if (o.firstMoveDeadline && banner) {
          const s = Math.max(0, Math.ceil((o.firstMoveDeadline - Date.now()) / 1000));
          const whoseTurn = G.chess.turn === G.myColor ? 'You have' : 'Opponent has';
          banner.appendChild(h('div', { class: 'offer info' }, `${whoseTurn} ${s}s to make the first move`));
          clearTimeout(renderGameControls._f);
          renderGameControls._f = setTimeout(() => { if (G.mode === 'online' && plyCount() < 2 && !G.over) renderGameControls(); }, 1000);
        }
        btn('✕ Abort', '', () => Net.send('abort', { gameId: o.gameId }));
      } else {
        btn(o.drawOffer === G.myColor ? '½ Offered' : '½ Draw', o.drawOffer === G.myColor ? 'disabled' : '', () => { if (o.drawOffer !== G.myColor) Net.send('offerDraw', { gameId: o.gameId }); });
        btn('⚑ Resign', 'danger', () => confirmDo('Resign this game?', () => Net.send('resign', { gameId: o.gameId })));
      }
    } else if (G.mode === 'watch') {
      btn('Back to lobby', '', () => { leaveOnlineGame(); location.hash = '#/online'; showLobby('watch'); });
    }
  }

  function confirmDo(question, fn) {
    let m;
    m = modal(h('div', { class: 'confirm' }, h('h3', null, question),
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => m.close() }, 'Cancel'),
        h('button', { class: 'btn primary', onclick: () => { m.close(); fn(); } }, 'Yes'))));
  }

  function pgnDialog() {
    const result = G.over ? G.over.result : '*';
    const pgn = G.chess.pgn({ White: G.players.w.name || 'White', Black: G.players.b.name || 'Black', Result: result });
    const ta = h('textarea', { class: 'input mono', rows: 10, readonly: true }); ta.value = pgn;
    const fen = h('input', { class: 'input mono', readonly: true, value: fenAt(curPly()) });
    modal(h('div', { class: 'form' }, h('h3', null, 'Export'),
      h('label', null, 'FEN (current position)'), h('div', { class: 'copy-row' }, fen, h('button', { class: 'btn', onclick: () => copyText(fen.value) }, 'Copy')),
      h('label', null, 'PGN'), ta,
      h('div', { class: 'row' },
        h('button', { class: 'btn', onclick: () => copyText(pgn) }, 'Copy PGN'),
        h('button', { class: 'btn primary', onclick: () => download('gambit-game.pgn', pgn, 'application/x-chess-pgn') }, 'Download'))));
  }

  /* ---------------------------------------------------------- analysis */

  function openAnalysis(pgnOrFen, meta) {
    meta = meta || {};
    resetGame('analysis');
    G.myColor = 'both';
    G.analysisEngine = true;
    if (pgnOrFen) {
      try {
        if (/^\s*([rnbqkpRNBQKP1-8]+\/){7}/.test(pgnOrFen)) G.chess = new Chess(pgnOrFen.trim());
        else G.chess.loadPgn(pgnOrFen);
      } catch (e) { toast('Could not load: ' + e.message, 'error'); G.chess = new Chess(); }
    }
    G.players = meta.players || { w: { name: 'White' }, b: { name: 'Black' } };
    G.analysisMeta = meta;
    board.setOrientation(meta.myColor === 'b' ? 'b' : 'w');
    if (meta.review) G.viewPly = 0;
    if (location.hash !== '#/analysis') { suppressRoute = true; location.hash = '#/analysis'; }
    showView('play');
    showAnalysisPanel();
    render({ animate: false });
    if (meta.review) runReview();
  }

  function showAnalysisPanel() {
    const engineToggle = h('label', { class: 'switch' }, h('input', { type: 'checkbox', checked: G.analysisEngine !== false }), h('span'));
    engineToggle.querySelector('input').addEventListener('change', (e) => {
      G.analysisEngine = e.target.checked; lastEvalFen = null;
      if (!G.analysisEngine) { evalGen++; try { Engines.analysis().stop(); } catch (x) { /* ignore */ } board.setEngineArrows([]); const el = $('#engine-lines'); if (el) el.innerHTML = ''; }
      render();
    });
    const head = h('div', { class: 'panel-head' }, h('span', { class: 'ni ni-analysis' }), (G.review || (G.analysisMeta && G.analysisMeta.review)) ? 'Game Review' : 'Analysis',
      h('span', { class: 'head-right' }, h('span', { class: 'muted small', id: 'engine-depth' }), engineToggle));
    const engineBox = h('div', { class: 'engine-box' }, h('div', { id: 'engine-lines' }));
    const reviewBox = h('div', { id: 'review-box' });
    const tools = h('div', { class: 'actions' },
      h('button', { class: 'btn', onclick: importDialog }, '⤓ Import'),
      h('button', { class: 'btn', onclick: pgnDialog }, '⤒ Export'),
      h('button', { class: 'btn', onclick: () => { if (plyCount() >= 1) { G.review ? null : runReview(); } else toast('Play or import some moves first'); } }, '⚡ Review'),
      h('button', { class: 'btn ghost', onclick: () => { openAnalysis(null); } }, 'Reset'));
    setPanel(head, engineBox, reviewBox, h('div', { class: 'move-list', id: 'move-list' }), navBar(), tools);
    renderReviewPanel();
    renderControls = () => {};
  }

  function renderReviewPanel() {
    const box = $('#review-box');
    if (!box) return;
    box.innerHTML = '';
    const r = G.review;
    if (!r) return;
    if (!r.done) {
      box.appendChild(h('div', { class: 'review-loading' },
        h('div', { id: 'review-progress-text' }, 'Analyzing… 0%'),
        h('div', { class: 'progress' }, h('div', { class: 'progress-bar', id: 'review-progress' }))));
      updateReviewProgress();
      return;
    }
    const names = { w: G.players.w.name || 'White', b: G.players.b.name || 'Black' };
    const summary = h('div', { class: 'review-summary' });
    summary.appendChild(h('div', { class: 'rs-row rs-head' }, h('span'), h('span', null, names.w), h('span', null, names.b)));
    summary.appendChild(h('div', { class: 'rs-row rs-acc' }, h('span', null, 'Accuracy'),
      h('span', { class: 'acc w' }, r.accuracy.w.toFixed(1)), h('span', { class: 'acc b' }, r.accuracy.b.toFixed(1))));
    for (const k of ['brilliant', 'best', 'excellent', 'good', 'book', 'inaccuracy', 'mistake', 'miss', 'blunder']) {
      const cw = r.counts.w[k] || 0, cb = r.counts.b[k] || 0;
      const info = CLASS_INFO[k];
      summary.appendChild(h('div', { class: 'rs-row' },
        h('span', { class: 'rs-label' }, h('span', { class: 'rs-badge', style: { background: info.color } }, info.sym), info.label),
        h('span', { style: { color: cw ? info.color : '' } }, cw), h('span', { style: { color: cb ? info.color : '' } }, cb)));
    }
    box.appendChild(evalGraph());
    box.appendChild(h('div', { id: 'review-move', class: 'review-move' }));
    const det = h('details', { class: 'review-details' }, h('summary', null, 'Summary'), summary);
    det.open = curPly() === 0;
    box.appendChild(det);
    renderReviewMoveInfo();
  }

  // keep the eval graph cursor in sync
  const _render = render;
  render = function (opts) {
    _render(opts);
    if (G.review && G.review.done) {
      const svg = $('#review-box .eval-graph');
      if (svg) { const fresh = evalGraph(); svg.replaceWith(fresh); }
    }
  };

  function importDialog() {
    const ta = h('textarea', { class: 'input mono', rows: 10, placeholder: 'Paste a PGN or a FEN…' });
    const go = h('button', { class: 'btn primary' }, 'Load');
    const m = modal(h('div', { class: 'form' }, h('h3', null, 'Import game or position'), ta, go));
    go.addEventListener('click', () => {
      const v = ta.value.trim();
      if (!v) return;
      if (/^\s*([rnbqkpRNBQKP1-8]+\/){7}/.test(v) && !Chess.validateFen(v).ok) { toast('Invalid FEN: ' + Chess.validateFen(v).error, 'error'); return; }
      m.close();
      openAnalysis(v);
    });
    setTimeout(() => ta.focus(), 50);
  }

  /* -------------------------------------------------------- leaderboard */

  let lbCat = 'blitz';
  function renderLeaderboard(m) {
    const el = $('#lb-list');
    if (!el || (m && m.category !== lbCat)) return;
    el.innerHTML = '';
    if (!m && Net.staticMode) { el.appendChild(h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🏆'), 'The leaderboard needs the online server, which isn\'t running on this copy of the site.')); return; }
    if (!m) { el.appendChild(h('div', { class: 'muted' }, Net.connected ? 'Loading…' : 'Connecting to server…')); return; }
    if (!m.players.length) { el.appendChild(h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '🏆'), 'No rated games yet in this category. Be the first!')); return; }
    const table = h('div', { class: 'lb-table' });
    m.players.forEach((p, i) => {
      table.appendChild(h('div', { class: 'lb-row' + (Net.player && p.id === Net.player.id ? ' me' : '') },
        h('span', { class: 'lb-rank' }, i < 3 ? ['🥇', '🥈', '🥉'][i] : i + 1),
        h('span', { class: 'lb-name' }, avatarEl(p), p.name, p.online ? h('span', { class: 'pb-status on' }) : null),
        h('span', { class: 'lb-games muted small' }, p.games + ' games'),
        h('span', { class: 'lb-rating' }, p.rating)));
    });
    el.appendChild(table);
  }
  $$('#lb-tabs button').forEach(b => b.addEventListener('click', () => {
    lbCat = b.dataset.cat;
    $$('#lb-tabs button').forEach(x => x.classList.toggle('active', x === b));
    renderLeaderboard(null);
    Net.send('leaderboard', { category: lbCat });
  }));

  /* ------------------------------------------------------------ archive */

  function renderArchive() {
    const el = $('#archive-list');
    const list = store.get('archive', []);
    el.innerHTML = '';
    if (!list.length) { el.appendChild(h('div', { class: 'empty' }, h('div', { class: 'empty-ico' }, '♟'), 'No games yet. Go play one!')); return; }
    const table = h('div', { class: 'arch-table' });
    for (const g of list) {
      let outcome = 'draw';
      if (g.winner && (g.myColor === 'w' || g.myColor === 'b')) outcome = g.winner === g.myColor ? 'win' : 'loss';
      else if (g.winner) outcome = 'decisive';
      const modeIcon = { online: '🌐', bot: '🤖', local: '👥' }[g.mode] || '♟';
      const row = h('div', { class: 'arch-row ' + outcome },
        h('span', { class: 'arch-mode', title: g.mode }, modeIcon),
        h('span', { class: 'arch-players' },
          h('span', null, h('span', { class: 'king-ico w' }), ' ', g.white.name || 'White', g.white.rating ? ` (${g.white.rating})` : ''),
          h('span', null, h('span', { class: 'king-ico b' }), ' ', g.black.name || 'Black', g.black.rating ? ` (${g.black.rating})` : '')),
        h('span', { class: 'arch-result' }, h('b', null, g.result.replace(/1\/2/g, '½')), h('small', null, g.reason)),
        h('span', { class: 'arch-meta muted small' }, `${Math.ceil(g.moves / 2)} moves`, h('br'), new Date(g.date).toLocaleDateString()),
        h('span', { class: 'arch-actions' },
          h('button', { class: 'btn primary small', onclick: () => openAnalysis(g.pgn, { players: { w: { name: g.white.name, rating: g.white.rating }, b: { name: g.black.name, rating: g.black.rating } }, myColor: g.myColor, review: true }) }, 'Review'),
          h('button', { class: 'btn small', onclick: () => download(`gambit-${g.id}.pgn`, g.pgn) }, 'PGN')));
      table.appendChild(row);
    }
    el.appendChild(table);
    el.appendChild(h('button', { class: 'btn ghost', onclick: () => confirmDo('Delete all saved games?', () => { store.del('archive'); renderArchive(); }) }, 'Clear history'));
  }

  /* ----------------------------------------------------------- settings */

  function settingsDialog() {
    const themes = h('div', { class: 'theme-grid' });
    for (const [k, t] of Object.entries(THEMES)) {
      const b = h('button', { class: 'theme-btn' + (settings.theme === k ? ' active' : ''), title: t.name },
        h('span', { class: 'tb-sq', style: { background: `linear-gradient(135deg, ${t.light} 50%, ${t.dark} 50%)` } }), h('small', null, t.name));
      b.addEventListener('click', () => { settings.theme = k; saveSettings(); $$('.theme-btn', themes).forEach(x => x.classList.toggle('active', x === b)); });
      themes.appendChild(b);
    }
    const toggle = (key, label) => {
      const i = h('input', { type: 'checkbox' }); i.checked = !!settings[key];
      i.addEventListener('change', () => { settings[key] = i.checked; saveSettings(); board.refreshSettings(); render({ animate: false }); });
      return h('label', { class: 'set-row' }, h('span', null, label), h('span', { class: 'switch' }, i, h('span')));
    };
    const speed = h('select', { class: 'select' });
    for (const [v, l] of [[0, 'None'], [100, 'Fast'], [160, 'Normal'], [260, 'Slow']]) { const o = h('option', { value: v }, l); if (+v === settings.animMs) o.selected = true; speed.appendChild(o); }
    speed.addEventListener('change', () => { settings.animMs = +speed.value; saveSettings(); });
    modal(h('div', { class: 'form settings' },
      h('h3', null, 'Settings'),
      h('div', { class: 'section-label' }, 'Board'), themes,
      toggle('sound', 'Sounds'),
      toggle('showLegal', 'Show legal moves'),
      toggle('showCoords', 'Show coordinates'),
      toggle('highlightLast', 'Highlight last move'),
      toggle('premoves', 'Allow premoves'),
      toggle('autoQueen', 'Always promote to queen'),
      h('label', { class: 'set-row' }, h('span', null, 'Piece animation'), speed),
      h('p', { class: 'muted small' }, 'Tips: right-click and drag to draw arrows (Shift/Alt/Ctrl for colours). Press F to flip the board, arrow keys to step through moves.')
    ));
  }
  $('#btn-settings').addEventListener('click', settingsDialog);

  /* ===================================================================
   * Routing
   * =================================================================== */

  let pendingJoin = null;
  let suppressRoute = false;

  function showView(name) {
    $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  }
  function setNav(route) {
    $$('.nav-link[data-route]').forEach(a => a.classList.toggle('active', a.dataset.route === route));
  }

  function route() {
    if (suppressRoute) { suppressRoute = false; const r = (location.hash.slice(2).split(/[/?]/)[0]) || 'home'; setNav(r); showView('play'); return; }
    const hash = location.hash.replace(/^#\/?/, '');
    const [pathPart, query] = hash.split('?');
    const parts = pathPart.split('/');
    const r = parts[0] || 'home';
    setNav(r);
    // leaving a spectated game
    if (G.mode === 'watch' && r !== 'watch') Net.send('unwatch', {});

    if (r === 'home' || ['online', 'join', 'watch', 'leaderboard'].includes(r)) { setNav('home'); showView('home'); stopEngineWork(); return; }
    if (r === 'archive') { showView('archive'); renderArchive(); return; }
    if (r === 'leaderboard') { showView('leaderboard'); renderLeaderboard(null); Net.send('leaderboard', { category: lbCat }); return; }

    showView('play');
    if (r === 'bots') {
      if (G.mode === 'bot') { showGamePanel(); render({ animate: false }); return; }
      const saved = store.get('botgame', null);
      if (saved && saved.pgn && saved.pgn.includes('1.')) startBotGame(saved.botId, saved.color, saved.assisted, saved.tc, saved);
      else showBotSetup();
    } else if (r === 'local') {
      if (G.mode === 'local') { showGamePanel(); render({ animate: false }); return; }
      const saved = store.get('localgame', null);
      if (saved && saved.opts) { store.del('localgame'); startLocalGame(saved.opts, saved); }
      else showLocalSetup();
    } else if (r === 'analysis') {
      if (G.mode === 'analysis') { showAnalysisPanel(); render({ animate: false }); return; }
      openAnalysis(null);
    } else if (r === 'online') {
      if ((G.mode === 'online') && G.online) { showGamePanel(); render({ animate: false }); return; }
      if (Online.game && !Online.game.result) { loadOnlineGame(Online.game); return; }
      showLobby(query && query.includes('friend') ? 'friend' : undefined);
    } else if (r === 'join') {
      const code = parts[1];
      pendingJoin = code;
      showLobby('friend');
      if (Net.connected && Net.player) { Net.send('joinChallenge', { code }); pendingJoin = null; }
      history.replaceState(null, '', '#/online');
      setNav('online');
    } else if (r === 'watch') {
      Net.send('watch', { gameId: parts[1] });
      setNav('online');
    } else {
      showView('home');
    }
  }
  window.addEventListener('hashchange', route);

  /* ------------------------------------------------- home demo board */

  function homeDemo() {
    const el = $('#home-board');
    const demo = new window.Board(el, { settings: () => Object.assign({}, settings, { showCoords: false, animMs: 300 }) });
    // a famous 19th-century miniature, replayed on loop
    const moves = 'e4 e5 Nf3 d6 d4 Bg4 dxe5 Bxf3 Qxf3 dxe5 Bc4 Nf6 Qb3 Qe7 Nc3 c6 Bg5 b5 Nxb5 cxb5 Bxb5+ Nbd7 O-O-O Rd8 Rxd7 Rxd7 Rd1 Qe6 Bxd7+ Nxd7 Qb8+ Nxb8 Rd8#'.split(' ');
    let c = new Chess(), i = 0;
    demo.set({ fen: c.fen(), animate: false });
    setInterval(() => {
      if (!$('#view-home').classList.contains('active')) return;
      if (i >= moves.length) { if (i++ > moves.length + 3) { c = new Chess(); i = 0; demo.set({ fen: c.fen(), lastMove: null, check: null, animate: false }); } return; }
      const m = c.move(moves[i++]);
      demo.set({ fen: c.fen(), lastMove: [m.from, m.to], check: c.inCheck() ? Chess.sqName(c.kings[c.turn]) : null });
    }, 1100);
  }

  /* ================================================================ go */

  homeDemo();

  route();
  window.__gambit = { G, Net, Online, board };
})();
