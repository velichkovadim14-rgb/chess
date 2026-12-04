/* Synthesised game sounds (Web Audio, no audio files needed). */
(function () {
  'use strict';
  let ctx = null;
  let enabled = true;

  function ac() {
    if (!ctx) {
      const C = window.AudioContext || window.webkitAudioContext;
      if (!C) return null;
      ctx = new C();
    }
    if (ctx.state === 'suspended') ctx.resume();
    return ctx;
  }

  // a short wooden "tok": filtered noise burst + low thump
  function knock(when, { freq = 900, decay = 0.07, gain = 0.6, thump = 160 } = {}) {
    const c = ac(); if (!c) return;
    const t = c.currentTime + (when || 0);
    const len = Math.floor(c.sampleRate * decay * 2);
    const buf = c.createBuffer(1, len, c.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, 4);
    const src = c.createBufferSource(); src.buffer = buf;
    const bp = c.createBiquadFilter(); bp.type = 'bandpass'; bp.frequency.value = freq; bp.Q.value = 1.2;
    const g = c.createGain(); g.gain.setValueAtTime(gain, t); g.gain.exponentialRampToValueAtTime(0.001, t + decay * 2);
    src.connect(bp).connect(g).connect(c.destination);
    src.start(t);

    const o = c.createOscillator(); o.type = 'sine';
    o.frequency.setValueAtTime(thump, t); o.frequency.exponentialRampToValueAtTime(thump / 2.5, t + decay);
    const og = c.createGain(); og.gain.setValueAtTime(gain * 0.9, t); og.gain.exponentialRampToValueAtTime(0.001, t + decay * 1.5);
    o.connect(og).connect(c.destination);
    o.start(t); o.stop(t + decay * 2);
  }

  function tone(when, freq, dur, type, gain) {
    const c = ac(); if (!c) return;
    const t = c.currentTime + (when || 0);
    const o = c.createOscillator(); o.type = type || 'sine'; o.frequency.value = freq;
    const g = c.createGain();
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gain || 0.2, t + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g).connect(c.destination);
    o.start(t); o.stop(t + dur + 0.05);
  }

  const Sound = {
    setEnabled(v) { enabled = !!v; },
    unlock() { ac(); },
    play(name) {
      if (!enabled) return;
      try {
        switch (name) {
          case 'move': knock(0, { freq: 1100, gain: 0.5 }); break;
          case 'capture': knock(0, { freq: 1700, decay: 0.05, gain: 0.75, thump: 220 }); knock(0.035, { freq: 800, decay: 0.05, gain: 0.35 }); break;
          case 'castle': knock(0, { freq: 1100, gain: 0.45 }); knock(0.11, { freq: 950, gain: 0.45 }); break;
          case 'check': knock(0, { freq: 1300, gain: 0.5 }); tone(0.02, 880, 0.18, 'triangle', 0.12); break;
          case 'promote': knock(0, { freq: 1100, gain: 0.5 }); tone(0.03, 660, 0.12, 'sine', 0.12); tone(0.1, 990, 0.18, 'sine', 0.12); break;
          case 'start': tone(0, 523, 0.18, 'sine', 0.16); tone(0.12, 784, 0.3, 'sine', 0.16); break;
          case 'end': tone(0, 784, 0.2, 'sine', 0.16); tone(0.15, 659, 0.2, 'sine', 0.16); tone(0.3, 523, 0.4, 'sine', 0.16); break;
          case 'win': tone(0, 523, 0.15, 'sine', 0.15); tone(0.12, 659, 0.15, 'sine', 0.15); tone(0.24, 784, 0.15, 'sine', 0.15); tone(0.36, 1047, 0.45, 'sine', 0.15); break;
          case 'illegal': tone(0, 160, 0.15, 'square', 0.06); break;
          case 'lowtime': tone(0, 1000, 0.08, 'square', 0.05); break;
          case 'notify': tone(0, 880, 0.1, 'sine', 0.12); tone(0.1, 1320, 0.15, 'sine', 0.12); break;
          case 'premove': knock(0, { freq: 1500, decay: 0.04, gain: 0.25 }); break;
        }
      } catch (e) { /* audio is best-effort */ }
    },
    forMove(mv, game) {
      if (!mv) return;
      if (game && game.inCheck()) return Sound.play('check');
      if (mv.promotion) return Sound.play('promote');
      if (mv.flags.includes('k') || mv.flags.includes('q')) return Sound.play('castle');
      if (mv.captured) return Sound.play('capture');
      Sound.play('move');
    }
  };
  window.Sound = Sound;
})();
