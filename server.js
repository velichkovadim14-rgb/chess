/*
 * Gambit — chess server.
 * Serves the web app and runs real-time online games over WebSockets.
 * The server is authoritative: it validates every move and runs the clocks.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const Chess = require('./public/js/chess.js');

const PORT = parseInt(process.env.PORT || '3000', 10);
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const PLAYERS_FILE = path.join(DATA_DIR, 'players.json');

const FIRST_MOVE_TIMEOUT = 30 * 1000;   // abort if a player doesn't make their first move
const ABANDON_TIMEOUT = 60 * 1000;      // lose if disconnected this long during a game
const START_RATING = 1200;

/* ====================================================================== static */

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json',
  '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8', '.webmanifest': 'application/manifest+json'
};

const server = http.createServer((req, res) => {
  let urlPath;
  try { urlPath = decodeURIComponent(new URL(req.url, 'http://x').pathname); }
  catch { res.writeHead(400); return res.end('Bad request'); }

  if (urlPath === '/healthz') { res.writeHead(200, { 'Content-Type': 'text/plain' }); return res.end('ok'); }
  if (urlPath === '/api/stats') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(stats()));
  }

  if (urlPath === '/' || !path.extname(urlPath)) urlPath = '/index.html';
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end('Forbidden'); }

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(file);
    const headers = { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Content-Length': st.size };
    // engine files and pieces are big and static; app code should refresh quickly
    headers['Cache-Control'] = /\/(engine|pieces)\//.test(file) ? 'public, max-age=604800' : 'no-cache';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
});

/* ===================================================================== players */

let players = {};          // token -> player record (persisted)
const byId = new Map();    // public id -> player record

function loadPlayers() {
  try {
    players = JSON.parse(fs.readFileSync(PLAYERS_FILE, 'utf8'));
    for (const p of Object.values(players)) byId.set(p.id, p);
    console.log(`Loaded ${byId.size} players`);
  } catch { players = {}; }
}

let saveTimer = null;
function savePlayers() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      const tmp = PLAYERS_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(players));
      fs.renameSync(tmp, PLAYERS_FILE);
    } catch (e) { console.error('Could not save players:', e.message); }
  }, 1000);
}

function randomId(n) { return crypto.randomBytes(n).toString('base64url').replace(/[-_]/g, '').slice(0, n); }

function cleanName(name) {
  name = String(name || '').replace(/[^\w\- .]/g, '').trim().slice(0, 20);
  return name.length >= 2 ? name : null;
}

function getOrCreatePlayer(token, name) {
  let p = token && typeof token === 'string' && players[token];
  if (!p) {
    token = randomId(24);
    p = {
      id: randomId(8),
      name: cleanName(name) || 'Guest' + Math.floor(1000 + Math.random() * 9000),
      ratings: { bullet: START_RATING, blitz: START_RATING, rapid: START_RATING, classical: START_RATING },
      games: { bullet: 0, blitz: 0, rapid: 0, classical: 0 },
      record: { win: 0, loss: 0, draw: 0 },
      created: Date.now()
    };
    players[token] = p;
    byId.set(p.id, p);
    savePlayers();
  }
  return { token, p };
}

function publicPlayer(p) {
  return { id: p.id, name: p.name, ratings: p.ratings, record: p.record };
}

/* ================================================================ live state */

const sessions = new Map();   // player id -> { sockets:Set, gameId, seek, challengeCode, disconnectTimer }
const games = new Map();      // game id -> game
const challenges = new Map(); // code -> { code, creator, tc, color, created }
let seeks = [];               // [{ playerId, tc, rating, since }]

function session(id) {
  let s = sessions.get(id);
  if (!s) { s = { sockets: new Set(), gameId: null, seek: null, challengeCode: null, disconnectTimer: null }; sessions.set(id, s); }
  return s;
}

function isOnline(id) { const s = sessions.get(id); return !!(s && s.sockets.size); }

function send(ws, type, data) {
  if (ws.readyState === 1) ws.send(JSON.stringify(Object.assign({ type }, data || {})));
}
function sendTo(playerId, type, data) {
  const s = sessions.get(playerId);
  if (s) for (const ws of s.sockets) send(ws, type, data);
}

function stats() {
  let playing = 0;
  for (const g of games.values()) if (!g.result) playing += 2;
  let online = 0;
  for (const s of sessions.values()) if (s.sockets.size) online++;
  return { online, playing, seeking: seeks.length, games: Math.floor(playing / 2) };
}

/* ========================================================== time controls */

const TIME_CONTROLS = ['1+0', '1+1', '2+1', '3+0', '3+2', '5+0', '5+3', '10+0', '10+5', '15+10', '30+0', '30+20'];

function parseTc(tc) {
  const m = /^(\d+)\+(\d+)$/.exec(tc || '');
  if (!m) return null;
  const base = parseInt(m[1], 10), inc = parseInt(m[2], 10);
  if (base < 1 || base > 180 || inc > 60) return null;
  return { base: base * 60000, inc: inc * 1000, label: tc };
}

function category(tc) {
  const t = parseTc(tc);
  const est = t.base / 1000 + 40 * t.inc / 1000;  // estimated game duration in seconds
  if (est < 180) return 'bullet';
  if (est < 600) return 'blitz';
  if (est < 1800) return 'rapid';
  return 'classical';
}

/* ================================================================= games */

function createGame(whiteId, blackId, tc, rated) {
  const id = randomId(10);
  const t = parseTc(tc);
  const g = {
    id, tc, rated, category: category(tc),
    white: whiteId, black: blackId,
    chess: new Chess(),
    moves: [],
    clocks: { w: t.base, b: t.base },
    inc: t.inc,
    turnStart: Date.now(),
    timer: null,
    result: null, reason: null,
    drawOffer: null,
    rematch: { w: false, b: false },
    chat: [],
    spectators: new Set(),
    created: Date.now(),
    ratingsBefore: { w: byId.get(whiteId).ratings[category(tc)], b: byId.get(blackId).ratings[category(tc)] },
    ratingDiff: null
  };
  games.set(id, g);
  session(whiteId).gameId = id;
  session(blackId).gameId = id;
  for (const pid of [whiteId, blackId]) { cancelSeek(pid); cancelChallenge(pid); }
  scheduleTimer(g);
  for (const pid of [whiteId, blackId]) sendTo(pid, 'gameStart', { game: gameState(g, pid) });
  broadcastStats();
  return g;
}

function colorOf(g, pid) { return g.white === pid ? 'w' : g.black === pid ? 'b' : null; }

/** remaining time for both sides, accounting for the clock currently running */
function liveClocks(g) {
  const c = { w: g.clocks.w, b: g.clocks.b };
  if (!g.result && g.moves.length >= 2) {
    const turn = g.chess.turn;
    c[turn] = Math.max(0, c[turn] - (Date.now() - g.turnStart));
  }
  return c;
}

function gameState(g, viewerId) {
  const w = byId.get(g.white), b = byId.get(g.black);
  return {
    id: g.id, tc: g.tc, rated: g.rated, category: g.category,
    white: { id: w.id, name: w.name, rating: g.ratingsBefore.w, online: isOnline(w.id) },
    black: { id: b.id, name: b.name, rating: g.ratingsBefore.b, online: isOnline(b.id) },
    you: colorOf(g, viewerId),
    moves: g.moves.map(m => m.uci),
    fen: g.chess.fen(),
    clocks: liveClocks(g),
    clockRunning: !g.result && g.moves.length >= 2,
    firstMoveDeadline: !g.result && g.moves.length < 2 ? g.turnStart + FIRST_MOVE_TIMEOUT : null,
    result: g.result, reason: g.reason, ratingDiff: g.ratingDiff,
    drawOffer: g.drawOffer,
    rematch: g.rematch,
    chat: g.chat.slice(-50),
    serverTime: Date.now()
  };
}

function toGame(g, type, data, exceptId) {
  for (const pid of [g.white, g.black]) if (pid !== exceptId) sendTo(pid, type, data);
  for (const ws of g.spectators) send(ws, type, data);
}

function scheduleTimer(g) {
  clearTimeout(g.timer);
  if (g.result) return;
  if (g.moves.length < 2) {
    // first-move timeout → abort
    g.timer = setTimeout(() => {
      if (!g.result && g.moves.length < 2) endGame(g, null, 'aborted');
    }, Math.max(0, g.turnStart + FIRST_MOVE_TIMEOUT - Date.now()) + 50);
    return;
  }
  const turn = g.chess.turn;
  const remaining = liveClocks(g)[turn];
  g.timer = setTimeout(() => checkFlag(g), remaining + 30);
}

function checkFlag(g) {
  if (g.result || g.moves.length < 2) return;
  const turn = g.chess.turn;
  if (liveClocks(g)[turn] > 0) return scheduleTimer(g);
  g.clocks[turn] = 0;
  const other = turn === 'w' ? 'b' : 'w';
  if (!g.chess.canMate(other)) endGame(g, null, 'timeout vs insufficient material');
  else endGame(g, other, 'timeout');
}

function applyMove(g, pid, uci) {
  if (g.result) return 'Game is over';
  const color = colorOf(g, pid);
  if (!color) return 'You are not playing in this game';
  if (g.chess.turn !== color) return 'Not your turn';

  // flag check before accepting the move
  const now = Date.now();
  if (g.moves.length >= 2) {
    const left = g.clocks[color] - (now - g.turnStart);
    if (left <= 0) { checkFlag(g); return 'Time is up'; }
  }

  const mv = g.chess.move(uci);
  if (!mv) return 'Illegal move';

  if (g.moves.length >= 2) {
    g.clocks[color] = Math.max(0, g.clocks[color] - (now - g.turnStart)) + g.inc;
  }
  g.moves.push({ uci: mv.uci, san: mv.san, t: now });
  g.turnStart = now;
  if (g.drawOffer && g.drawOffer !== color) g.drawOffer = null; // moving declines a pending offer

  toGame(g, 'move', {
    gameId: g.id, uci: mv.uci, san: mv.san, ply: g.moves.length,
    clocks: liveClocks(g), clockRunning: g.moves.length >= 2,
    firstMoveDeadline: g.moves.length < 2 ? g.turnStart + FIRST_MOVE_TIMEOUT : null,
    drawOffer: g.drawOffer, serverTime: now
  });

  const st = g.chess.gameStatus();
  if (st.over) endGame(g, st.winner, st.reason);
  else scheduleTimer(g);
  return null;
}

function expected(a, b) { return 1 / (1 + Math.pow(10, (b - a) / 400)); }

function endGame(g, winner, reason) {
  if (g.result) return;
  clearTimeout(g.timer);
  if (g.moves.length >= 2 && !g.result) {
    const turn = g.chess.turn;
    g.clocks[turn] = Math.max(0, g.clocks[turn] - (Date.now() - g.turnStart));
  }
  g.result = reason === 'aborted' ? '*' : winner === 'w' ? '1-0' : winner === 'b' ? '0-1' : '1/2-1/2';
  g.reason = reason;
  g.drawOffer = null;

  const w = byId.get(g.white), b = byId.get(g.black);
  if (reason !== 'aborted') {
    const score = winner === 'w' ? 1 : winner === 'b' ? 0 : 0.5;
    w.record[score === 1 ? 'win' : score === 0 ? 'loss' : 'draw']++;
    b.record[score === 0 ? 'win' : score === 1 ? 'loss' : 'draw']++;
    if (g.rated) {
      const cat = g.category;
      const ra = w.ratings[cat], rb = b.ratings[cat];
      const ka = w.games[cat] < 20 ? 40 : 20, kb = b.games[cat] < 20 ? 40 : 20;
      const dw = Math.round(ka * (score - expected(ra, rb)));
      const db = Math.round(kb * ((1 - score) - expected(rb, ra)));
      w.ratings[cat] = Math.max(100, ra + dw);
      b.ratings[cat] = Math.max(100, rb + db);
      w.games[cat]++; b.games[cat]++;
      g.ratingDiff = { w: w.ratings[cat] - ra, b: b.ratings[cat] - rb, newW: w.ratings[cat], newB: b.ratings[cat] };
    }
    savePlayers();
  }
  toGame(g, 'gameOver', { gameId: g.id, result: g.result, reason: g.reason, winner, ratingDiff: g.ratingDiff, clocks: g.clocks });
  for (const pid of [g.white, g.black]) {
    sendTo(pid, 'profile', { player: publicPlayer(byId.get(pid)) });
    const s = sessions.get(pid);
    if (s && s.disconnectTimer) { clearTimeout(s.disconnectTimer); s.disconnectTimer = null; }
  }
  broadcastStats();
  // forget finished games after a while (rematch window)
  setTimeout(() => {
    if (games.get(g.id) === g) {
      games.delete(g.id);
      for (const pid of [g.white, g.black]) { const s = sessions.get(pid); if (s && s.gameId === g.id) s.gameId = null; }
    }
  }, 10 * 60 * 1000);
}

/* ================================================================ seeks */

function cancelSeek(pid) {
  const before = seeks.length;
  seeks = seeks.filter(s => s.playerId !== pid);
  const s = sessions.get(pid);
  if (s) s.seek = null;
  if (before !== seeks.length) broadcastStats();
}

function cancelChallenge(pid) {
  const s = sessions.get(pid);
  if (s && s.challengeCode) { challenges.delete(s.challengeCode); s.challengeCode = null; }
}

function tryPair(seek) {
  const cat = category(seek.tc);
  // find the closest-rated opponent in the same time control; the window widens the longer people wait
  let best = null, bestDiff = Infinity;
  for (const o of seeks) {
    if (o.playerId === seek.playerId || o.tc !== seek.tc) continue;
    const waited = Math.max(Date.now() - o.since, Date.now() - seek.since) / 1000;
    const window = 200 + waited * 50;
    const diff = Math.abs(o.rating - seek.rating);
    if (diff <= window && diff < bestDiff) { best = o; bestDiff = diff; }
  }
  if (!best) return false;
  seeks = seeks.filter(s => s !== best && s !== seek);
  const [white, black] = Math.random() < 0.5 ? [seek.playerId, best.playerId] : [best.playerId, seek.playerId];
  createGame(white, black, seek.tc, true);
  void cat;
  return true;
}

// widen pairing windows over time
setInterval(() => {
  for (const s of seeks.slice()) if (seeks.includes(s)) tryPair(s);
}, 2000);

/* ============================================================= websockets */

const wss = new WebSocketServer({ server, maxPayload: 16 * 1024 });

function broadcastStats() {
  const data = stats();
  for (const ws of wss.clients) send(ws, 'stats', data);
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.playerId = null;
  ws.msgCount = 0;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    if (++ws.msgCount > 40) return; // flood guard (reset every second)
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.type !== 'string') return;
    try { handle(ws, msg); }
    catch (e) { console.error('handler error', e); send(ws, 'error', { message: 'Server error' }); }
  });

  ws.on('close', () => {
    for (const g of games.values()) g.spectators.delete(ws);
    const pid = ws.playerId;
    if (!pid) return;
    const s = sessions.get(pid);
    if (!s) return;
    s.sockets.delete(ws);
    if (s.sockets.size) return;
    cancelSeek(pid);
    cancelChallenge(pid);
    const g = s.gameId && games.get(s.gameId);
    if (g && !g.result) {
      toGame(g, 'opponentStatus', { gameId: g.id, color: colorOf(g, pid), online: false, abandonDeadline: Date.now() + ABANDON_TIMEOUT }, pid);
      clearTimeout(s.disconnectTimer);
      s.disconnectTimer = setTimeout(() => {
        s.disconnectTimer = null;
        if (!g.result && !isOnline(pid)) {
          const color = colorOf(g, pid);
          if (g.moves.length < 2) endGame(g, null, 'aborted');
          else endGame(g, color === 'w' ? 'b' : 'w', 'abandonment');
        }
      }, ABANDON_TIMEOUT);
    }
    broadcastStats();
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    ws.msgCount = 0;
  }
}, 1000);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch { /* ignore */ }
  }
}, 25000);

function handle(ws, msg) {
  if (msg.type === 'ping') return send(ws, 'pong', { t: msg.t, serverTime: Date.now() });

  if (msg.type === 'hello') {
    const { token, p } = getOrCreatePlayer(msg.token, msg.name);
    ws.playerId = p.id;
    const s = session(p.id);
    s.sockets.add(ws);
    if (s.disconnectTimer) { clearTimeout(s.disconnectTimer); s.disconnectTimer = null; }
    send(ws, 'welcome', { token, player: publicPlayer(p), timeControls: TIME_CONTROLS, stats: stats() });
    const g = s.gameId && games.get(s.gameId);
    if (g) {
      send(ws, 'gameStart', { game: gameState(g, p.id), resumed: true });
      if (!g.result) toGame(g, 'opponentStatus', { gameId: g.id, color: colorOf(g, p.id), online: true }, p.id);
    }
    if (s.seek) send(ws, 'seeking', { tc: s.seek.tc });
    broadcastStats();
    return;
  }

  // everything else requires a hello first
  const pid = ws.playerId;
  if (!pid) return send(ws, 'error', { message: 'Say hello first' });
  const me = byId.get(pid);
  const s = session(pid);
  const g = msg.gameId ? games.get(msg.gameId) : (s.gameId && games.get(s.gameId));

  switch (msg.type) {
    case 'setName': {
      const n = cleanName(msg.name);
      if (!n) return send(ws, 'error', { message: 'Name must be 2–20 letters, numbers, spaces, dots or dashes' });
      me.name = n; savePlayers();
      sendTo(pid, 'profile', { player: publicPlayer(me) });
      return;
    }

    case 'seek': {
      if (!parseTc(msg.tc)) return send(ws, 'error', { message: 'Unknown time control' });
      const cur = s.gameId && games.get(s.gameId);
      if (cur && !cur.result) return send(ws, 'error', { message: 'Finish your current game first' });
      cancelSeek(pid); cancelChallenge(pid);
      const seek = { playerId: pid, tc: msg.tc, rating: me.ratings[category(msg.tc)], since: Date.now() };
      seeks.push(seek);
      s.seek = seek;
      sendTo(pid, 'seeking', { tc: msg.tc });
      if (!tryPair(seek)) broadcastStats();
      return;
    }

    case 'cancelSeek':
      cancelSeek(pid);
      return sendTo(pid, 'seekCancelled', {});

    case 'createChallenge': {
      if (!parseTc(msg.tc)) return send(ws, 'error', { message: 'Unknown time control' });
      cancelSeek(pid); cancelChallenge(pid);
      let code;
      do { code = randomId(6).toUpperCase(); } while (challenges.has(code));
      const color = ['w', 'b', 'random'].includes(msg.color) ? msg.color : 'random';
      challenges.set(code, { code, creator: pid, tc: msg.tc, color, created: Date.now() });
      s.challengeCode = code;
      return send(ws, 'challengeCreated', { code, tc: msg.tc, color });
    }

    case 'cancelChallenge':
      cancelChallenge(pid);
      return send(ws, 'challengeCancelled', {});

    case 'joinChallenge': {
      const code = String(msg.code || '').toUpperCase();
      const c = challenges.get(code);
      if (!c) return send(ws, 'error', { message: 'That invite link has expired or was already used.' });
      if (c.creator === pid) return send(ws, 'error', { message: 'Send this link to a friend — you can\'t play yourself!' });
      if (!isOnline(c.creator)) { challenges.delete(code); return send(ws, 'error', { message: 'Your friend is no longer online.' }); }
      const cur = s.gameId && games.get(s.gameId);
      if (cur && !cur.result) return send(ws, 'error', { message: 'Finish your current game first' });
      challenges.delete(code);
      session(c.creator).challengeCode = null;
      let creatorWhite = c.color === 'w' ? true : c.color === 'b' ? false : Math.random() < 0.5;
      createGame(creatorWhite ? c.creator : pid, creatorWhite ? pid : c.creator, c.tc, false);
      return;
    }

    case 'move': {
      if (!g) return send(ws, 'error', { message: 'Game not found' });
      if (typeof msg.uci !== 'string' || msg.uci.length > 6) return;
      const err = applyMove(g, pid, msg.uci);
      if (err) send(ws, 'moveRejected', { gameId: g.id, message: err, game: gameState(g, pid) });
      return;
    }

    case 'resign': {
      if (!g || g.result) return;
      const color = colorOf(g, pid);
      if (!color) return;
      if (g.moves.length < 2) return endGame(g, null, 'aborted');
      return endGame(g, color === 'w' ? 'b' : 'w', 'resignation');
    }

    case 'abort': {
      if (!g || g.result || !colorOf(g, pid)) return;
      if (g.moves.length >= 2) return send(ws, 'error', { message: 'Too late to abort — you can resign instead.' });
      return endGame(g, null, 'aborted');
    }

    case 'offerDraw': {
      if (!g || g.result) return;
      const color = colorOf(g, pid);
      if (!color) return;
      if (g.drawOffer && g.drawOffer !== color) return endGame(g, null, 'agreement');
      g.drawOffer = color;
      return toGame(g, 'drawOffer', { gameId: g.id, by: color });
    }

    case 'acceptDraw': {
      if (!g || g.result) return;
      const color = colorOf(g, pid);
      if (color && g.drawOffer && g.drawOffer !== color) endGame(g, null, 'agreement');
      return;
    }

    case 'declineDraw': {
      if (!g || g.result) return;
      const color = colorOf(g, pid);
      if (color && g.drawOffer && g.drawOffer !== color) {
        g.drawOffer = null;
        toGame(g, 'drawDeclined', { gameId: g.id, by: color });
      }
      return;
    }

    case 'rematch': {
      if (!g || !g.result) return;
      const color = colorOf(g, pid);
      if (!color) return;
      const other = color === 'w' ? g.black : g.white;
      const os = sessions.get(other);
      if (os && os.gameId && os.gameId !== g.id) {
        const og = games.get(os.gameId);
        if (og && !og.result) return send(ws, 'error', { message: 'Your opponent has started another game.' });
      }
      g.rematch[color] = true;
      if (g.rematch.w && g.rematch.b) {
        g.rematch = { w: false, b: false };
        // colours swap
        createGame(g.black, g.white, g.tc, g.rated);
      } else {
        toGame(g, 'rematchOffer', { gameId: g.id, by: color });
      }
      return;
    }

    case 'declineRematch': {
      if (!g || !g.result) return;
      const color = colorOf(g, pid);
      if (!color) return;
      g.rematch = { w: false, b: false };
      return toGame(g, 'rematchDeclined', { gameId: g.id, by: color });
    }

    case 'chat': {
      if (!g) return;
      const color = colorOf(g, pid);
      if (!color) return;
      const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return;
      const line = { from: color, name: me.name, text, t: Date.now() };
      g.chat.push(line);
      if (g.chat.length > 200) g.chat.shift();
      for (const p of [g.white, g.black]) sendTo(p, 'chat', { gameId: g.id, line });
      return;
    }

    case 'leaveGame': {
      // client finished looking at a game
      if (g && g.result && s.gameId === g.id) s.gameId = null;
      return;
    }

    case 'liveGames': {
      const list = [];
      for (const lg of games.values()) {
        if (lg.result) continue;
        const w = byId.get(lg.white), b = byId.get(lg.black);
        list.push({ id: lg.id, tc: lg.tc, white: { name: w.name, rating: lg.ratingsBefore.w }, black: { name: b.name, rating: lg.ratingsBefore.b }, moves: lg.moves.length, avg: (lg.ratingsBefore.w + lg.ratingsBefore.b) / 2 });
      }
      list.sort((a, b) => b.avg - a.avg);
      return send(ws, 'liveGames', { games: list.slice(0, 20) });
    }

    case 'watch': {
      const wg = games.get(msg.gameId);
      if (!wg) return send(ws, 'error', { message: 'That game has finished.' });
      for (const og of games.values()) og.spectators.delete(ws);
      wg.spectators.add(ws);
      return send(ws, 'gameStart', { game: gameState(wg, null), spectating: true });
    }

    case 'unwatch':
      for (const og of games.values()) og.spectators.delete(ws);
      return;

    case 'leaderboard': {
      const cat = ['bullet', 'blitz', 'rapid', 'classical'].includes(msg.category) ? msg.category : 'blitz';
      const list = [...byId.values()]
        .filter(p => p.games[cat] > 0)
        .sort((a, b) => b.ratings[cat] - a.ratings[cat])
        .slice(0, 50)
        .map(p => ({ id: p.id, name: p.name, rating: p.ratings[cat], games: p.games[cat], online: isOnline(p.id) }));
      return send(ws, 'leaderboard', { category: cat, players: list });
    }

    default:
      return send(ws, 'error', { message: 'Unknown message: ' + msg.type });
  }
}

/* ================================================================== start */

loadPlayers();
if (require.main === module) {
  server.listen(PORT, () => console.log(`♞ Gambit running at http://localhost:${PORT}`));
}

function shutdown() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.writeFileSync(PLAYERS_FILE, JSON.stringify(players)); } catch { /* ignore */ }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

module.exports = { server, wss };
