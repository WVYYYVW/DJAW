// Several windows, and two tracks with their transition copied from one mix and pasted into another:
//   · a second window (File → New Window, and DJAW started again), each with its own autosave and analysis processes;
//   · Ctrl+C on the arrangement → the clipboard holds the pair; Ctrl+V in the other window inserts both tracks with the
//     transition, its lanes, effects and cues; the menu commands do the same at a chosen place; undo takes it back;
//   · text fields keep ordinary copy / paste; settings written by both windows keep both windows' changes.
//
//   node tests/e2e/multi-window.cjs dev | <path to DJAW executable>
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { _electron } = require('playwright-core');

const root = path.join(__dirname, '..', '..');
const target = process.argv[2] ?? 'dev';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'djaw-multi-'));
const out = path.join(root, 'e2e-out');
fs.mkdirSync(out, { recursive: true });

function writeWav(file, seconds, bpm, f0) {
  const sr = 44100, n = Math.round(sr * seconds), b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  const beat = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr, ph = t % beat;
    const v = Math.sin(2 * Math.PI * 55 * ph) * Math.exp(-ph * 9) * 0.6 + Math.sin(2 * Math.PI * f0 * t) * 0.18;
    const s = Math.max(-1, Math.min(1, v)) * 30000 | 0;
    b.writeInt16LE(s, 44 + i * 4); b.writeInt16LE(s, 46 + i * 4);
  }
  fs.writeFileSync(file, b);
}
const [A, B, C] = [['Pair A 128', 128, 220], ['Pair B 132', 132, 196], ['Other C 140', 140, 247]]
  .map(([n, bpm, f]) => { const p = path.join(work, n + '.wav'); writeWav(p, 50, bpm, f); return p; });

const results = [];
let ok = true;
const check = (name, good, detail = '') => { results.push({ name, good, detail }); if (!good) ok = false; console.log(`${good ? 'ok  ' : 'FAIL'} ${name}${detail ? ': ' + detail : ''}`); };

(async () => {
  const userData = path.join(work, 'userdata');
  const env = { ...process.env, DJAW_MUTE: '1', DJAW_USER_DATA: userData };
  const exe = target === 'dev' ? require(path.join(root, 'node_modules', 'electron')) : target;
  const args = [...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(target === 'dev' ? [root] : [])];
  const app = await _electron.launch({ executablePath: exe, args, cwd: target === 'dev' ? root : undefined, env, timeout: 120000 });
  const problems = [];
  const watch = p => {
    p.on('pageerror', e => { if (e.message !== 'illegal access') problems.push('pageerror: ' + e.message); });
    p.on('console', m => { if (m.type() === 'error' && !/illegal access|Autofill|DevTools|favicon/.test(m.text())) problems.push('console: ' + m.text().slice(0, 300)); });
    p.on('crash', () => problems.push('renderer crashed'));
  };
  app.on('window', watch);
  const w1 = await app.firstWindow();
  watch(w1);
  const until = async (w, f, ms, a) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await w.evaluate(f, a).catch(() => false)) return true; await w.waitForTimeout(300); } return false; };
  const ready = (w, n) => until(w, n => window.djaw && window.djaw.pending.length === 0 && window.djaw.clips.length === n && window.djaw.clips.every(c => window.djaw.waveforms.get(c.url)), 240000, n);
  const mixWindows = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().filter(w => /index\.html/.test(w.webContents.getURL())).length);
  const clipboardText = () => app.evaluate(({ clipboard }) => clipboard.readText());
  try {
    await until(w1, () => !!window.djaw && !!document.querySelector('.toolbar'), 60000);
    // The first mix: A → B, with a transition worth copying.
    await w1.evaluate(f => { void window.djaw.addFiles(f, { kind: 'mix', index: null }); }, [A, B]);
    if (!await ready(w1, 2)) throw new Error('mix 1 not ready');
    const source = await w1.evaluate(() => {
      const s = window.djaw, b = s.clips[1];
      s.setTransitionLength(b.id, 8);
      s.setTransitionStyle(b.id, 'filter');
      s.addFX(b.id, 'echo', 2, 2);
      s.addCue(b.id, 6);
      s.selectedClipID = b.id; s.changed();
      const c = s.clip(b.id);
      return { transition: c.transition, bars: c.transitionBars, lanes: JSON.stringify(c.lanes ?? null), fx: (c.fx ?? []).map(f => f.kind).join(), cues: (c.cues ?? []).length, mixIn: c.mixInBar, aOut: s.clips[0].mixOutBar };
    });

    // A second window from the menu (File → New Window).
    const opened = app.waitForEvent('window');
    await app.evaluate(({ Menu }) => {
      const find = items => { for (const it of items) { if (it.accelerator === 'CmdOrCtrl+Shift+N') return it; const s = it.submenu && find(it.submenu.items); if (s) return s; } return null; };
      find(Menu.getApplicationMenu().items).click();
    });
    const w2 = await opened;
    await until(w2, () => !!window.djaw && !!document.querySelector('.toolbar'), 60000);
    check('a second window opens', await mixWindows() === 2);
    const slots = [await w1.evaluate(() => window.djaw.constructor.autosavePath), await w2.evaluate(() => window.djaw.constructor.autosavePath)];
    check('each window has its own autosave file', slots[0] !== slots[1] && /Autosave\.djaw$/.test(slots[0]) && /Autosave-1\.djaw$/.test(slots[1]), slots.map(p => path.basename(p)).join(' / '));
    await w2.evaluate(f => { void window.djaw.addFiles([f], { kind: 'mix', index: null }); }, C);
    if (!await ready(w2, 1)) throw new Error('mix 2 not ready');
    check('both windows analyse at once (each its own analysis process)', await w1.evaluate(() => window.djaw.clips.length === 2 && window.djaw.clips.every(c => window.djaw.waveforms.get(c.url))));

    // Ctrl+C on the arrangement of window 1.
    await w1.bringToFront();
    await w1.click('canvas', { position: { x: 5, y: 5 } }).catch(() => {});
    await w1.evaluate(() => { const s = window.djaw; s.selectedClipID = s.clips[1].id; s.focusArea = 'main'; s.changed(); document.activeElement?.blur?.(); });
    await w1.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+C');
    await w1.waitForTimeout(300);
    const text = await clipboardText();
    check('Ctrl+C puts the pair on the clipboard', text === 'DJAW: Pair A 128 → Pair B 132', JSON.stringify(text));
    check('the window says so', await w1.evaluate(() => !!document.querySelector('.pair-toast')));

    // Ctrl+V in window 2 (after its selected track).
    await w2.bringToFront();
    await w2.evaluate(() => { const s = window.djaw; s.selectedClipID = s.clips[0].id; s.focusArea = 'main'; s.changed(); document.activeElement?.blur?.(); });
    await w2.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
    const pasted = await until(w2, () => window.djaw.clips.length === 3, 10000);
    check('Ctrl+V in the other window inserts both tracks', pasted);
    if (!await ready(w2, 3)) throw new Error('pasted tracks not ready');
    const got = await w2.evaluate(() => {
      const s = window.djaw, b = s.clips[2];
      return { titles: s.clips.map(c => c.title).join(' | '), transition: b.transition, bars: b.transitionBars, lanes: JSON.stringify(b.lanes ?? null), fx: (b.fx ?? []).map(f => f.kind).join(), cues: (b.cues ?? []).length, mixIn: b.mixInBar, aOut: s.clips[1].mixOutBar, selected: s.selectedClipID === b.id, ids: new Set(s.clips.map(c => c.id)).size, dirty: s.isDirty };
    });
    check('order: C, then A → B', got.titles === 'Other C 140 | Pair A 128 | Pair B 132', got.titles);
    check('the transition comes along (style, length, lanes)', got.transition === source.transition && got.bars === source.bars && got.lanes === source.lanes, `${got.transition} ${got.bars} bars`);
    check('…with the effects, cues and mix points', got.fx === source.fx && got.cues === source.cues && got.mixIn === source.mixIn && got.aOut === source.aOut, `${got.fx} · ${got.cues} cues · in ${got.mixIn} · out ${got.aOut}`);
    check('new ids, the pasted track selected, the mix edited', got.ids === 3 && got.selected && got.dirty);
    // It renders: the mix of window 2 plays through the pasted transition (the engine has every track's audio).
    check('the pasted tracks have their audio', await w2.evaluate(() => window.djaw.clips.every(c => window.djaw.pcmPaths.get(c.url))));

    // Undo takes both out; redo brings them back.
    await w2.evaluate(() => window.djaw.undo());
    check('undo takes the pair out', await w2.evaluate(() => window.djaw.clips.length === 1));
    await w2.evaluate(() => window.djaw.redo());
    check('redo puts it back', await w2.evaluate(() => window.djaw.clips.length === 3));

    // The menu commands: copy (window 1) and paste at the start (window 2's right-click "paste here").
    await w1.evaluate(() => { const s = window.djaw; s.selectedClipID = s.clips[0].id; s.copyPair(); });
    await w1.waitForTimeout(400);
    await w2.evaluate(() => window.djaw.pastePair(0));
    check('menu copy + paste at a chosen place', await until(w2, () => window.djaw.clips.map(c => c.title).join(' | ') === 'Pair A 128 | Pair B 132 | Other C 140 | Pair A 128 | Pair B 132', 10000),
      await w2.evaluate(() => window.djaw.clips.map(c => c.title).join(' | ')));

    // Text fields keep ordinary copy / paste.
    const before = await w2.evaluate(() => window.djaw.clips.length);
    await w2.evaluate(() => { const t = document.createElement('textarea'); t.id = 'mw-test'; t.value = 'plain words'; document.body.appendChild(t); t.focus(); t.select(); });
    await w2.keyboard.press(process.platform === 'darwin' ? 'Meta+C' : 'Control+C');
    await w2.waitForTimeout(200);
    check('copy in a text field copies its text', await clipboardText() === 'plain words');
    await w2.evaluate(() => { const t = document.getElementById('mw-test'); t.value = ''; t.focus(); });
    await w2.keyboard.press(process.platform === 'darwin' ? 'Meta+V' : 'Control+V');
    await w2.waitForTimeout(300);
    check('paste in a text field pastes text, not tracks', await w2.evaluate(n => document.getElementById('mw-test').value === 'plain words' && window.djaw.clips.length === n, before));
    await w2.evaluate(() => document.getElementById('mw-test').remove());
    // Ctrl+V with no tracks on the clipboard changes nothing (and the menu command says so).
    await w2.evaluate(() => { document.activeElement?.blur?.(); window.djaw.pastePair(); });
    await w2.waitForTimeout(400);
    check('a paste without tracks on the clipboard explains itself', await w2.evaluate(n => window.djaw.clips.length === n && /DJAW/.test(window.djaw.alertMessage ?? ''), before));
    await w2.evaluate(() => { window.djaw.alertMessage = null; window.djaw.changed(); });

    // Settings: each window writes only what it changed.
    await w2.evaluate(() => window.djaw.toggle('keepInLibrary'));
    await w1.evaluate(() => window.djaw.toggle('showMixWaveform'));
    const settings = JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8'));
    check('settings keep both windows\' changes', settings.keepInLibrary === true && settings.showMixWaveform === false, `keepInLibrary ${settings.keepInLibrary} · showMixWaveform ${settings.showMixWaveform}`);
    await w1.evaluate(() => window.djaw.toggle('showMixWaveform'));
    await w2.evaluate(() => window.djaw.toggle('keepInLibrary'));

    // DJAW started again: another window in the same app (not a second app).
    const second = spawn(exe, args, { cwd: target === 'dev' ? root : undefined, env, stdio: 'ignore' });
    const code = await new Promise(r => { second.on('exit', c => r(c)); setTimeout(() => r('still running'), 60000); });
    const three = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 30000) { if (await mixWindows() === 3) return true; await w1.waitForTimeout(300); } return false; })();
    check('starting DJAW again opens a window in the running app', code === 0 && three, `second start exited: ${code}`);
    if (code === 'still running') second.kill();

    // Closing a window leaves the others.
    for (const w of app.windows()) await w.evaluate(() => { if (window.djaw) { window.djaw.isDirty = false; } }).catch(() => {});
    // (Its close button: the window asks its mix first, which has nothing unsaved now.)
    await w2.evaluate(() => { setTimeout(() => window.close(), 0); }).catch(() => {});
    const two = await (async () => { const t0 = Date.now(); while (Date.now() - t0 < 15000) { if (await mixWindows() === 2) return true; await w1.waitForTimeout(300); } return false; })();
    check('closing one window keeps the rest open', two && await w1.evaluate(() => window.djaw.clips.length === 2));

    // Dragging tracks back to the library: from the arrangement, and from the browser's mix list.
    await w1.bringToFront();
    await w1.evaluate(() => { const s = window.djaw; s.alertMessage = null; if (!s.showBrowser) s.toggle('showBrowser'); s.zoomToFit(); s.changed(); });
    await w1.waitForTimeout(600);
    const spot = await w1.evaluate(() => {
      const v = window.djawTimeline, s = window.djaw, b = s.clips[1];
      const el = document.querySelector('.timeline canvas:last-of-type') ?? document.querySelector('.timeline canvas');
      const r = v.overlay.getBoundingClientRect();
      for (let y = 4; y < r.height; y += 4) for (let x = 4; x < r.width; x += 8) {
        const h = v.region(x + v.scrollX, y);
        if (h.kind === 'clip' && h.id === b.id && h.part === 'body') return { x: r.left + x, y: r.top + y };
      }
      void el;
      return null;
    });
    const lib = await w1.evaluate(() => { const r = document.querySelector('.library-section').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 120) }; });
    if (!spot) check('drag from the arrangement to the library', false, 'track not found on the timeline');
    else {
      await w1.mouse.move(spot.x, spot.y);
      await w1.mouse.down();
      await w1.mouse.move(spot.x + 20, spot.y, { steps: 4 });
      await w1.mouse.move(lib.x, lib.y, { steps: 12 });
      const lit = await w1.evaluate(() => document.querySelector('.library-section').classList.contains('drop-into'));
      await w1.mouse.up();
      await w1.waitForTimeout(300);
      const r = await w1.evaluate(() => ({ mix: window.djaw.clips.map(c => c.title), lib: window.djaw.library.map(c => c.title) }));
      check('drag from the arrangement to the library', lit && r.mix.length === 1 && r.lib.includes('Pair B 132'), JSON.stringify(r));
      await w1.evaluate(() => window.djaw.undo());
      check('…undo puts it back', await w1.evaluate(() => window.djaw.clips.length === 2));
    }
    const row = w1.locator('.track-row', { hasText: 'Pair A 128' }).first();
    await row.dragTo(w1.locator('.library-section .track-list'));
    await w1.waitForTimeout(300);
    const r2 = await w1.evaluate(() => ({ mix: window.djaw.clips.map(c => c.title), lib: window.djaw.library.map(c => c.title) }));
    check('drag from the mix list to the library', r2.mix.length === 1 && r2.lib.includes('Pair A 128'), JSON.stringify(r2));
    check('no errors in any window', problems.length === 0, problems.slice(0, 5).join(' · '));
  } catch (e) {
    check('run', false, String(e && e.stack || e));
  }
  try { for (const w of app.windows()) await w.evaluate(() => { if (window.djaw) window.djaw.isDirty = false; }).catch(() => {}); } catch { /* gone */ }
  await Promise.race([app.close().catch(() => {}), new Promise(r => setTimeout(r, 15000))]);
  fs.writeFileSync(path.join(out, 'multi-window.json'), JSON.stringify(results, null, 1));
  fs.rmSync(work, { recursive: true, force: true });
  console.log(ok ? 'multi-window: all good' : 'multi-window FAILED');
  process.exit(ok ? 0 : 1);
})();
