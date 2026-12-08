/*
 * Online play over Firebase Realtime Database — no game server needed, so it works on
 * static hosting such as GitHub Pages.
 *
 * It speaks the same message protocol the app's online client already understands
 * (welcome, gameStart, move, gameOver, ...), acting as a "virtual server" in the browser:
 *   const backend = GambitFirebase(config, onMessage);  backend.send(type, data);
 *
 * Database layout:
 *   players/{uid}        profile, ratings, record          (each user writes only their own)
 *   presence/{uid}/{c}   one entry per open connection (tab/device) while connected
 *   seeks/{tc}/{uid}     quick-pairing requests
 *   challenges/{code}    friend invites
 *   games/{id}/meta      players, time control (write-once)
 *   games/{id}/state     moves, clocks, result, offers,   (participants only)
 *                        ping/{w|b}: each player's heartbeat
 *   games/{id}/chat      chat lines
 *   live/{id}            games in progress (for "Watch")
 */
(function () {
  'use strict';
  /* global firebase, Chess */

  const TIME_CONTROLS = ['1+0', '1+1', '2+1', '3+0', '3+2', '5+0', '5+3', '10+0', '10+5', '15+10', '30+0', '30+20'];
  const FIRST_MOVE_TIMEOUT = 30000;
  const START_RATING = 1200;
  const CATS = ['bullet', 'blitz', 'rapid', 'classical'];

  function parseTc(tc) {
    const m = /^(\d+)\+(\d+)$/.exec(tc || '');
    if (!m || TIME_CONTROLS.indexOf(tc) < 0) return null;
    return { base: +m[1] * 60000, inc: +m[2] * 1000 };
  }
  function category(tc) {
    const t = parseTc(tc);
    const est = t.base / 1000 + 40 * t.inc / 1000;
    return est < 180 ? 'bullet' : est < 600 ? 'blitz' : est < 1800 ? 'rapid' : 'classical';
  }
  function expected(a, b) { return 1 / (1 + Math.pow(10, (b - a) / 400)); }
  function other(c) { return c === 'w' ? 'b' : 'w'; }
  function cleanName(name) {
    name = String(name || '').replace(/[^\w\- .]/g, '').trim().slice(0, 20);
    return name.length >= 2 ? name : null;
  }
  function splitMoves(s) { return s ? s.split(' ') : []; }

  function GambitFirebase(config, emit) {
    const app = firebase.apps.length ? firebase.app() : firebase.initializeApp(config);
    const auth = firebase.auth();
    const db = firebase.database();
    if (config.emulator) {
      // local testing against the Firebase emulator suite
      auth.useEmulator('http://' + config.emulator.auth);
      db.useEmulator(config.emulator.dbHost, config.emulator.dbPort);
    }
    void app;

    // Disconnect handling. A player only counts as gone when BOTH their presence entry is
    // missing AND their in-game heartbeat has stopped, so one flaky signal can't forfeit a game.
    const T = Object.assign({
      ping: 15000,     // heartbeat interval while playing
      stale: 40000,    // no heartbeat for this long (and no presence) -> shown as disconnected
      gone: 90000,     // no heartbeat for this long -> a win by abandonment may be claimed
      abandon: 60000   // grace period shown to the opponent before claiming
    }, config.timing || {});

    let uid = null;
    let me = null;            // my player record
    let offset = 0;           // server clock offset
    const now = () => Date.now() + offset;
    const presence = {};      // uid -> { connId: time } (or legacy true)
    const presenceHas = (u) => { const v = presence[u]; return v === true || (!!v && typeof v === 'object' && Object.keys(v).length > 0); };
    let liveCount = 0, seekCount = 0;
    let ready = null;         // Promise resolved once signed in & profile loaded
    let mySeek = null;        // { tc, ref }
    let pairTimer = null;
    let myChallenge = null;   // { code, ref }
    let game = null;          // the game I'm playing or watching
    const listeners = [];     // [ref, event, fn] for global listeners
    let connected = false, myConn = null, myConnLive = false;

    const error = (message) => emit({ type: 'error', message });
    const publicPlayer = (p) => ({ id: uid, name: p.name, ratings: p.ratings, record: p.record });

    db.ref('.info/serverTimeOffset').on('value', (s) => { offset = s.val() || 0; });
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && game && !game.spectating && !game.result) sendPing(game);
      });
    }

    /* ----------------------------------------------------------- startup */

    function start(name) {
      if (ready) return ready;
      ready = (async () => {
        await auth.setPersistence(firebase.auth.Auth.Persistence.LOCAL).catch(() => {});
        if (!auth.currentUser) {
          await new Promise((resolve) => { const off = auth.onAuthStateChanged((u) => { off(); resolve(u); }); });
        }
        if (!auth.currentUser) await auth.signInAnonymously();
        uid = auth.currentUser.uid;

        const pref = db.ref('players/' + uid);
        const snap = await pref.once('value');
        me = snap.val();
        if (!me || !me.ratings) {
          me = {
            name: cleanName(name) || 'Guest' + Math.floor(1000 + Math.random() * 9000),
            ratings: { bullet: START_RATING, blitz: START_RATING, rapid: START_RATING, classical: START_RATING },
            games: { bullet: 0, blitz: 0, rapid: 0, classical: 0 },
            record: { win: 0, loss: 0, draw: 0 },
            created: now()
          };
          await pref.set(me);
        }
        me.games = me.games || { bullet: 0, blitz: 0, rapid: 0, classical: 0 };
        me.record = me.record || { win: 0, loss: 0, draw: 0 };
        pref.on('value', (s) => { if (s.val() && s.val().ratings) me = Object.assign(me, s.val()); });

        // presence
        // Each connection gets its own key, so a late onDisconnect from an old connection
        // (or another tab closing) can never wipe out the marker of a live one.
        db.ref('.info/connected').on('value', (s) => {
          connected = s.val() === true;
          if (!connected) { myConn = null; return; }
          const ref = db.ref('presence/' + uid).push();
          myConn = ref; myConnLive = false;
          ref.onDisconnect().remove()
            .then(() => ref.set(firebase.database.ServerValue.TIMESTAMP))
            .then(() => { if (myConn === ref) myConnLive = true; })
            .catch((e) => console.warn('[gambit] presence', e && e.message));
          if (mySeek) mySeek.ref.onDisconnect().remove();
          if (game && !game.spectating && !game.result) sendPing(game);
        });
        watch(db.ref('presence'), 'value', (s) => {
          for (const k of Object.keys(presence)) delete presence[k];
          Object.assign(presence, s.val() || {});
          // self-heal: our marker vanished while we're still connected -> put it back
          if (connected && myConn && myConnLive) {
            const mine = presence[uid];
            if (!mine || typeof mine !== 'object' || !mine[myConn.key]) {
              myConnLive = false;
              const ref = myConn;
              ref.onDisconnect().remove()
                .then(() => ref.set(firebase.database.ServerValue.TIMESTAMP))
                .then(() => { if (myConn === ref) myConnLive = true; })
                .catch((e) => console.warn('[gambit] presence', e && e.message));
            }
          }
          emitStats();
          if (game && !game.spectating && !game.result) checkOpponentPresence();
        });
        watch(db.ref('live'), 'value', (s) => { liveCount = s.numChildren(); emitStats(); });
        watch(db.ref('seeks'), 'value', (s) => {
          let n = 0; s.forEach((tc) => { n += tc.numChildren(); });
          seekCount = n; emitStats();
        });
      })();
      ready.catch((e) => { ready = null; error('Could not connect to the online service: ' + (e.message || e)); });
      return ready;
    }

    function watch(ref, ev, fn) { ref.on(ev, fn); listeners.push([ref, ev, fn]); }

    function stats() {
      return { online: Object.keys(presence).filter(presenceHas).length, playing: liveCount * 2, seeking: seekCount, games: liveCount };
    }
    let statsTimer = null;
    function emitStats() {
      if (statsTimer) return;
      statsTimer = setTimeout(() => { statsTimer = null; emit(Object.assign({ type: 'stats' }, stats())); }, 150);
    }

    async function hello(msg) {
      await start(msg.name);
      emit({ type: 'welcome', token: uid, player: publicPlayer(me), timeControls: TIME_CONTROLS, stats: stats() });
      // resume a game in progress
      if (game && !game.spectating) emit({ type: 'gameStart', game: gameState(game), resumed: true });
      else if (me.current) {
        const s = await db.ref('games/' + me.current).once('value');
        const g = s.val();
        if (g && g.meta && g.state && !g.state.result) openGame(me.current, { resumed: true });
        else db.ref('players/' + uid + '/current').remove();
      }
      if (mySeek) emit({ type: 'seeking', tc: mySeek.tc });
    }

    /* ------------------------------------------------------------- games */

    function colorIn(meta, id) { return meta.white.uid === id ? 'w' : meta.black.uid === id ? 'b' : null; }

    function liveClocks(g) {
      const st = g.state, moves = splitMoves(st.moves);
      const c = { w: st.clocks.w, b: st.clocks.b };
      if (!st.result && moves.length >= 2) {
        const turn = moves.length % 2 === 0 ? 'w' : 'b';
        c[turn] = Math.max(0, c[turn] - (now() - st.lastMoveAt));
      }
      return c;
    }

    function gameState(g) {
      const st = g.state, meta = g.meta, moves = splitMoves(st.moves);
      const chat = Object.values(g.chat || {}).sort((a, b) => a.t - b.t).slice(-50);
      return {
        id: g.id, tc: meta.tc, rated: !!meta.rated, category: meta.category,
        white: { id: meta.white.uid, name: meta.white.name, rating: meta.white.rating, online: presenceHas(meta.white.uid) },
        black: { id: meta.black.uid, name: meta.black.name, rating: meta.black.rating, online: presenceHas(meta.black.uid) },
        you: g.spectating ? null : g.color,
        moves,
        clocks: liveClocks(g),
        clockRunning: !st.result && moves.length >= 2,
        firstMoveDeadline: !st.result && moves.length < 2 ? st.lastMoveAt + FIRST_MOVE_TIMEOUT : null,
        result: st.result || null, reason: st.reason || null, ratingDiff: ratingDiff(g),
        drawOffer: st.drawOffer || null,
        rematch: { w: !!(st.rematch && st.rematch.w), b: !!(st.rematch && st.rematch.b) },
        chat,
        serverTime: now()
      };
    }

    function ratingDiff(g) {
      const st = g.state, meta = g.meta;
      if (!meta.rated || !st.result || st.result === '*') return null;
      const score = st.result === '1-0' ? 1 : st.result === '0-1' ? 0 : 0.5;
      const rw = meta.white.rating, rb = meta.black.rating;
      const dw = Math.round(meta.white.k * (score - expected(rw, rb)));
      const db_ = Math.round(meta.black.k * ((1 - score) - expected(rb, rw)));
      const newW = Math.max(100, rw + dw), newB = Math.max(100, rb + db_);
      return { w: newW - rw, b: newB - rb, newW, newB };
    }

    async function createGame(whiteP, blackP, tc, rated, gid) {
      const t = parseTc(tc), cat = category(tc);
      const id = gid || db.ref('games').push().key;
      const seat = (p) => ({ uid: p.uid, name: p.name, rating: p.ratings[cat], k: (p.games && p.games[cat] >= 20) ? 20 : 40 });
      const meta = { white: seat(whiteP), black: seat(blackP), tc, rated: !!rated, category: cat, created: now() };
      const state = { moves: '', clocks: { w: t.base, b: t.base }, lastMoveAt: now() };
      const updates = {};
      updates['games/' + id + '/meta'] = meta;
      updates['games/' + id + '/state'] = state;
      await db.ref().update(updates);
      await db.ref('live/' + id).set({ tc, white: { name: meta.white.name, rating: meta.white.rating }, black: { name: meta.black.name, rating: meta.black.rating }, created: now() });
      return id;
    }

    async function loadProfile(id) {
      const s = await db.ref('players/' + id).once('value');
      return Object.assign({ uid: id }, s.val());
    }

    function closeGame() {
      if (!game) return;
      for (const [ref, ev, fn] of game.listeners) ref.off(ev, fn);
      clearTimeout(game.timer); clearTimeout(game.abandonTimer); clearInterval(game.hb);
      game = null;
    }

    /** start following a game: as a player (default) or as a spectator */
    function openGame(id, opts) {
      opts = opts || {};
      closeGame();
      const g = { id, meta: null, state: null, chat: {}, listeners: [], spectating: !!opts.spectating, started: false, chess: new Chess(), color: null, result: null, timer: null, abandonTimer: null, hb: null, lastPing: 0, openedAt: now(), oppOnline: true, rated: false };
      game = g;
      const on = (ref, ev, fn) => { ref.on(ev, fn); g.listeners.push([ref, ev, fn]); };
      const base = db.ref('games/' + id);
      // the game may be created a moment after we learn its id (pairing, rematch), so wait for it
      const metaRef = base.child('meta');
      const giveUp = setTimeout(() => {
        if (game === g && !g.meta) { metaRef.off('value', onMeta); error('That game no longer exists.'); closeGame(); }
      }, 15000);
      const onMeta = (ms) => {
        const meta = ms.val();
        if (game !== g) { metaRef.off('value', onMeta); return; }
        if (!meta || g.meta) return;
        metaRef.off('value', onMeta);
        clearTimeout(giveUp);
        g.meta = meta;
        g.color = g.spectating ? null : colorIn(meta, uid);
        if (!g.spectating && !g.color) { g.spectating = true; }
        if (!g.spectating) db.ref('players/' + uid + '/current').set(id);
        on(base.child('state'), 'value', (s) => { if (game === g && s.val()) onState(g, s.val(), opts); });
        on(base.child('chat'), 'child_added', (s) => {
          if (game !== g) return;
          const line = s.val();
          if (g.chat[s.key]) return;
          g.chat[s.key] = line;
          if (g.started) emit({ type: 'chat', gameId: id, line });
        });
      };
      metaRef.on('value', onMeta);
    }

    function onState(g, st, opts) {
      const prev = g.state;
      g.state = st;
      const moves = splitMoves(st.moves);
      if (!g.started) {
        // replay moves into our local board
        for (const u of moves) g.chess.move(u);
        g.started = true;
        g.result = st.result || null;
        emit({ type: 'gameStart', game: gameState(g), resumed: !!opts.resumed, spectating: g.spectating });
        if (g.result) { finishLocal(g, false); return; }
        schedule(g);
        if (!g.spectating) {
          sendPing(g);
          g.hb = setInterval(() => {
            if (game !== g || g.result) { clearInterval(g.hb); return; }
            if (now() - g.lastPing >= T.ping - 1000) sendPing(g);
            checkOpponentPresence();
          }, Math.min(5000, T.ping));
          checkOpponentPresence();
        }
        return;
      }
      // new moves
      const had = g.chess.history().length;
      for (let i = had; i < moves.length; i++) {
        const mv = g.chess.move(moves[i]);
        if (!mv) { error('Received an invalid move — resyncing.'); emit({ type: 'gameStart', game: gameState(g), resumed: true, spectating: g.spectating }); return; }
        emit({
          type: 'move', gameId: g.id, uci: mv.uci, san: mv.san, ply: i + 1,
          clocks: liveClocks(g), clockRunning: !st.result && i + 1 >= 2,
          firstMoveDeadline: i + 1 < 2 ? st.lastMoveAt + FIRST_MOVE_TIMEOUT : null,
          drawOffer: st.drawOffer || null, serverTime: now()
        });
      }
      // offers
      const pDraw = prev && prev.drawOffer, nDraw = st.drawOffer;
      if (!st.result && nDraw && nDraw !== pDraw) emit({ type: 'drawOffer', gameId: g.id, by: nDraw });
      if (!st.result && pDraw && !nDraw && moves.length === splitMoves(prev.moves).length) emit({ type: 'drawDeclined', gameId: g.id, by: other(pDraw) });
      const pr = (prev && prev.rematch) || {}, nr = st.rematch || {};
      for (const c of ['w', 'b']) if (nr[c] && !pr[c]) emit({ type: 'rematchOffer', gameId: g.id, by: c });
      if ((pr.w || pr.b) && !nr.w && !nr.b && !st.rematchGame) emit({ type: 'rematchDeclined', gameId: g.id, by: st.rematchDeclinedBy || (pr.w ? 'b' : 'w') });
      if (st.rematchGame && !(prev && prev.rematchGame) && !g.spectating) {
        const nid = st.rematchGame;
        setTimeout(() => openGame(nid), 50);
        return;
      }
      if (st.result && !g.result) {
        g.result = st.result;
        finishLocal(g, true);
        return;
      }
      schedule(g);
      if (!g.spectating) checkOpponentPresence();
    }

    function finishLocal(g, announce) {
      clearTimeout(g.timer); clearTimeout(g.abandonTimer); clearInterval(g.hb);
      const st = g.state;
      const winner = st.result === '1-0' ? 'w' : st.result === '0-1' ? 'b' : null;
      if (announce) emit({ type: 'gameOver', gameId: g.id, result: st.result, reason: st.reason, winner, ratingDiff: ratingDiff(g), clocks: st.clocks });
      db.ref('live/' + g.id).remove().catch(() => {});
      if (!g.spectating) {
        db.ref('players/' + uid + '/current').remove().catch(() => {});
        applyResultToProfile(g);
      }
    }

    async function applyResultToProfile(g) {
      const st = g.state, meta = g.meta;
      if (st.result === '*' || !g.color) return;
      const cat = meta.category;
      const score = st.result === '1-0' ? 1 : st.result === '0-1' ? 0 : 0.5;
      const myScore = g.color === 'w' ? score : 1 - score;
      const rd = ratingDiff(g);
      await db.ref('players/' + uid).transaction((p) => {
        if (!p) return p;
        p.done = p.done || {};
        if (p.done[g.id]) return; // already counted
        p.done[g.id] = true;
        p.record = p.record || { win: 0, loss: 0, draw: 0 };
        p.record[myScore === 1 ? 'win' : myScore === 0 ? 'loss' : 'draw']++;
        if (rd) {
          p.ratings[cat] = g.color === 'w' ? rd.newW : rd.newB;
          p.games = p.games || {};
          p.games[cat] = (p.games[cat] || 0) + 1;
        }
        // keep the "already counted" list short
        const keys = Object.keys(p.done);
        if (keys.length > 50) for (const k of keys.slice(0, keys.length - 50)) delete p.done[k];
        return p;
      }).catch(() => {});
      const s = await db.ref('players/' + uid).once('value');
      if (s.val()) { me = s.val(); emit({ type: 'profile', player: publicPlayer(me) }); }
    }

    /* ------------------------------------------------------- clocks & timers */

    function schedule(g) {
      clearTimeout(g.timer);
      if (g.spectating || !g.state || g.state.result) return;
      const st = g.state, moves = splitMoves(st.moves);
      let wait;
      if (moves.length < 2) wait = st.lastMoveAt + FIRST_MOVE_TIMEOUT - now();
      else wait = liveClocks(g)[moves.length % 2 === 0 ? 'w' : 'b'];
      g.timer = setTimeout(() => checkTimeouts(g), Math.max(0, wait) + 250);
    }

    function checkTimeouts(g) {
      if (game !== g || !g.state || g.state.result) return;
      const ply = splitMoves(g.state.moves).length;
      updateState(g, (s) => {
        const moves = splitMoves(s.moves);
        if (moves.length !== ply) return;
        if (moves.length < 2) {
          if (now() < s.lastMoveAt + FIRST_MOVE_TIMEOUT) return;
          s.result = '*'; s.reason = 'aborted';
          return s;
        }
        const turn = moves.length % 2 === 0 ? 'w' : 'b';
        const left = s.clocks[turn] - (now() - s.lastMoveAt);
        if (left > 0) return;
        s.clocks[turn] = 0;
        const c = new Chess(); for (const u of moves) c.move(u);
        if (!c.canMate(other(turn))) { s.result = '1/2-1/2'; s.reason = 'timeout vs insufficient material'; }
        else { s.result = turn === 'w' ? '0-1' : '1-0'; s.reason = 'timeout'; }
        s.drawOffer = null;
        return s;
      }).then((ok) => { if (!ok) schedule(g); });
    }

    /** heartbeat: tell the opponent we're still here */
    function sendPing(g) {
      if (!g || g.spectating || !g.color || g.result) return;
      g.lastPing = now();
      db.ref('games/' + g.id + '/state/ping/' + g.color).set(firebase.database.ServerValue.TIMESTAMP)
        .catch((e) => console.warn('[gambit] heartbeat', e && e.message));
    }

    function oppPingAge(g) {
      const t = g.state && g.state.ping && g.state.ping[other(g.color)];
      return now() - (t || g.openedAt);
    }

    function checkOpponentPresence() {
      const g = game;
      if (!g || g.spectating || !g.meta || !g.state || g.state.result) return;
      const opp = g.color === 'w' ? g.meta.black.uid : g.meta.white.uid;
      const online = presenceHas(opp) || oppPingAge(g) < T.stale;
      if (online === g.oppOnline) return;
      g.oppOnline = online;
      clearTimeout(g.abandonTimer);
      emit({ type: 'opponentStatus', gameId: g.id, color: other(g.color), online, abandonDeadline: online ? null : now() + T.abandon });
      if (!online) g.abandonTimer = setTimeout(() => claimAbandonment(g), T.abandon);
    }

    /** the opponent looked gone for the whole grace period: double-check with the server, then claim */
    async function claimAbandonment(g) {
      if (game !== g || g.oppOnline || !g.state || g.state.result) return;
      const oc = other(g.color);
      const opp = g.color === 'w' ? g.meta.black.uid : g.meta.white.uid;
      let back = false;
      try {
        const ps = await db.ref('presence/' + opp).once('value');
        const v = ps.val();
        back = v === true || (!!v && typeof v === 'object' && Object.keys(v).length > 0);
      } catch (e) { back = true; } // can't verify -> don't claim
      if (game !== g || g.state.result) return;
      let ok = false;
      if (!back) {
        ok = await updateState(g, (s) => {
          if (s.result) return;
          const last = s.ping && s.ping[oc];
          if (last && now() - last < T.gone) return; // their heartbeat is still arriving
          if (splitMoves(s.moves).length < 2) { s.result = '*'; s.reason = 'aborted'; }
          else { s.result = g.color === 'w' ? '1-0' : '0-1'; s.reason = 'abandonment'; }
          s.drawOffer = null;
          return s;
        });
      }
      if (!ok && game === g && !g.state.result) {
        // they're still around after all: show them as connected and keep watching
        g.oppOnline = true;
        clearTimeout(g.abandonTimer);
        emit({ type: 'opponentStatus', gameId: g.id, color: oc, online: true, abandonDeadline: null });
        g.openedAt = now();
      }
    }

    /**
     * Atomically mark a seek / invite as taken by game `gid`. Firebase may first call the
     * transaction with a stale null value, so we return null to make it retry with the real one.
     */
    async function claim(ref, gid) {
      const res = await ref.transaction((v) => {
        if (v === null) return null;
        if (v.game) return;
        v.game = gid;
        return v;
      });
      const v = res.snapshot && res.snapshot.val();
      return !!(res.committed && v && v.game === gid);
    }

    /** run a transaction on the game state; resolves true if committed */
    function updateState(g, fn) {
      return db.ref('games/' + g.id + '/state').transaction((s) => {
        if (!s) return s; // not cached yet: Firebase retries with the real value
        const r = fn(s);
        return r === undefined ? undefined : r;
      }).then((res) => res.committed).catch((e) => { error('Network error: ' + e.message); return false; });
    }

    /* --------------------------------------------------------------- moves */

    async function move(msg) {
      const g = game;
      if (!g || g.id !== msg.gameId || g.spectating || !g.state) return;
      const ply = g.chess.history().length;
      let rejected = 'Illegal move';
      const ok = await updateState(g, (s) => {
        if (s.result) { rejected = 'Game is over'; return; }
        const moves = splitMoves(s.moves);
        if (moves.length !== ply) { rejected = 'Out of sync'; return; }
        const turn = moves.length % 2 === 0 ? 'w' : 'b';
        if (turn !== g.color) { rejected = 'Not your turn'; return; }
        const c = new Chess(); for (const u of moves) c.move(u);
        const t = now();
        if (moves.length >= 2) {
          const left = s.clocks[turn] - (t - s.lastMoveAt);
          if (left <= 0) { rejected = 'Time is up'; return; }
          s.clocks[turn] = left + parseTc(g.meta.tc).inc;
        }
        const mv = c.move(msg.uci);
        if (!mv) { rejected = 'Illegal move'; return; }
        moves.push(mv.uci);
        s.moves = moves.join(' ');
        s.lastMoveAt = t;
        if (s.drawOffer && s.drawOffer !== turn) s.drawOffer = null;
        const st = c.gameStatus();
        if (st.over) { s.result = st.result; s.reason = st.reason; s.drawOffer = null; }
        return s;
      });
      if (!ok && game === g) {
        emit({ type: 'moveRejected', gameId: g.id, message: rejected, game: gameState(g) });
        // reset local board to the authoritative state
        g.chess = new Chess(); for (const u of splitMoves(g.state.moves)) g.chess.move(u);
      }
    }

    /* ------------------------------------------------------------- pairing */

    async function seek(tc) {
      await start();
      if (!parseTc(tc)) return error('Unknown time control');
      if (game && !game.spectating && game.state && !game.state.result) return error('Finish your current game first');
      await cancelSeek(true); await cancelChallenge(true);
      const ref = db.ref('seeks/' + tc + '/' + uid);
      const cat = category(tc);
      await ref.set({ uid, name: me.name, rating: me.ratings[cat], ts: now() });
      ref.onDisconnect().remove();
      mySeek = { tc, ref, since: now() };
      const s = mySeek;
      const onSeek = (snap) => {
        const v = snap.val();
        if (mySeek !== s) return;
        if (v && v.game && v.game !== s.reserving) {
          // somebody paired with us
          ref.off('value', onSeek);
          stopSeeking();
          ref.remove();
          openGame(v.game);
        }
      };
      ref.on('value', onSeek);
      s.off = () => ref.off('value', onSeek);
      emit({ type: 'seeking', tc });
      tryPair(s);
      clearInterval(pairTimer);
      pairTimer = setInterval(() => tryPair(s), 2500);
    }

    function stopSeeking() {
      clearInterval(pairTimer); pairTimer = null;
      if (mySeek && mySeek.off) mySeek.off();
      mySeek = null;
    }

    let pairing = false;
    async function tryPair(s) {
      if (pairing || mySeek !== s) return;
      pairing = true;
      try {
        const snap = await db.ref('seeks/' + s.tc).once('value');
        const myRating = me.ratings[category(s.tc)];
        const waited = (now() - s.since) / 1000;
        let best = null, bestDiff = Infinity;
        snap.forEach((c) => {
          const v = c.val();
          // only the player with the smaller id makes the pairing, so two people can't pair each other at once
          if (!v || v.game || c.key === uid || c.key < uid) return;
          const diff = Math.abs((v.rating || START_RATING) - myRating);
          const window = 200 + Math.max(waited, (now() - v.ts) / 1000) * 50;
          if (diff <= window && diff < bestDiff) { best = v; bestDiff = diff; }
        });
        if (!best || mySeek !== s) return;
        const gid = db.ref('games').push().key;
        s.reserving = gid; // our own reservation must not look like someone pairing with us
        // 1) reserve myself
        if (!(await claim(s.ref, gid))) { s.reserving = null; return; }
        // 2) reserve the opponent
        if (!(await claim(db.ref('seeks/' + s.tc + '/' + best.uid), gid))) {
          await s.ref.transaction((v) => { if (v && v.game === gid) delete v.game; return v; });
          s.reserving = null;
          return;
        }
        stopSeeking();
        const opp = await loadProfile(best.uid);
        const mineP = Object.assign({ uid }, me);
        const [w, b] = Math.random() < 0.5 ? [mineP, opp] : [opp, mineP];
        await createGame(w, b, s.tc, true, gid);
        s.ref.remove();
        openGame(gid);
      } catch (e) {
        console.warn('pairing failed', e);
      } finally { pairing = false; }
    }

    async function cancelSeek(silent) {
      if (mySeek) {
        const ref = mySeek.ref;
        stopSeeking();
        await ref.remove().catch(() => {});
        ref.onDisconnect().cancel();
      }
      if (!silent) emit({ type: 'seekCancelled' });
    }

    /* ------------------------------------------------------- friend invites */

    async function createChallenge(msg) {
      await start();
      if (!parseTc(msg.tc)) return error('Unknown time control');
      await cancelSeek(true); await cancelChallenge(true);
      const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
      let code = '';
      for (let i = 0; i < 6; i++) code += alphabet[Math.floor(Math.random() * alphabet.length)];
      const color = ['w', 'b', 'random'].includes(msg.color) ? msg.color : 'random';
      const ref = db.ref('challenges/' + code);
      await ref.set({ uid, name: me.name, tc: msg.tc, color, ts: now() });
      ref.onDisconnect().remove();
      const c = { code, ref };
      myChallenge = c;
      const onCh = (snap) => {
        const v = snap.val();
        if (myChallenge !== c) return;
        if (v && v.game) {
          ref.off('value', onCh);
          myChallenge = null;
          ref.remove();
          openGame(v.game);
        }
      };
      ref.on('value', onCh);
      c.off = () => ref.off('value', onCh);
      emit({ type: 'challengeCreated', code, tc: msg.tc, color });
    }

    async function cancelChallenge(silent) {
      if (myChallenge) {
        const c = myChallenge; myChallenge = null;
        if (c.off) c.off();
        await c.ref.remove().catch(() => {});
        c.ref.onDisconnect().cancel();
      }
      if (!silent) emit({ type: 'challengeCancelled' });
    }

    async function joinChallenge(msg) {
      await start();
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (!code) return;
      const ref = db.ref('challenges/' + code);
      const snap = await ref.once('value');
      const ch = snap.val();
      if (!ch || ch.game) return error('That invite link has expired or was already used.');
      if (ch.uid === uid) return error('Send this link to a friend — you can\'t play yourself!');
      if (game && !game.spectating && game.state && !game.state.result) return error('Finish your current game first');
      const gid = db.ref('games').push().key;
      if (!(await claim(ref, gid))) return error('That invite link has expired or was already used.');
      const creator = await loadProfile(ch.uid);
      const mineP = Object.assign({ uid }, me);
      const creatorWhite = ch.color === 'w' ? true : ch.color === 'b' ? false : Math.random() < 0.5;
      await createGame(creatorWhite ? creator : mineP, creatorWhite ? mineP : creator, ch.tc, false, gid);
      openGame(gid);
    }

    /* ---------------------------------------------------------- game actions */

    function myGame(msg) {
      const g = game;
      if (!g || g.spectating || !g.state || (msg.gameId && msg.gameId !== g.id)) return null;
      return g;
    }

    async function resign(msg) {
      const g = myGame(msg); if (!g) return;
      updateState(g, (s) => {
        if (s.result) return;
        if (splitMoves(s.moves).length < 2) { s.result = '*'; s.reason = 'aborted'; }
        else { s.result = g.color === 'w' ? '0-1' : '1-0'; s.reason = 'resignation'; }
        stopClock(s); s.drawOffer = null;
        return s;
      });
    }

    function stopClock(s) {
      const moves = splitMoves(s.moves);
      if (moves.length >= 2) {
        const turn = moves.length % 2 === 0 ? 'w' : 'b';
        s.clocks[turn] = Math.max(0, s.clocks[turn] - (now() - s.lastMoveAt));
      }
    }

    async function abort(msg) {
      const g = myGame(msg); if (!g) return;
      const ok = await updateState(g, (s) => {
        if (s.result || splitMoves(s.moves).length >= 2) return;
        s.result = '*'; s.reason = 'aborted';
        return s;
      });
      if (!ok && g.state && !g.state.result) error('Too late to abort — you can resign instead.');
    }

    function offerDraw(msg) {
      const g = myGame(msg); if (!g) return;
      updateState(g, (s) => {
        if (s.result) return;
        if (s.drawOffer && s.drawOffer !== g.color) { s.result = '1/2-1/2'; s.reason = 'agreement'; stopClock(s); s.drawOffer = null; return s; }
        s.drawOffer = g.color;
        return s;
      });
    }

    function acceptDraw(msg) {
      const g = myGame(msg); if (!g) return;
      updateState(g, (s) => {
        if (s.result || !s.drawOffer || s.drawOffer === g.color) return;
        s.result = '1/2-1/2'; s.reason = 'agreement'; stopClock(s); s.drawOffer = null;
        return s;
      });
    }

    function declineDraw(msg) {
      const g = myGame(msg); if (!g) return;
      updateState(g, (s) => {
        if (s.result || !s.drawOffer || s.drawOffer === g.color) return;
        s.drawOffer = null;
        return s;
      });
    }

    async function rematch(msg) {
      const g = myGame(msg); if (!g || !g.state.result) return;
      const nid = db.ref('games').push().key;
      let createNew = false;
      const ok = await updateState(g, (s) => {
        if (!s.result || s.rematchGame) return;
        s.rematch = s.rematch || {};
        s.rematch[g.color] = true;
        createNew = !!(s.rematch.w && s.rematch.b);
        if (createNew) s.rematchGame = nid;
        return s;
      });
      if (ok && createNew) {
        const [wp, bp] = await Promise.all([loadProfile(g.meta.black.uid), loadProfile(g.meta.white.uid)]);
        await createGame(wp, bp, g.meta.tc, g.meta.rated, nid); // colours swap
      }
    }

    function declineRematch(msg) {
      const g = myGame(msg); if (!g || !g.state.result) return;
      updateState(g, (s) => {
        if (!s.result || s.rematchGame) return;
        s.rematch = null;
        s.rematchDeclinedBy = g.color;
        return s;
      });
    }

    function chat(msg) {
      const g = myGame(msg); if (!g) return;
      const text = String(msg.text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
      if (!text) return;
      db.ref('games/' + g.id + '/chat').push({ from: g.color, name: me.name, text, t: now() });
    }

    /* ---------------------------------------------------------- lobby info */

    async function liveGames() {
      await start();
      const s = await db.ref('live').once('value');
      const list = [];
      const checks = [];
      s.forEach((c) => {
        const v = c.val();
        if (!v || !v.white || !v.black) return;
        // drop games that ended or were left behind without finishing
        checks.push(db.ref('games/' + c.key + '/state').once('value').then((st) => {
          const sv = st.val();
          const pw = sv && sv.ping && sv.ping.w, pb = sv && sv.ping && sv.ping.b;
          const deserted = pw && pb && now() - Math.max(pw, pb) > T.gone; // both players stopped their heartbeats
          if (!sv || sv.result || deserted || now() - (sv.lastMoveAt || 0) > 30 * 60000) { if (!sv || sv.result || now() - (sv.lastMoveAt || 0) > 30 * 60000) db.ref('live/' + c.key).remove().catch(() => {}); return; }
          list.push({ id: c.key, tc: v.tc, white: v.white, black: v.black, moves: splitMoves(sv.moves).length, avg: (v.white.rating + v.black.rating) / 2 });
        }));
      });
      await Promise.all(checks);
      list.sort((a, b) => b.avg - a.avg);
      emit({ type: 'liveGames', games: list.slice(0, 20) });
    }

    async function leaderboard(msg) {
      await start();
      const cat = CATS.includes(msg.category) ? msg.category : 'blitz';
      const s = await db.ref('players').orderByChild('ratings/' + cat).limitToLast(100).once('value');
      const list = [];
      s.forEach((c) => {
        const p = c.val();
        if (!p || !p.games || !(p.games[cat] > 0)) return;
        list.push({ id: c.key, name: p.name, rating: p.ratings[cat], games: p.games[cat], online: presenceHas(c.key) });
      });
      list.sort((a, b) => b.rating - a.rating);
      emit({ type: 'leaderboard', category: cat, players: list.slice(0, 50) });
    }

    async function setName(msg) {
      await start();
      const n = cleanName(msg.name);
      if (!n) return error('Name must be 2–20 letters, numbers, spaces, dots or dashes');
      await db.ref('players/' + uid + '/name').set(n);
      me.name = n;
      emit({ type: 'profile', player: publicPlayer(me) });
    }

    /* ------------------------------------------------------------ dispatch */

    const handlers = {
      hello, seek: (m) => seek(m.tc), cancelSeek: () => cancelSeek(false),
      createChallenge, cancelChallenge: () => cancelChallenge(false), joinChallenge,
      move, resign, abort, offerDraw, acceptDraw, declineDraw, rematch, declineRematch, chat,
      leaveGame: (m) => { if (game && game.state && game.state.result && (!m.gameId || m.gameId === game.id)) closeGame(); },
      liveGames, leaderboard, setName,
      watch: async (m) => { await start(); openGame(m.gameId, { spectating: true }); },
      unwatch: () => { if (game && game.spectating) closeGame(); },
      ping: () => emit({ type: 'pong', serverTime: now() })
    };

    return {
      send(type, data) {
        const fn = handlers[type];
        if (!fn) return;
        Promise.resolve().then(() => fn(Object.assign({ type }, data || {}))).catch((e) => {
          console.error(e);
          error(e && e.code === 'PERMISSION_DENIED' ? 'Permission denied by the database rules.' : 'Online error: ' + (e.message || e));
        });
      },
      _debug: () => ({ uid, game, mySeek, presence })
    };
  }

  window.GambitFirebase = GambitFirebase;
})();
