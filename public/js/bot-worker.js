/*
 * Built-in chess AI (runs in a Web Worker).
 * Alpha-beta negamax with iterative deepening, quiescence search, MVV-LVA + killer
 * move ordering and tapered piece-square evaluation. Strength is tuned down for the
 * beginner bots with random noise and deliberate blunders.
 */
/* global Chess */
importScripts('chess.js');

const VAL = { p: 100, n: 320, b: 330, r: 500, q: 900, k: 0 };

// piece-square tables from white's point of view, index 0 = a8
const PST = {
  p: [0, 0, 0, 0, 0, 0, 0, 0, 50, 50, 50, 50, 50, 50, 50, 50, 10, 10, 20, 30, 30, 20, 10, 10, 5, 5, 10, 25, 25, 10, 5, 5, 0, 0, 0, 20, 20, 0, 0, 0, 5, -5, -10, 0, 0, -10, -5, 5, 5, 10, 10, -20, -20, 10, 10, 5, 0, 0, 0, 0, 0, 0, 0, 0],
  n: [-50, -40, -30, -30, -30, -30, -40, -50, -40, -20, 0, 0, 0, 0, -20, -40, -30, 0, 10, 15, 15, 10, 0, -30, -30, 5, 15, 20, 20, 15, 5, -30, -30, 0, 15, 20, 20, 15, 0, -30, -30, 5, 10, 15, 15, 10, 5, -30, -40, -20, 0, 5, 5, 0, -20, -40, -50, -40, -30, -30, -30, -30, -40, -50],
  b: [-20, -10, -10, -10, -10, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 10, 10, 5, 0, -10, -10, 5, 5, 10, 10, 5, 5, -10, -10, 0, 10, 10, 10, 10, 0, -10, -10, 10, 10, 10, 10, 10, 10, -10, -10, 5, 0, 0, 0, 0, 5, -10, -20, -10, -10, -10, -10, -10, -10, -20],
  r: [0, 0, 0, 0, 0, 0, 0, 0, 5, 10, 10, 10, 10, 10, 10, 5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, -5, 0, 0, 0, 0, 0, 0, -5, 0, 0, 0, 5, 5, 0, 0, 0],
  q: [-20, -10, -10, -5, -5, -10, -10, -20, -10, 0, 0, 0, 0, 0, 0, -10, -10, 0, 5, 5, 5, 5, 0, -10, -5, 0, 5, 5, 5, 5, 0, -5, 0, 0, 5, 5, 5, 5, 0, -5, -10, 5, 5, 5, 5, 5, 0, -10, -10, 0, 5, 0, 0, 0, 0, -10, -20, -10, -10, -5, -5, -10, -10, -20],
  k: [-30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -30, -40, -40, -50, -50, -40, -40, -30, -20, -30, -30, -40, -40, -30, -30, -20, -10, -20, -20, -20, -20, -20, -20, -10, 20, 20, 0, 0, 0, 0, 20, 20, 20, 30, 10, 0, 0, 10, 30, 20],
  kEnd: [-50, -40, -30, -20, -20, -30, -40, -50, -30, -20, -10, 0, 0, -10, -20, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 30, 40, 40, 30, -10, -30, -30, -10, 20, 30, 30, 20, -10, -30, -30, -30, 0, 0, 0, 0, -30, -30, -50, -30, -30, -30, -30, -30, -30, -50]
};
const PHASE = { p: 0, n: 1, b: 1, r: 2, q: 4, k: 0 };
const MATE = 100000;

function evaluate(c) {
  // returns score from the side-to-move's perspective
  const b = c.board;
  let mg = 0, eg = 0, phase = 0, wb = 0, bb = 0;
  for (let s = 0; s < 128; s++) {
    if (s & 0x88) { s += 7; continue; }
    const p = b[s];
    if (!p) continue;
    const white = p < 'a';
    const t = white ? p.toLowerCase() : p;
    const idx = white ? (s >> 4) * 8 + (s & 7) : (7 - (s >> 4)) * 8 + (s & 7);
    const sign = white ? 1 : -1;
    phase += PHASE[t];
    if (t === 'b') { if (white) wb++; else bb++; }
    if (t === 'k') {
      mg += sign * PST.k[idx];
      eg += sign * PST.kEnd[idx];
    } else {
      const v = VAL[t] + PST[t][idx];
      mg += sign * v;
      eg += sign * (t === 'p' ? VAL.p + PST.p[idx] * 1.5 : v);
    }
  }
  if (wb >= 2) { mg += 30; eg += 50; }
  if (bb >= 2) { mg -= 30; eg -= 50; }
  phase = Math.min(phase, 24);
  const score = (mg * phase + eg * (24 - phase)) / 24;
  return c.turn === 'w' ? score : -score;
}

let nodes = 0, deadline = 0, stopped = false;
let killers = [];

function orderScore(m, ply, pvMove) {
  if (pvMove && m.from === pvMove.from && m.to === pvMove.to && m.promo === pvMove.promo) return 1e6;
  let s = 0;
  if (m.captured) s += 10000 + VAL[m.captured.toLowerCase()] * 10 - VAL[m.piece.toLowerCase()];
  if (m.promo) s += 9000 + VAL[m.promo.toLowerCase()];
  const k = killers[ply];
  if (k && !m.captured) {
    if (k[0] && k[0].from === m.from && k[0].to === m.to) s += 5000;
    else if (k[1] && k[1].from === m.from && k[1].to === m.to) s += 4000;
  }
  return s;
}

function sortMoves(moves, ply, pvMove) {
  for (const m of moves) m._s = orderScore(m, ply, pvMove);
  moves.sort((a, b) => b._s - a._s);
  return moves;
}

function quiesce(c, alpha, beta, qdepth) {
  nodes++;
  const stand = evaluate(c);
  if (stand >= beta) return beta;
  if (stand > alpha) alpha = stand;
  if (qdepth > 6) return alpha;
  const us = c.turn, them = us === 'w' ? 'b' : 'w';
  const moves = sortMoves(c._pseudo(true), 0, null);
  for (const m of moves) {
    // delta pruning
    if (m.captured && !m.promo && stand + VAL[m.captured.toLowerCase()] + 200 < alpha) continue;
    c._make(m);
    if (c.attacked(c.kings[us], them)) { c._unmake(); continue; }
    const score = -quiesce(c, -beta, -alpha, qdepth + 1);
    c._unmake();
    if (score >= beta) return beta;
    if (score > alpha) alpha = score;
  }
  return alpha;
}

function search(c, depth, alpha, beta, ply) {
  if ((nodes & 2047) === 0 && Date.now() > deadline) stopped = true;
  if (stopped) return 0;
  if (c.half >= 100) return 0;
  const us = c.turn, them = us === 'w' ? 'b' : 'w';
  const inCheck = c.attacked(c.kings[us], them);
  if (inCheck) depth++; // check extension
  if (depth <= 0) return quiesce(c, alpha, beta, 0);
  nodes++;
  const moves = sortMoves(c._pseudo(false), ply, null);
  let legal = 0;
  for (const m of moves) {
    c._make(m);
    if (c.attacked(c.kings[us], them)) { c._unmake(); continue; }
    legal++;
    const score = -search(c, depth - 1, -beta, -alpha, ply + 1);
    c._unmake();
    if (stopped) return 0;
    if (score >= beta) {
      if (!m.captured) {
        const k = killers[ply] || (killers[ply] = []);
        if (!k[0] || k[0].from !== m.from || k[0].to !== m.to) { k[1] = k[0]; k[0] = m; }
      }
      return beta;
    }
    if (score > alpha) alpha = score;
  }
  if (!legal) return inCheck ? -MATE + ply : 0;
  return alpha;
}

function toUci(m) {
  return Chess.sqName(m.from) + Chess.sqName(m.to) + (m.promo ? m.promo.toLowerCase() : '');
}

function think(opts) {
  const c = new Chess(opts.fen);
  const legal = c.legalMovesRaw();
  if (!legal.length) return { uci: null };
  if (legal.length === 1) return { uci: toUci(legal[0]), forced: true };

  // deliberately random moves for the weakest bots
  if (Math.random() < (opts.random || 0)) {
    // weak players still like captures
    const caps = legal.filter(m => m.captured);
    const pool = caps.length && Math.random() < 0.5 ? caps : legal;
    return { uci: toUci(pool[Math.floor(Math.random() * pool.length)]), random: true };
  }

  nodes = 0; stopped = false; killers = [];
  deadline = Date.now() + (opts.timeMs || 1000);
  const maxDepth = opts.depth || 4;
  let scored = legal.map(m => ({ m, score: 0 }));
  let best = null;

  for (let d = 1; d <= maxDepth; d++) {
    const results = [];
    let alpha = -Infinity;
    // search best-from-previous-iteration first
    for (const entry of scored) {
      const m = entry.m;
      c._make(m);
      // full window at root so every move gets an exact-ish score (needed for noise-based play)
      const score = -search(c, d - 1, -MATE - 1, MATE + 1, 1);
      c._unmake();
      if (stopped) break;
      results.push({ m, score });
      if (score > alpha) alpha = score;
    }
    if (stopped) {
      // partial iteration: fall back to the last completed depth
      if (!best) {
        results.sort((a, b) => b.score - a.score);
        best = results[0] || { m: legal[0], score: 0 };
        if (results.length) scored = results;
      }
      break;
    }
    results.sort((a, b) => b.score - a.score);
    scored = results;
    best = results[0];
    if (Math.abs(best.score) > MATE - 100) break; // found a mate
    if (Date.now() > deadline) break;
  }

  // humanise: add noise to root scores, sometimes blunder
  let choice = best;
  const noise = opts.noise || 0;
  if (noise > 0 && Math.abs(best.score) < MATE - 100) {
    let top = -Infinity;
    for (const e of scored) {
      const v = e.score + (Math.random() * 2 - 1) * noise;
      if (v > top) { top = v; choice = e; }
    }
  }
  if (opts.blunder && Math.random() < opts.blunder && scored.length > 2) {
    // pick from the bottom two-thirds of moves — a believable mistake, not always a total disaster
    const start = Math.floor(scored.length / 3);
    choice = scored[start + Math.floor(Math.random() * (scored.length - start))];
  }
  return { uci: toUci(choice.m), score: choice.score, nodes };
}

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.cmd === 'think') {
    const r = think(msg);
    self.postMessage(Object.assign({ id: msg.id }, r));
  } else if (msg.cmd === 'eval') {
    // quick static-ish evaluation from white's point of view
    const c = new Chess(msg.fen);
    nodes = 0; stopped = false; killers = []; deadline = Date.now() + 300;
    let s = quiesce(c, -MATE, MATE, 0);
    if (c.turn === 'b') s = -s;
    self.postMessage({ id: msg.id, score: s });
  }
};
