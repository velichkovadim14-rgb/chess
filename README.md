# ♞ Gambit: play chess online

A complete chess website: real-time online play with matchmaking and ratings, 10 bots from beginner to full-strength Stockfish, pass & play, an analysis board and engine-powered Game Review.

## Features

**Play online**
- Quick pairing at 9 time controls (bullet, blitz, rapid, classical), matched by rating
- **Play a Friend**: create a private game and send the invite link
- Server-checked moves and server-run clocks with increments; flagging, timeout vs. insufficient material
- Elo ratings per category, a win/loss/draw record and a leaderboard
- Draw offers, resign, abort, rematch (colours swap), in-game chat with quick replies
- Reconnects you to your game automatically. A player who stays disconnected for 60 s loses by abandonment
- Watch live games as a spectator

**Play bots**: 10 bots with their own personalities and chat lines

| Bot | Rating | Engine |
|---|---|---|
| Pip 🐣 | 250 | built-in (mostly random) |
| Rosa 🌷 | 500 | built-in |
| Bruno 🐻 | 800 | built-in |
| Mira 🦊 | 1100 | built-in |
| Leo 🦁 | 1400 | Stockfish (limited) |
| Elena 🦉 | 1700 | Stockfish (limited) |
| Viktor 🐺 | 2000 | Stockfish (limited) |
| Sofia 🦅 | 2300 | Stockfish (limited) |
| Kasimir 🐉 | 2700 | Stockfish (limited) |
| Titan 🤖 | 3200 | Stockfish full strength |

- Friendly mode (hints, takebacks, eval bar) or Challenge mode (no help)
- Optional clock, and you can play as either colour
- An unfinished bot game is saved and resumes when you come back

**Game Review & analysis**
- Every move is classified (Brilliant, Best, Excellent, Good, Book, Inaccuracy, Mistake, Miss, Blunder), with an accuracy score for each player, an eval graph and best-move arrows
- Analysis board with an eval bar and the top 3 Stockfish lines; import or export PGN and FEN
- Every finished game is saved under **My Games**, ready to review

**Board**
- Drag & drop or click to move, legal-move dots, premoves, animations and sounds
- Right-click to draw arrows and highlight squares (Shift, Alt or Ctrl changes the colour)
- 7 board themes; settings for coordinates, auto-queen, animation speed and more
- Keyboard: ← → ↑ ↓ step through the moves, F flips the board
- Works on phones (touch drag, bottom navigation)

## Run it locally

You need Node.js 18 or newer.

```bash
npm install
npm start
```

Open http://localhost:3000. To test online play on your own, open the site in two browser windows (or one normal window and one private window) and click the same time control in both.

To play with friends on your Wi-Fi, have them open `http://<your-computer's-IP>:3000`.

## Put it on the internet

Online play needs the Node server running, because it uses WebSockets. A static host (GitHub Pages, Netlify) is not enough. Options:

- **Render**: push this repo to GitHub, then in Render choose New → Blueprint and pick the repo. `render.yaml` sets everything up.
- **Railway / Fly.io / any VPS**: run `npm start`, or use the included `Dockerfile`. The server reads `PORT` from the environment.

Player ratings are stored in `data/players.json` (change the folder with `DATA_DIR`). On hosts with a temporary disk, such as Render's free plan, mount a persistent disk at that folder or ratings reset on each redeploy.

## Tests

```bash
npm test
```

This runs move-generation (perft) tests on the rules engine and an end-to-end test of the online server.

## Project layout

```
server.js              HTTP + WebSocket game server (matchmaking, clocks, ratings)
public/index.html      the app
public/js/chess.js     chess rules engine (shared by browser and server)
public/js/board.js     interactive board component
public/js/app.js       app logic: modes, online client, analysis, game review
public/js/engine.js    Stockfish wrapper + bot definitions
public/js/bot-worker.js built-in alpha-beta engine for the beginner bots
public/engine/         Stockfish 19 (lite, WebAssembly)
public/pieces/         piece images
```

## Credits & licence

- Chess engine: [Stockfish](https://stockfishchess.org/) via [stockfish.js](https://github.com/nmrugg/stockfish.js), GPL-3.0
- Piece set: "cburnett" by Colin M.L. Burnett, GPL-2.0+/BSD/GFDL
- Everything else in this repo is released under GPL-3.0-or-later, because it ships Stockfish.
