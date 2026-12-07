/*
 * Bundles the whole site into ONE self-contained HTML file (gambit.html):
 * code, styles, piece images and the Stockfish WebAssembly engine are all embedded,
 * so it works by double-clicking the file — no server, no internet.
 *
 *   node tools/build-single-file.js
 */
'use strict';
const fs = require('fs');
const path = require('path');

const PUB = path.join(__dirname, '..', 'public');
const OUT = path.join(__dirname, '..', 'gambit.html');
const read = (p) => fs.readFileSync(path.join(PUB, p), 'utf8');
const b64 = (p) => fs.readFileSync(path.join(PUB, p)).toString('base64');
const svgUri = (name) => 'data:image/svg+xml;base64,' + b64('pieces/' + name + '.svg');
const noCloseTag = (s, label) => { if (/<\/script/i.test(s)) throw new Error(label + ' contains </script'); return s; };

// CSS with piece images inlined
const css = read('css/style.css').replace(/url\(\.\.\/pieces\/(\w+)\.svg\)/g, (_, n) => `url(${svgUri(n)})`);

// worker sources
const chessJs = read('js/chess.js');
const botWorker = chessJs + '\n' + read('js/bot-worker.js').replace(/^importScripts\([^)]*\);?$/m, '');
const stockfish = read('engine/stockfish-19-lite-single.js');
const wasm = b64('engine/stockfish-19-lite-single.wasm');

// The Stockfish loader fetches its .wasm by URL; inside a Blob worker we answer that fetch from memory.
const wasmShim = `(function(){
  var b = atob(self.__GAMBIT_WASM); var u = new Uint8Array(b.length);
  for (var i = 0; i < b.length; i++) u[i] = b.charCodeAt(i);
  delete self.__GAMBIT_WASM;
  var realFetch = self.fetch;
  self.fetch = function (url, opts) {
    if (String(url).indexOf('.wasm') !== -1) return Promise.resolve(new Response(u, { status: 200, headers: { 'Content-Type': 'application/wasm' } }));
    return realFetch.apply(self, arguments);
  };
})();\n`;

const loader = `
(function () {
  function text(id) { return document.getElementById(id).textContent; }
  var cache = {};
  function blobUrl(key, parts) {
    if (!cache[key]) cache[key] = URL.createObjectURL(new Blob(parts, { type: 'text/javascript' }));
    return cache[key];
  }
  window.GAMBIT_WORKERS = {
    bot: function () { return blobUrl('bot', [text('src-bot')]); },
    stockfish: function () {
      // the hash tells the Stockfish loader which "file" to fetch for its wasm
      return blobUrl('sf', ['self.__GAMBIT_WASM="', text('src-wasm').trim(), '";\\n', text('src-shim'), text('src-sf')]) + '#gambit-stockfish.wasm';
    }
  };
})();`;

let html = read('index.html');
html = html.replace('<link rel="icon" href="pieces/wN.svg" type="image/svg+xml">', `<link rel="icon" href="${svgUri('wN')}" type="image/svg+xml">`);
html = html.replace('<link rel="stylesheet" href="css/style.css">', () => `<style>\n${css}\n</style>`);

const appScripts = ['js/chess.js', 'js/ui.js', 'js/sound.js', 'js/board.js', 'js/engine.js', 'js/app.js'];
const inlineScripts =
  `<script type="text/plain" id="src-bot">${noCloseTag(botWorker, 'bot worker')}</script>\n` +
  `<script type="text/plain" id="src-shim">${wasmShim}</script>\n` +
  `<script type="text/plain" id="src-sf">${noCloseTag(stockfish, 'stockfish')}</script>\n` +
  `<script type="text/plain" id="src-wasm">${wasm}</script>\n` +
  `<script>${loader}</script>\n` +
  appScripts.map(s => `<script>\n${noCloseTag(read(s), s)}\n</script>`).join('\n');

const firstTag = '  <script src="js/chess.js"></script>';
const start = html.indexOf(firstTag);
const endTag = '<script src="js/app.js"></script>';
const end = html.indexOf(endTag) + endTag.length;
if (start < 0 || end < endTag.length) throw new Error('could not find script tags in index.html');
html = html.slice(0, start) + inlineScripts + html.slice(end);
if (/src="js\/|href="css\/|pieces\/\w+\.svg/.test(html)) throw new Error('a local file reference was left in the output');

fs.writeFileSync(OUT, html);
console.log(`Wrote ${OUT} (${(fs.statSync(OUT).size / 1048576).toFixed(1)} MB)`);
