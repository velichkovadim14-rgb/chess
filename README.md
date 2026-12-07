# ♞ Gambit: play chess

A chess website you can play right in the browser: online play (quick match, invite links, ratings, leaderboard), 10 bots from beginner to full-strength Stockfish, engine-powered Game Review, an analysis board and pass & play. It's all static files, so it runs on GitHub Pages; online play goes through a free Firebase project (see **[SETUP-ONLINE.md](SETUP-ONLINE.md)**).

## Features

**Play online** (once Firebase is set up)
- Quick pairing at 9 time controls, matched by rating; **Play a Friend** with an invite link
- Live clocks with increments, flagging, draw offers, resign, abort, rematch, chat
- Elo ratings per category, a win/loss/draw record, a leaderboard, and watching live games
- A player who stays disconnected for 60 s loses by abandonment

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
- An unfinished game is saved and resumes when you come back

**Game Review & analysis**
- Every move is classified (Brilliant, Best, Excellent, Good, Book, Inaccuracy, Mistake, Miss, Blunder), with an accuracy score for each player, an eval graph and best-move arrows
- Analysis board with an eval bar and the top 3 Stockfish lines; import or export PGN and FEN
- Every finished game is saved under **My Games** (in your browser), ready to review

**Pass & play**: two players on one device, with an optional clock and board flipping

**Board**
- Drag & drop or click to move, legal-move dots, premoves, animations and sounds
- Right-click to draw arrows and highlight squares (Shift, Alt or Ctrl changes the colour)
- 7 board themes; settings for coordinates, auto-queen, animation speed and more
- Keyboard: ← → ↑ ↓ step through the moves, F flips the board
- Works on phones

## Single-file version

`gambit.html` is the whole game in **one file**: code, styles, pieces and the Stockfish engine are all embedded. Download it and double-click it to play in your browser, with no server and no internet needed. To rebuild it after changing the code:

```bash
node tools/build-single-file.js
```

## Run it locally

You need Node.js 18 or newer. There are no dependencies to install.

```bash
npm start
```

Then open http://localhost:3000. Any static file server pointed at `public/` works too.

## GitHub Pages

The `gh-pages` branch holds a copy of the `public/` folder and is published by GitHub Pages. To update the live site after changing the code:

```bash
git subtree split --prefix public -b gh-pages-new
git push -f origin gh-pages-new:gh-pages
git branch -D gh-pages-new
```

## Tests

```bash
npm test
```

This runs move-generation (perft) and rules tests on the chess engine.

## Project layout

```
public/index.html       the app
public/js/chess.js      chess rules engine
public/js/board.js      interactive board component
public/js/app.js        app logic: game modes, analysis, game review
public/js/online-firebase.js  online play over Firebase Realtime Database
public/firebase-config.js     your Firebase project settings (online play)
public/vendor/          Firebase SDK
database.rules.json     security rules to paste into Firebase
public/js/engine.js     Stockfish wrapper + bot definitions
public/js/bot-worker.js built-in alpha-beta engine for the beginner bots
public/engine/          Stockfish 19 (lite, WebAssembly)
public/pieces/          piece images
server.js               tiny local file server for `npm start`
```

## Credits & licence

- Chess engine: [Stockfish](https://stockfishchess.org/) via [stockfish.js](https://github.com/nmrugg/stockfish.js), GPL-3.0
- Online backend: [Firebase](https://firebase.google.com/) JS SDK, Apache-2.0
- Piece set: "cburnett" by Colin M.L. Burnett, GPL-2.0+/BSD/GFDL
- Everything else in this repo is released under GPL-3.0-or-later, because it ships Stockfish.
