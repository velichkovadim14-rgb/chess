const assert = require('assert');
const Chess = require('../public/js/chess.js');
const cases = [
  [Chess.START_FEN, [20, 400, 8902, 197281]],
  ['r3k2r/p1ppqpb1/bn2pnp1/3PN3/1p2P3/2N2Q1p/PPPBBPPP/R3K2R w KQkq - 0 1', [48, 2039, 97862]],
  ['8/2p5/3p4/KP5r/1R3p1k/8/4P1P1/8 w - - 0 1', [14, 191, 2812, 43238]],
  ['r3k2r/Pppp1ppp/1b3nbN/nP6/BBP1P3/q4N2/Pp1P2PP/R2Q1RK1 w kq - 0 1', [6, 264, 9467]],
  ['rnbq1k1r/pp1Pbppp/2p5/8/2B5/8/PPP1NnPP/RNBQK2R w KQ - 1 8', [44, 1486, 62379]],
];
for (const [fen, counts] of cases) {
  const c = new Chess(fen);
  counts.forEach((n, i) => assert.strictEqual(c.perft(i + 1), n, `${fen} depth ${i + 1}`));
  assert.strictEqual(c.fen(), new Chess(fen).fen());
}
// SAN / mate / draws
let c = new Chess();
['e4', 'e5', 'Qh5', 'Nc6', 'Bc4', 'Nf6', 'Qxf7#'].forEach(m => assert(c.move(m), m));
assert(c.isCheckmate()); assert.strictEqual(c.gameStatus().result, '1-0');
c = new Chess(); ['Nf3','Nf6','Ng1','Ng8','Nf3','Nf6','Ng1','Ng8'].forEach(m => c.move(m));
assert(c.isThreefold());
c = new Chess('7k/5Q2/6K1/8/8/8/8/8 b - - 0 1'); assert(c.isStalemate());
c = new Chess('8/8/4k3/8/8/2B5/4K3/8 w - - 0 1'); assert(c.isInsufficientMaterial());
c = new Chess('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1'); assert(c.moves().includes('O-O-O'));
c = new Chess('4k3/8/8/8/8/8/8/R3K2R w KQ - 0 1'); assert(c.move('e1g1').san === 'O-O');
c = new Chess('8/P7/8/8/8/8/8/k6K w - - 0 1'); assert.strictEqual(c.move('a8=N').san, 'a8=N');
c = new Chess('k7/8/8/8/8/8/8/1R1R3K w - - 0 1'); assert(c.moves().includes('Rbc1'));
c = new Chess(); c.loadPgn('[White "a"]\n1. e4 {hi} e5 (1... c5) 2. Nf3 Nc6 3. Bb5 a6 *'); assert.strictEqual(c.history().length, 6);
const p = c.pgn(); const d = new Chess(); d.loadPgn(p); assert.strictEqual(d.fen(), c.fen());
console.log('chess.js: all tests passed');
