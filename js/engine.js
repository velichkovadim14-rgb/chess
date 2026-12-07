/*
 * Engines and bots.
 *  - Stockfish 19 (lite, single-threaded WASM) for the strong bots, hints, the eval bar and game review.
 *  - A built-in alpha-beta engine (bot-worker.js) for the beginner bots and as a fallback.
 */
(function () {
  'use strict';

  /* ------------------------------------------------------------ Stockfish */

  class Stockfish {
    constructor() {
      this.listeners = new Set();
      this.chain = Promise.resolve();
      this.searching = false;
      this.failed = false;
      this.ready = this._init().catch((e) => { this.failed = true; console.warn('Stockfish unavailable:', e); throw e; });
      this.ready.catch(() => {});
    }

    _init() {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Stockfish load timeout')), 30000);
        try {
          this.worker = new Worker((window.GAMBIT_WORKERS && window.GAMBIT_WORKERS.stockfish()) || 'engine/stockfish-19-lite-single.js');
        } catch (e) { clearTimeout(timer); return reject(e); }
        this.worker.onmessage = (e) => {
          const line = typeof e.data === 'string' ? e.data : (e.data && e.data.data) || '';
          for (const l of [...this.listeners]) l(line);
        };
        this.worker.onerror = (e) => { clearTimeout(timer); reject(e); };
        this._waitFor('uciok', () => this.post('uci'))
          .then(() => { this.post('setoption name Hash value 32'); return this._waitFor('readyok', () => this.post('isready')); })
          .then(() => { clearTimeout(timer); resolve(); });
      });
    }

    post(cmd) { this.worker.postMessage(cmd); }

    _waitFor(prefix, start) {
      return new Promise((resolve) => {
        const f = (line) => { if (line.startsWith(prefix)) { this.listeners.delete(f); resolve(line); } };
        this.listeners.add(f);
        if (start) start();
      });
    }

    /** stop the running search (its promise still resolves with the best move so far) */
    stop() { if (this.searching) this.post('stop'); }

    newGame() {
      this.chain = this.chain.then(() => this.ready).then(() => {
        this.post('ucinewgame');
        return this._waitFor('readyok', () => this.post('isready'));
      }).catch(() => {});
      return this.chain;
    }

    /**
     * search(fen, {movetime, depth, elo, multipv, onInfo}) → {bestmove, ponder, lines}
     * lines[i] = {depth, score:{cp|mate} (side-to-move POV), pv:[uci...]}
     */
    search(fen, opts) {
      opts = opts || {};
      const run = () => this.ready.then(() => new Promise((resolve) => {
        const lines = [];
        this.searching = true;
        const onLine = (line) => {
          if (line.startsWith('info') && line.includes(' pv ')) {
            const info = parseInfo(line);
            if (info) {
              lines[(info.multipv || 1) - 1] = info;
              if (opts.onInfo) opts.onInfo(info, lines);
            }
          } else if (line.startsWith('bestmove')) {
            this.listeners.delete(onLine);
            this.searching = false;
            const parts = line.split(/\s+/);
            resolve({ bestmove: parts[1] === '(none)' ? null : parts[1], ponder: parts[3], lines });
          }
        };
        this.listeners.add(onLine);
        if (opts.elo) {
          this.post('setoption name UCI_LimitStrength value true');
          this.post('setoption name UCI_Elo value ' + Math.max(1320, Math.min(3190, opts.elo)));
        } else {
          this.post('setoption name UCI_LimitStrength value false');
        }
        if (opts.skill !== undefined) this.post('setoption name Skill Level value ' + opts.skill);
        else this.post('setoption name Skill Level value 20');
        this.post('setoption name MultiPV value ' + (opts.multipv || 1));
        this.post('position fen ' + fen);
        let go = 'go';
        if (opts.depth) go += ' depth ' + opts.depth;
        if (opts.movetime) go += ' movetime ' + opts.movetime;
        if (!opts.depth && !opts.movetime) go += ' infinite';
        this.post(go);
      }));
      const p = this.chain.then(run, run);
      this.chain = p.catch(() => {});
      return p;
    }
  }

  function parseInfo(line) {
    const t = line.split(/\s+/);
    const info = {};
    for (let i = 1; i < t.length; i++) {
      const k = t[i];
      if (k === 'depth') info.depth = +t[++i];
      else if (k === 'seldepth') info.seldepth = +t[++i];
      else if (k === 'multipv') info.multipv = +t[++i];
      else if (k === 'nodes') info.nodes = +t[++i];
      else if (k === 'nps') info.nps = +t[++i];
      else if (k === 'score') {
        const kind = t[++i], v = +t[++i];
        info.score = kind === 'mate' ? { mate: v } : { cp: v };
        if (t[i + 1] === 'lowerbound' || t[i + 1] === 'upperbound') { info.bound = t[++i]; }
      } else if (k === 'pv') { info.pv = t.slice(i + 1); break; }
    }
    return info.pv && info.score ? info : null;
  }

  /* ---------------------------------------------------------- built-in AI */

  class BuiltinAI {
    constructor() {
      this.worker = new Worker((window.GAMBIT_WORKERS && window.GAMBIT_WORKERS.bot()) || 'js/bot-worker.js');
      this.pending = new Map();
      this.seq = 0;
      this.worker.onmessage = (e) => {
        const p = this.pending.get(e.data.id);
        if (p) { this.pending.delete(e.data.id); p(e.data); }
      };
    }
    think(opts) {
      const id = ++this.seq;
      return new Promise((resolve) => {
        this.pending.set(id, resolve);
        this.worker.postMessage(Object.assign({ cmd: 'think', id }, opts));
      });
    }
  }

  /* ---------------------------------------------------------------- bots */

  const BOTS = [
    {
      id: 'pip', name: 'Pip', rating: 250, avatar: '🐣', color: '#f6c445', group: 'Beginner',
      bio: 'Just learned how the pieces move. Loves grabbing anything that isn\'t nailed down.',
      engine: 'builtin', cfg: { depth: 1, random: 0.55, noise: 400, timeMs: 200 },
      lines: { hello: ['Hi!! Is the horsey the one that jumps?', 'I\'m going to win! Probably!'], win: ['I WON?! Mom!!'], lose: ['Good game! Can we play again?'], capture: ['Yoink!', 'Mine now!'] }
    },
    {
      id: 'rosa', name: 'Rosa', rating: 500, avatar: '🌷', color: '#ef7b9c', group: 'Beginner',
      bio: 'Plays for fun on Sunday afternoons. Sometimes forgets her queen is under attack.',
      engine: 'builtin', cfg: { depth: 1, noise: 180, blunder: 0.22, timeMs: 300 },
      lines: { hello: ['Hello dear, good luck!', 'Let\'s have a nice game.'], win: ['Oh my, I won!'], lose: ['Well played, sweetie.'], capture: ['Oops, was that yours?'] }
    },
    {
      id: 'bruno', name: 'Bruno', rating: 800, avatar: '🐻', color: '#b07a4f', group: 'Novice',
      bio: 'Attacks first, asks questions later. Knows the basics but gets greedy.',
      engine: 'builtin', cfg: { depth: 2, noise: 90, blunder: 0.1, timeMs: 500 },
      lines: { hello: ['Grr. Let\'s go!', 'Bruno smash!'], win: ['ROAR! Victory!'], lose: ['Grr... good game.'], capture: ['Crunch!', 'Tasty piece.'] }
    },
    {
      id: 'mira', name: 'Mira', rating: 1100, avatar: '🦊', color: '#ef8a3c', group: 'Intermediate',
      bio: 'A crafty club player who sets little traps. Don\'t leave pieces hanging.',
      engine: 'builtin', cfg: { depth: 3, noise: 35, blunder: 0.04, timeMs: 1000 },
      lines: { hello: ['Hope you like tricks.', 'Watch your pieces...'], win: ['Too slow, friend.'], lose: ['Clever. Very clever.'], capture: ['Hehe.', 'Did you see that coming?'] }
    },
    {
      id: 'leo', name: 'Leo', rating: 1400, avatar: '🦁', color: '#e2a73a', group: 'Intermediate',
      bio: 'Solid tournament regular. Develops pieces, castles early and punishes blunders.',
      engine: 'stockfish', cfg: { elo: 1400, movetime: 300 }, fallback: { depth: 3, noise: 20, timeMs: 1200 },
      lines: { hello: ['Good luck, have fun.'], win: ['Good game. Review your middlegame!'], lose: ['Nicely done.'], capture: ['Thank you.'] }
    },
    {
      id: 'elena', name: 'Elena', rating: 1700, avatar: '🦉', color: '#8c7ae6', group: 'Advanced',
      bio: 'Patient positional player. Slowly squeezes until something gives.',
      engine: 'stockfish', cfg: { elo: 1700, movetime: 400 }, fallback: { depth: 4, noise: 10, timeMs: 1500 },
      lines: { hello: ['Let\'s see your plan.'], win: ['Strategy beats tactics, eventually.'], lose: ['Impressive play.'], capture: ['As planned.'] }
    },
    {
      id: 'viktor', name: 'Viktor', rating: 2000, avatar: '🐺', color: '#5b7c99', group: 'Expert',
      bio: 'Sharp attacking player and opening theory nerd. Expect fireworks.',
      engine: 'stockfish', cfg: { elo: 2000, movetime: 500 }, fallback: { depth: 5, timeMs: 2000 },
      lines: { hello: ['I know this opening 25 moves deep.'], win: ['As expected.'], lose: ['Hmm. I must study more.'], capture: ['Check your calculation.'] }
    },
    {
      id: 'sofia', name: 'Sofia', rating: 2300, avatar: '🦅', color: '#3c9d8f', group: 'Master',
      bio: 'National master. Precise, practical, and very hard to trick.',
      engine: 'stockfish', cfg: { elo: 2300, movetime: 600 }, fallback: { depth: 5, timeMs: 2500 },
      lines: { hello: ['Ready when you are.'], win: ['Good fight.'], lose: ['Well deserved. Respect.'], capture: ['Hm.'] }
    },
    {
      id: 'kasimir', name: 'Kasimir', rating: 2700, avatar: '🐉', color: '#c0392b', group: 'Grandmaster',
      bio: 'Super-grandmaster strength. Converts the tiniest edge into a win.',
      engine: 'stockfish', cfg: { elo: 2700, movetime: 800 }, fallback: { depth: 6, timeMs: 3000 },
      lines: { hello: ['Interesting. Show me something new.'], win: ['Instructive game, I hope.'], lose: ['...Remarkable.'], capture: ['Inevitable.'] }
    },
    {
      id: 'titan', name: 'Titan', rating: 3200, avatar: '🤖', color: '#2c3e50', group: 'Engine',
      bio: 'Full-strength Stockfish. Good luck — you will need it.',
      engine: 'stockfish', cfg: { movetime: 1200 }, fallback: { depth: 6, timeMs: 4000 },
      lines: { hello: ['INITIALIZING. CALCULATING 10^7 POSITIONS PER SECOND.'], win: ['RESULT: 0 ERRORS.'], lose: ['ERROR. THIS SHOULD NOT BE POSSIBLE.'], capture: ['MATERIAL +1.'] }
    }
  ];

  let sfPlay = null, sfAnalysis = null, builtin = null;

  const Engines = {
    BOTS,
    play() { if (!sfPlay) sfPlay = new Stockfish(); return sfPlay; },
    analysis() { if (!sfAnalysis) sfAnalysis = new Stockfish(); return sfAnalysis; },
    builtin() { if (!builtin) builtin = new BuiltinAI(); return builtin; },

    bot(id) { return BOTS.find(b => b.id === id) || BOTS[0]; },

    /** ask a bot for its move; resolves to a UCI string */
    async botMove(bot, fen) {
      const started = Date.now();
      let uci = null;
      if (bot.engine === 'stockfish') {
        try {
          const sf = Engines.play();
          await sf.ready;
          const r = await sf.search(fen, bot.cfg);
          uci = r.bestmove;
        } catch (e) {
          const r = await Engines.builtin().think(Object.assign({ fen }, bot.fallback));
          uci = r.uci;
        }
      } else {
        const r = await Engines.builtin().think(Object.assign({ fen }, bot.cfg));
        uci = r.uci;
      }
      // human-like pause so moves don't appear instantly
      const minDelay = 350 + Math.random() * 650;
      const spent = Date.now() - started;
      if (spent < minDelay) await new Promise(r => setTimeout(r, minDelay - spent));
      return uci;
    },

    parseInfo
  };

  window.Engines = Engines;
})();
