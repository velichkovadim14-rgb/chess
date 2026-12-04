// End-to-end test of the online server: matchmaking, moves, clocks, mate, ratings, friend invites.
process.env.PORT = '0';
process.env.DATA_DIR = require('path').join(require('os').tmpdir(), 'gambit-test-' + process.pid);
const assert = require('assert');
const WebSocket = require('ws');
const { server } = require('../server.js');

function client(port) {
  const ws = new WebSocket('ws://localhost:' + port);
  const inbox = [];
  const waiters = [];
  ws.on('message', (d) => {
    const m = JSON.parse(d);
    const i = waiters.findIndex(w => w.type === m.type && (!w.pred || w.pred(m)));
    if (i >= 0) waiters.splice(i, 1)[0].resolve(m); else inbox.push(m);
  });
  return {
    ws,
    open: new Promise(r => ws.on('open', r)),
    send: (type, data) => ws.send(JSON.stringify(Object.assign({ type }, data))),
    next(type, pred) {
      const i = inbox.findIndex(m => m.type === type && (!pred || pred(m)));
      if (i >= 0) return Promise.resolve(inbox.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        waiters.push({ type, pred, resolve });
        setTimeout(() => reject(new Error('timeout waiting for ' + type)), 4000);
      });
    }
  };
}

(async () => {
  await new Promise(r => server.listen(0, r));
  const port = server.address().port;
  const a = client(port), b = client(port);
  await a.open; await b.open;
  a.send('hello', { name: 'Alice' }); b.send('hello', { name: 'Bob' });
  const wa = await a.next('welcome'), wb = await b.next('welcome');
  assert.strictEqual(wa.player.name, 'Alice');

  a.send('seek', { tc: '3+2' }); b.send('seek', { tc: '3+2' });
  const ga = (await a.next('gameStart')).game, gb = (await b.next('gameStart')).game;
  assert.strictEqual(ga.id, gb.id);
  const white = ga.you === 'w' ? a : b, black = ga.you === 'w' ? b : a;
  const id = ga.id;

  // illegal and out-of-turn moves are rejected
  black.send('move', { gameId: id, uci: 'e7e5' });
  assert.strictEqual((await black.next('moveRejected')).message, 'Not your turn');
  white.send('move', { gameId: id, uci: 'e2e5' });
  assert.strictEqual((await white.next('moveRejected')).message, 'Illegal move');

  // fool's mate: 1.f3 e5 2.g4 Qh4#
  const seq = [[white, 'f2f3'], [black, 'e7e5'], [white, 'g2g4'], [black, 'd8h4']];
  for (const [who, uci] of seq) {
    who.send('move', { gameId: id, uci });
    const m = await (who === white ? black : white).next('move', x => x.uci === uci);
    assert.strictEqual(m.uci, uci);
  }
  const over = await white.next('gameOver');
  assert.strictEqual(over.result, '0-1');
  assert.strictEqual(over.reason, 'checkmate');
  assert(over.ratingDiff.b > 0 && over.ratingDiff.w < 0, 'ratings updated');

  // rematch swaps colours
  white.send('rematch', { gameId: id }); black.send('rematch', { gameId: id });
  const r1 = (await white.next('gameStart')).game;
  assert.strictEqual(r1.you, 'b');
  white.send('resign', { gameId: r1.id }); // before 2 moves = abort
  assert.strictEqual((await black.next('gameOver', m => m.gameId === r1.id)).reason, 'aborted');

  // friend invite
  a.send('createChallenge', { tc: '5+0', color: 'w' });
  const ch = await a.next('challengeCreated');
  b.send('joinChallenge', { code: ch.code });
  const fg = (await a.next('gameStart', m => m.game.tc === '5+0')).game;
  assert.strictEqual(fg.you, 'w');
  assert.strictEqual(fg.rated, false);

  // draw offer / accept after a couple of moves
  a.send('move', { gameId: fg.id, uci: 'e2e4' }); await b.next('move', m => m.uci === 'e2e4');
  b.send('move', { gameId: fg.id, uci: 'e7e5' }); await a.next('move', m => m.uci === 'e7e5');
  a.send('offerDraw', { gameId: fg.id });
  await b.next('drawOffer');
  b.send('acceptDraw', { gameId: fg.id });
  const d = await a.next('gameOver', m => m.gameId === fg.id);
  assert.strictEqual(d.result, '1/2-1/2');

  // reconnect with token restores identity
  const c = client(port); await c.open;
  c.send('hello', { token: wa.token });
  const wc = await c.next('welcome');
  assert.strictEqual(wc.player.id, wa.player.id);

  console.log('server: all tests passed');
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
