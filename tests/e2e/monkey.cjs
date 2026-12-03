// Random-operation stress test ("monkey"): hundreds of edits, playback moves, panel and window changes, undo / redo,
// language switches, saves… in a random but repeatable order, checking after every step that the app is still
// alive, responsive, error-free and consistent — and, while it plays, that the playhead moves and sound comes out.
//
//   node tests/e2e/monkey.cjs dev|<path to DJAW executable> [steps] [seed]
// Exits 1 on the first failure (the steps up to it are printed, so `seed` reproduces it).
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

const root = path.join(__dirname, '..', '..');
const target = process.argv[2] ?? 'dev';
const STEPS = Number(process.argv[3] ?? 300);
const SEED = Number(process.argv[4] ?? Date.now() % 100000);
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'djaw-monkey-'));
const out = path.join(root, 'e2e-out');
fs.mkdirSync(out, { recursive: true });

let seed = SEED >>> 0;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 2 ** 32; };
const pick = a => a[Math.floor(rnd() * a.length)];
const int = (a, b) => a + Math.floor(rnd() * (b - a + 1));

function writeWav(file, seconds, bpm, f0) {
  const sr = 44100, n = Math.round(sr * seconds), b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  const beat = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr, ph = t % beat, bar = Math.floor(t / (beat * 4));
    const v = Math.sin(2 * Math.PI * 55 * ph) * Math.exp(-ph * 9) * 0.6 + Math.sin(2 * Math.PI * f0 * (1 + (bar % 4) * 0.25) * t) * 0.18
      + (Math.floor(t / beat) % 2 ? Math.sin(2 * Math.PI * 1800 * t) * Math.exp(-ph * 40) * 0.15 : 0);
    const s = Math.max(-1, Math.min(1, v)) * 30000 | 0;
    b.writeInt16LE(s, 44 + i * 4); b.writeInt16LE(s, 46 + i * 4);
  }
  fs.writeFileSync(file, b);
}

const tracks = [['Monkey A 128', 128, 220, 80], ['Monkey B 132', 132, 196, 70], ['Monkey C 140', 140, 247, 75], ['Monkey D 126', 126, 165, 60]]
  .map(([n, bpm, f, s]) => { const p = path.join(work, n + '.wav'); writeWav(p, s, bpm, f); return p; });

(async () => {
  const env = { ...process.env, DJAW_MUTE: '1', DJAW_USER_DATA: path.join(work, 'userdata'), ELECTRON_ENABLE_LOGGING: '1' };
  const launch = target === 'dev'
    ? { executablePath: require(path.join(root, 'node_modules', 'electron')), args: [root], cwd: root, env }
    : { executablePath: target, args: [], env };
  if (process.platform === 'linux') launch.args.unshift('--no-sandbox');
  const app = await _electron.launch({ ...launch, timeout: 120000 });
  const win = await app.firstWindow();
  // The main process's own reports (why a renderer went away).
  const mainLog = [];
  for (const st of [app.process().stdout, app.process().stderr]) st?.on('data', d => { for (const l of String(d).split(/\r?\n/)) if (/\[DJAW\]|gone|crash|killed|OOM|out of memory/i.test(l)) { mainLog.push(l.slice(0, 300)); if (mainLog.length > 30) mainLog.shift(); } });
  const problems = [];
  // Errors from the page. (A preview window opened by window.open is a separate page: its errors count too.)
  const recent = [];
  const watch = p => {
    p.on('console', m => { recent.push(`[${m.type()}] ${m.text().slice(0, 200)}`); if (recent.length > 40) recent.shift(); });
    // "illegal access" without a name comes from Playwright itself when a preview window closes (see CLAUDE.md).
    p.on('pageerror', e => { if (e.message !== 'illegal access') problems.push('pageerror: ' + e.message); });
    p.on('console', m => { if (m.type() === 'error' && !/illegal access|Autofill|DevTools|ERR_FILE_NOT_FOUND.*favicon/.test(m.text())) problems.push('console: ' + m.text().slice(0, 300)); });
    p.on('crash', () => problems.push('renderer crashed'));
  };
  watch(win);
  app.on('window', p => watch(p));
  const log = [];
  const logFile = path.join(out, 'monkey-log.txt');
  fs.writeFileSync(logFile, `seed ${SEED}\n`);
  const note = line => { log.push(line); fs.appendFileSync(logFile, line + '\n'); };
  /** Anything outside the page (input, the main process): a time limit too, so a stuck step is reported, not waited on. */
  const limit = (p, ms, what) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`${what}: no answer in ${ms} ms (stuck?)`)), ms))]);
  const ev = (f, a, ms = 15000) => Promise.race([win.evaluate(f, a), new Promise((_, rej) => setTimeout(() => rej(new Error(`no answer in ${ms} ms (stuck?)`)), ms))]);
  const until = async (f, ms, a) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(f, a).catch(() => false)) return true; await win.waitForTimeout(300); } return false; };
  // The main window (not the visuals preview, which is a window of its own).
  const MAIN = `(BW) => BW.getAllWindows().find(w => /index\\.html/.test(w.webContents.getURL())) ?? BW.getAllWindows()[0]`;
  const sendMenu = (cmd, arg) => app.evaluate(({ BrowserWindow }, [c, a, m]) => eval(m)(BrowserWindow).webContents.send('menu', c, a), [cmd, arg, MAIN]);
  let failed = null;
  const fail = async (why) => {
    failed = why;
    try { await limit(win.screenshot({ path: path.join(out, 'monkey-fail.png') }), 15000, 'screenshot'); } catch { /* gone */ }
  };

  try {
    await until(() => !!window.djaw && !!document.querySelector('.toolbar'), 90000);
    await ev(f => { void window.djaw.addFiles(f.slice(0, 3), { kind: 'mix', index: null }); void window.djaw.addFiles(f.slice(3), { kind: 'library', index: null }); }, tracks);
    if (!await until(() => window.djaw.pending.length === 0 && window.djaw.clips.length === 3 && window.djaw.library.length >= 1 && window.djaw.clips.every(c => window.djaw.waveforms.get(c.url)), 400000)) throw new Error('tracks not ready');
    // Stems for one track (the stem lanes and vocal / instrumental layers then really use them).
    await ev(async () => { const s = window.djaw; if (s.stemsAvailable()) { s.prepareStems([s.clips[1].url]); const t0 = Date.now(); while (s.stemProgress.size && Date.now() - t0 < 300000) await new Promise(r => setTimeout(r, 500)); } }, null, 320000);
    await app.evaluate(({ ipcMain }, f) => { ipcMain.removeHandler('dialog:save'); ipcMain.handle('dialog:save', () => f); }, path.join(work, 'monkey.djaw'));
    // (Undo starts from the mix as set up: undoing past adding the tracks empties the mix, which is fine but not
    // what the checks below are about.)
    await ev(() => { const s = window.djaw; s.undoStack = []; s.redoStack = []; });
    console.log(`monkey: ${STEPS} steps, seed ${SEED}`);

    // The operations. Each gets the random numbers it needs from here, so a seed replays the same run.
    const L = (() => {
      const styles = ['crossfade', 'bassSwap', 'filter', 'echoOut', 'cut', 'brake', 'backspin', 'custom'];
      const laneKeys = ['inVolume', 'outVolume', 'inLow', 'outLow', 'inMid', 'inHigh', 'outHigh', 'inFilter', 'outEcho', 'inVocal', 'outVocal', 'inInstrumental', 'outInstrumental', 'inDrums', 'outBass'];
      const tabs = ['overview', 'mix', 'track', 'transition', 'cue', 'loop', 'fx', 'sampler', 'deck'];
      const fx = ['lowPass', 'highPass', 'echo', 'reverb', 'flanger', 'phaser', 'gate', 'crush', 'roll'];
      const langs = ['ja', 'en', 'ko', 'de', 'zh-Hans'];
      return [
        ['play / pause', 8, () => ({}), () => window.djaw.togglePlay()],
        ['seek', 6, () => ({ f: rnd() }), ({ f }) => { const s = window.djaw; s.seek(f * Math.max(1, s.mixDuration - 1)); }],
        ['preview a transition', 4, () => ({ k: rnd() }), ({ k }) => { const s = window.djaw; if (s.clips.length > 1) s.previewTransition(s.clips[1 + Math.floor(k * (s.clips.length - 1))].id); }],
        ['transition length', 5, () => ({ k: rnd(), b: pick([0, 1, 2, 4, 8, 16, 32]) }), ({ k, b }) => { const s = window.djaw; if (s.clips.length > 1) s.setTransitionLength(s.clips[1 + Math.floor(k * (s.clips.length - 1))].id, b); }],
        ['transition style', 5, () => ({ k: rnd(), st: pick(styles) }), ({ k, st }) => { const s = window.djaw; if (s.clips.length > 1) s.setTransitionStyle(s.clips[1 + Math.floor(k * (s.clips.length - 1))].id, st); }],
        ['draw a lane', 6, () => ({ k: rnd(), key: pick(laneKeys), pts: Array.from({ length: int(2, 6) }, () => [rnd(), rnd()]) }), ({ k, key, pts }) => {
          const s = window.djaw; if (s.clips.length < 2) return;
          const c = s.clips[1 + Math.floor(k * (s.clips.length - 1))];
          s.applyTransition(c.id, 'custom', Math.max(1, c.transitionBars));
          const p = pts.map(([x, y], i) => ({ id: 'm' + i + Math.random().toString(36).slice(2, 6), x, y })).sort((a, b) => a.x - b.x);
          p[0].x = 0; p[p.length - 1].x = 1;
          s.setLanes(c.id, { ...s.clip(c.id).lanes, [key]: p });
        }],
        ['mix-out bar', 3, () => ({ k: rnd(), d: int(-8, 8) }), ({ k, d }) => { const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (c) s.setMixOut(c.id, c.mixOutBar + d); }],
        ['mix-in bar', 3, () => ({ k: rnd(), d: int(-3, 6) }), ({ k, d }) => { const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (c) s.setMixIn(c.id, c.mixInBar + d); }],
        ['tempo change', 3, () => ({ k: rnd(), on: rnd() < 0.6, bpm: int(110, 180), bars: pick([null, 0, 1, 4, 16]) }), ({ k, on, bpm, bars }) => {
          const s = window.djaw; if (s.clips.length < 2) return; const c = s.clips[1 + Math.floor(k * (s.clips.length - 1))];
          s.setTempoChange(c.id, on); if (on) { s.setTrackTempo(c.id, bpm); s.setTempoBars(c.id, bars); }
        }],
        ['key lock / shift', 3, () => ({ k: rnd(), on: rnd() < 0.5, sh: int(-3, 3) }), ({ k, on, sh }) => { const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (c) { s.setKeyLock(c.id, on); s.setKeyShift(c.id, sh); } }],
        ['master BPM', 2, () => ({ bpm: int(118, 175) }), ({ bpm }) => window.djaw.setMasterBPM(bpm)],
        ['loop / jump', 3, () => ({ k: rnd(), bar: int(2, 20), bars: pick([0.5, 1, 2, 4]), rep: int(1, 4), jump: rnd() < 0.3, clear: rnd() < 0.25 }), ({ k, bar, bars, rep, jump, clear }) => {
          const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (!c) return;
          if (clear) s.removeAllEdits(c.id); else if (jump) s.addJump(c.id, bar, bars); else s.addLoop(c.id, bar, bars, rep);
        }],
        ['effect', 3, () => ({ k: rnd(), kind: pick(fx), bar: int(0, 24), clear: rnd() < 0.25 }), ({ k, kind, bar, clear }) => {
          const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (!c) return;
          if (clear) s.removeAllFX(c.id); else s.addFX(c.id, kind, bar);
        }],
        ['layer', 3, () => ({ k: rnd(), bar: int(0, 12), parts: pick(['all', 'vocals', 'instrumental']), remove: rnd() < 0.3 }), ({ k, bar, parts, remove }) => {
          const s = window.djaw;
          if (remove && s.layers.length) { s.removeLayer(s.layers[0].id); return; }
          const host = s.clips[Math.floor(k * s.clips.length)], lib = s.library[0];
          if (!host || !lib) return;
          const id = s.addLayer(host.id, lib.id, bar);
          const l = s.layers[s.layers.length - 1];
          if (l) s.setLayerParts(l.id, parts);
        }],
        // Two tracks with their transition, copied and pasted into the same mix (the way it goes into another window).
        ['copy & paste 2 tracks', 2, () => ({ k: rnd(), at: rnd() }), ({ k, at }) => {
          const s = window.djaw; if (s.clips.length < 2 || s.clips.length > 7) return;
          s.selectedClipID = s.clips[Math.floor(k * s.clips.length)].id;
          const p = s.pairPayload(); if (p) s.insertPair(JSON.parse(JSON.stringify(p)), Math.floor(at * (s.clips.length + 1)));
        }],
        ['undo / redo', 6, () => ({ n: int(1, 6), redo: rnd() < 0.4 }), ({ n, redo }) => { const s = window.djaw; for (let i = 0; i < n; i++) redo ? s.redo() : s.undo(); }],
        ['panel tab', 5, () => ({ tab: pick(tabs), k: rnd() }), ({ tab, k }) => { const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (c) s.selectedClipID = c.id; s.openPanel(tab); s.changed(); }],
        ['maximize panel', 2, () => ({}), () => window.djaw.togglePanelMaximized()],
        ['reorder', 2, () => ({ a: rnd(), b: rnd() }), ({ a, b }) => { const s = window.djaw; const n = s.clips.length; if (n > 1) s.moveClips([Math.floor(a * n)], Math.floor(b * (n + 1))); }],
        ['remove / add back', 2, () => ({ k: rnd() }), ({ k }) => {
          const s = window.djaw;
          if (s.clips.length > 2) { s.removeFromMix(s.clips[Math.floor(k * s.clips.length)].id); return; }
          const lib = s.library.find(c => !s.isInMix(c.id)) ?? s.library[0];
          if (lib) s.addToMix(lib.id);
        }],
        ['name card', 2, () => ({ k: rnd(), off: int(-8, 8), at: pick([null, 'start', 'switch', 'end']) }), ({ k, off, at }) => { const s = window.djaw; const c = s.clips[Math.floor(k * s.clips.length)]; if (c) { s.setInfoOffset(c.id, off); s.setInfoAt(c.id, at); } }],
        ['sampler hit', 2, () => ({ beat: int(0, 200), pad: int(0, 7) }), ({ beat, pad }) => { const s = window.djaw; if (!s.samples?.length) s.loadStandardKit(); const smp = s.samples?.[pad % Math.max(1, s.samples.length)]; if (smp) s.placeHit(smp.id, beat); }],
        ['simplify / auto transition', 1, () => ({ k: rnd(), auto: rnd() < 0.5 }), ({ k, auto }) => { const s = window.djaw; if (s.clips.length < 2) return; const c = s.clips[1 + Math.floor(k * (s.clips.length - 1))]; auto ? s.autoMixTransition(c.id) : s.simplifyTransition(c.id); }],
        // Playwright attaching to a newly opened window can itself take the renderer down (abnormal-exit, never without
        // Playwright: tests/e2e/preview-stress.cjs opens it over plain CDP, with edits while it is open). Off unless asked.
        ['visuals preview', process.env.MONKEY_PREVIEW ? 1 : 0, () => ({}), () => { const s = window.djaw; s.showVisualPreview = !s.showVisualPreview; s.changed(); }],
        ['visual style', 1, () => ({ st: pick(['auto', 'pulse', 'tunnel', 'lasers', 'spectrum']) }), ({ st }) => { window.djaw.visualStyle = st; window.djaw.changed(); }],
        ['scrub', 2, () => ({ a: rnd(), b: rnd() }), ({ a, b }) => { const s = window.djaw; const d = Math.max(1, s.mixDuration - 1); s.beginScrub(); s.scrub(a * d); s.scrub(b * d); s.endScrub(b * d); }],
        ['zoom', 1, () => ({ f: pick([0.5, 0.8, 1.25, 2]) }), ({ f }) => window.djaw.zoom(f)],
        // Outside the page: keys, window size, full screen, language, save.
        // Real pointer gestures on the views (where most hand-made edits happen).
        ['drag on the timeline', 4, () => ({ x0: rnd(), y0: rnd(), dx: rnd() - 0.5, dy: (rnd() - 0.5) * 0.3, mods: pick([[], [], ['Alt'], ['Shift']]) }), { ui: '.timeline' }],
        ['drag in a lane', 4, () => ({ x0: rnd(), y0: rnd(), dx: (rnd() - 0.5) * 0.6, dy: (rnd() - 0.5) * 0.8, mods: pick([[], [], ['Alt']]), open: 'transition' }), { ui: '.lane-canvas' }],
        ['click the ruler', 2, () => ({ x0: rnd(), y0: 0.5, dx: 0, dy: 0, mods: [], open: 'transition' }), { ui: '.bar-ruler' }],
        ['drag the name card', 2, () => ({ x0: rnd(), y0: 0.5, dx: (rnd() - 0.5) * 0.5, dy: 0, mods: [], open: 'track' }), { ui: '.card-strip-canvas' }],
        ['drag in the overview', 1, () => ({ x0: rnd(), y0: rnd(), dx: (rnd() - 0.5) * 0.3, dy: 0, mods: [], open: 'overview' }), { ui: '.overview canvas, .panel-body canvas' }],
        ['keys', 3, () => ({ keys: Array.from({ length: int(1, 3) }, () => pick(['Space', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'Escape', 'Control+z', 'Control+Shift+z', 'Tab', 'Control+c'])) }), 'keys'],
        ['window size', 2, () => ({ w: int(900, 1900), h: int(600, 1150) }), 'size'],
        ['full screen', 1, () => ({ on: rnd() < 0.5 }), 'fullscreen'],
        ['language', 1, () => ({ lang: pick(langs) }), 'language'],
        ['save', 1, () => ({}), 'save'],
      ];
    })();
    const total = L.reduce((a, o) => a + o[1], 0);
    const choose = () => { let r = rnd() * total; for (const o of L) { r -= o[1]; if (r <= 0) return o; } return L[0]; };

    const check = async (step, label) => {
      const t0 = Date.now();
      const alive = await ev(() => 1 + 1, null, 8000).catch(e => String(e));
      if (alive !== 2) return `not responding after "${label}": ${alive}`;
      const st = await ev(() => {
        const s = window.djaw;
        const bad = [];
        if (!document.querySelector('.toolbar')) bad.push('window is blank (no toolbar)');
        if (/Minified React error|Something went wrong/.test(document.body.innerText.slice(0, 2000))) bad.push('React error on screen');
        s.clips.forEach((c, i) => {
          for (const k of ['start', 'trimStart', 'trimEnd', 'bpm', 'mixInBar', 'mixOutBar', 'transitionBars', 'firstBeat']) if (!Number.isFinite(c[k])) bad.push(`clip ${i} ${k} = ${c[k]}`);
          if (c.trimEnd <= c.trimStart) bad.push(`clip ${i} empty (${c.trimStart}…${c.trimEnd})`);
          if (i > 0 && c.start < s.clips[i - 1].start - 1e-6) bad.push(`clip ${i} starts before clip ${i - 1}`);
        });
        if (!Number.isFinite(s.mixDuration) || s.mixDuration <= 0) bad.push(`mix duration ${s.mixDuration}`);
        if (!Number.isFinite(s.playhead)) bad.push(`playhead ${s.playhead}`);
        return { bad, playing: s.isPlaying, t: s.playhead, dur: s.mixDuration, alert: s.alertMessage };
      }, null, 8000).catch(e => ({ bad: [String(e)] }));
      if (st.bad?.length) return `after "${label}": ${st.bad.join('; ')}`;
      if (st.alert && !/stem|ステム/i.test(st.alert)) { note(`  (alert: ${String(st.alert).slice(0, 120)})`); await ev(() => { window.djaw.alertMessage = null; window.djaw.changed(); }); }
      // Playing: the playhead moves and sound comes out (every few steps; it takes a second).
      if (st.playing && step % 4 === 0 && st.t < st.dur - 4) {
        const r = await ev(async () => {
          // (Starting again after a seek takes a moment on a slow machine: measure once it has settled.)
          await new Promise(r => setTimeout(r, 900));
          // The sound's own clock (the shown playhead follows it on animation frames, which a hidden or full-screen
          // window on a CI machine may not get).
          const s = window.djaw, t0 = s.player.currentTime; let sum = 0, n = 0;
          // How often playback starts over while we watch (each start goes back to the playhead).
          if (!s.player.__counted) { const st = s.player.start.bind(s.player); s.player.start = (...a) => { s.player.__starts = (s.player.__starts ?? 0) + 1; return st(...a); }; s.player.__counted = true; }
          const starts0 = s.player.__starts ?? 0;
          // The audio device's own clock: on a machine without a sound card it can itself run slow.
          const ctx = s.player.ctx, c0 = ctx?.currentTime ?? 0, w0 = performance.now();
          let frames = 0; const count = () => { frames++; if (frames < 1000) requestAnimationFrame(count); }; requestAnimationFrame(count);
          const prev = s.player.onTap;
          s.player.onTap = m => { for (let i = 0; i < m.length; i += 8) { sum += m[i] * m[i]; n++; } };
          await s.player.setTap(true);
          await new Promise(r => setTimeout(r, 1500));
          await s.player.setTap(false); s.player.onTap = prev;
          const fps = frames / 1.5, starts = (s.player.__starts ?? 0) - starts0;
          const device = ctx ? (ctx.currentTime - c0) / ((performance.now() - w0) / 1000) : 1;
          return { moved: s.isPlaying ? s.player.currentTime - t0 : null, rms: Math.sqrt(sum / Math.max(1, n)), n, playing: s.isPlaying, fps, starts, device,
            drift: s.isPlaying && fps > 20 ? Math.abs(s.playhead - s.player.currentTime) : 0 };
        }, null, 10000).catch(e => ({ err: String(e) }));
        if (r.err) return `while playing after "${label}": ${r.err}`;
        if (r.playing && r.device < 0.7) { note(`  (the audio device itself ran at ${(r.device * 100).toFixed(0)}% speed: this machine's sound output, not DJAW)`); }
        else if (r.playing && r.moved != null && r.moved < 0.6 && r.moved > -0.01) return `playback stuck after "${label}" (the sound moved ${r.moved.toFixed(2)} s in 1.5 s; ${r.fps.toFixed(0)} frames/s; started over ${r.starts}×; audio device at ${(r.device * 100).toFixed(0)}% speed)`;
        if (r.playing && r.n < 50) return `no audio reaches the player after "${label}" (${r.n} samples)`;
        if (r.playing && r.drift > 0.25) return `the shown position is ${r.drift.toFixed(2)} s off the sound after "${label}"`;
      }
      const ms = Date.now() - t0;
      if (ms > 6000) return `checks took ${ms} ms after "${label}" (the window is slow to answer)`;
      return null;
    };

    for (let step = 1; step <= STEPS && !failed; step++) {
      const [label, , args, run] = choose();
      const a = args();
      note(`${step}. ${label} ${JSON.stringify(a)}`);
      const t0 = Date.now();
      try {
        await limit((async () => {
          if (run && typeof run === 'object' && run.ui) {
            if (a.open) await ev(([tab]) => { const s = window.djaw; if (s.clips.length > 1 && (!s.selectedClipID || s.index(s.selectedClipID) == null || s.index(s.selectedClipID) === 0)) s.selectedClipID = s.clips[1].id; s.openPanel(tab); s.changed(); }, [a.open]);
            await win.waitForTimeout(150);
            const els = await win.locator(run.ui).all();
            const vis = [];
            for (const e of els) { const b = await e.boundingBox().catch(() => null); if (b && b.width > 10 && b.height > 6) vis.push(b); }
            if (vis.length) {
              const b = vis[Math.floor(a.x0 * 997) % vis.length];
              const x = b.x + 3 + a.x0 * (b.width - 6), y = b.y + 2 + a.y0 * (b.height - 4);
              for (const m of a.mods) await win.keyboard.down(m);
              await win.mouse.move(x, y); await win.mouse.down();
              await win.mouse.move(x + a.dx * b.width, y + a.dy * b.height, { steps: 6 });
              await win.mouse.up();
              for (const m of a.mods) await win.keyboard.up(m);
            }
          } else if (run === 'keys') { await win.mouse.click(700, 120).catch(() => {}); for (const k of a.keys) await win.keyboard.press(k); }
          else if (run === 'size') await app.evaluate(({ BrowserWindow }, [w, h, m]) => { const b = eval(m)(BrowserWindow); if (b.isFullScreen()) b.setFullScreen(false); b.setSize(w, h); }, [a.w, a.h, MAIN]);
          else if (run === 'fullscreen') await app.evaluate(({ BrowserWindow }, [on, m]) => eval(m)(BrowserWindow).setFullScreen(on), [a.on, MAIN]);
          else if (run === 'language') await sendMenu('language', a.lang);
          else if (run === 'save') {
            const t = Date.now();
            await sendMenu('saveAs');
            const done = await until(() => !window.djaw.isDirty || !!window.djaw.alertMessage, 150000);
            note(`  (save ${done ? 'finished' : 'NOT finished'} in ${((Date.now() - t) / 1000).toFixed(1)} s)`);
            if (!done) throw new Error('the save did not finish in 150 s');
          }
          else if (typeof run === 'function') await ev(run, a, 20000);
        })(), 170000, label);
      } catch (e) { await fail(`step ${step} "${label}" threw: ${String(e).slice(0, 400)}`); break; }
      const took = Date.now() - t0;
      // Pointer gestures are several real events (each redraws); everything else should be near-instant.
      const allowed = run && typeof run === 'object' ? 12000 : 5000;
      if (took > 1500) note(`  (slow: ${took} ms)`);
      if (took > allowed && run !== 'save') { await fail(`step ${step} "${label}" took ${took} ms (stuck?)`); break; }
      await win.waitForTimeout(run === 'fullscreen' || run === 'size' ? 400 : 120);
      const bad = await check(step, label);
      if (problems.length) { await fail(`step ${step} "${label}": ${problems.splice(0).join(' | ')}`); break; }
      if (bad) { await fail(`step ${step}: ${bad}`); break; }
      if (step % 25 === 0) {
        const mem = await ev(() => Math.round((performance.memory?.usedJSHeapSize ?? 0) / 1e6), null, 5000).catch(() => -1);
        console.log(`  ${step} steps ok (heap ${mem} MB)`);
      }
    }
  } catch (e) { await fail(String(e)); }
  if (failed) {
    console.log('FAIL', failed);
    console.log('steps:\n' + log.slice(-25).join('\n'));
    console.log('last console messages:\n' + recent.join('\n'));
    console.log('main process:\n' + mainLog.join('\n'));
  } else console.log(`monkey: ${STEPS} steps passed (seed ${SEED})`);
  fs.appendFileSync(logFile, failed ? 'FAIL ' + failed + '\n' : 'ok\n');
  try { await ev(() => { window.djaw.isDirty = false; }, null, 3000); } catch { /* gone */ }
  await limit(app.close(), 20000, 'close').catch(() => { try { app.process().kill('SIGKILL'); } catch { /* gone */ } });
  fs.rmSync(work, { recursive: true, force: true });
  process.exit(failed ? 1 : 0);
})();
