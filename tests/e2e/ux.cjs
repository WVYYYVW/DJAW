// Small UX checks over every tab: keys typed into a text field stay in the field (no playback, no edit, no tab
// switch), and every tab, editor and sheet fits a small window without anything cut off or overlapping.
//   node tests/e2e/ux.cjs dev | <path to DJAW executable>
'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _electron } = require('playwright-core');

const root = path.join(__dirname, '..', '..');
const target = process.argv[2] ?? 'dev';
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'djaw-ux-'));
const out = path.join(root, 'e2e-out');
fs.mkdirSync(out, { recursive: true });

function wav(file, seconds, bpm, f0) {
  const sr = 44100, n = sr * seconds, b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  const beat = 60 / bpm;
  for (let i = 0; i < n; i++) {
    const t = i / sr, ph = t % beat;
    const v = Math.sin(2 * Math.PI * 55 * ph) * Math.exp(-ph * 8) * 0.6 + Math.sin(2 * Math.PI * f0 * t) * 0.15;
    const s = Math.max(-1, Math.min(1, v)) * 30000 | 0;
    b.writeInt16LE(s, 44 + i * 4); b.writeInt16LE(s, 46 + i * 4);
  }
  fs.writeFileSync(file, b);
}

const results = [];
let ok = true;
const check = (name, good, detail = '') => { results.push({ name, good, detail }); if (!good) ok = false; console.log(`${good ? 'ok  ' : 'FAIL'} ${name}${detail ? ': ' + (typeof detail === 'string' ? detail : JSON.stringify(detail)) : ''}`); };

(async () => {
  const files = [['UX One 170', 170, 220], ['UX Two 172', 172, 330]].map(([n, bpm, f]) => { const p = path.join(work, n + '.wav'); wav(p, 70, bpm, f); return p; });
  const env = { ...process.env, DJAW_MUTE: '1', DJAW_USER_DATA: path.join(work, 'ud') };
  const exe = target === 'dev' ? require(path.join(root, 'node_modules', 'electron')) : target;
  const args = [...(process.platform === 'linux' ? ['--no-sandbox'] : []), ...(target === 'dev' ? [root] : [])];
  const app = await _electron.launch({ executablePath: exe, args, cwd: target === 'dev' ? root : undefined, env, timeout: 120000 });
  const w = await app.firstWindow();
  const problems = [];
  w.on('pageerror', e => { if (e.message !== 'illegal access') problems.push(e.message); });
  const ev = (f, a) => w.evaluate(f, a);
  const until = async (f, ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await ev(f).catch(() => false)) return true; await w.waitForTimeout(300); } return false; };
  try {
    await until(() => !!window.djaw && !!document.querySelector('.toolbar'), 60000);
    await ev(f => { void window.djaw.addFiles(f, { kind: 'mix', index: null }); }, files);
    if (!await until(() => window.djaw.pending.length === 0 && window.djaw.clips.length === 2 && window.djaw.clips.every(c => window.djaw.waveforms.get(c.url)), 240000)) throw new Error('tracks not ready');
    await ev(() => { const s = window.djaw; s.selectedClipID = s.clips[1].id; s.changed(); });

    // Keys typed into text fields.
    const tabs = ['overview', 'mix', 'track', 'transition', 'cue', 'loop', 'fx', 'sampler', 'deck'];
    const leaks = [];
    const sig = () => ev(() => { const s = window.djaw; return JSON.stringify([s.isPlaying, s.panelTab, s.selectedClipID, s.clips.map(c => [c.id, Math.round(c.start * 100), c.mixInBar, c.mixOutBar, c.transitionBars, (c.cues ?? []).length, (c.edits ?? []).length, (c.fx ?? []).length]), s.showExport, s.showShortcuts]); });
    for (const tab of tabs) {
      await ev(t => { window.djaw.openPanel(t); }, tab);
      await w.waitForTimeout(500);
      const fields = await ev(() => [...document.querySelectorAll('input, textarea')]
        .filter(el => (el.tagName === 'TEXTAREA' || ['text', 'search', 'number', ''].includes(el.type)) && el.offsetParent !== null && !el.disabled && !el.readOnly)
        .map((el, k) => { el.setAttribute('data-ux', String(k)); return k; }));
      for (const k of fields) {
        const before = await sig();
        const field = w.locator(`[data-ux="${k}"]`);
        const value = await field.inputValue().catch(() => null);
        await field.click({ timeout: 2000 }).catch(() => {});
        for (const key of ['Space', 'i', 'o', 'l', 'm', 'j', 'Delete', 'Backspace', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', '1', '2']) await w.keyboard.press(key);
        await w.waitForTimeout(150);
        const after = await sig();
        const where = await ev(i => { const el = document.querySelector(`[data-ux="${i}"]`); return el ? `${el.tagName.toLowerCase()}[${el.getAttribute('placeholder') || el.getAttribute('title') || el.className}]` : '?'; }, k);
        if (before !== after) leaks.push(`${tab}: ${where}`);
        // Put the field back as it was (and leave it).
        if (value != null) await field.fill(value).catch(() => {});
        await w.keyboard.press('Escape');
        await ev(() => { document.activeElement?.blur?.(); if (window.djaw.isPlaying) window.djaw.pause(); });
        while (await ev(() => window.djaw.undoStack.length > 0 && JSON.stringify(window.djaw.clips.map(c => c.id)) !== '[]') && before !== await sig()) { await ev(() => window.djaw.undo()); }
      }
    }
    check('keys typed into a text field stay in it', leaks.length === 0, leaks);

    // Every tab and sheet in a small window: nothing outside the window, nothing overlapping its neighbour.
    for (const [W, H] of [[1000, 640], [1280, 760]]) {
      await app.evaluate(({ BrowserWindow }, [W, H]) => { const b = BrowserWindow.getAllWindows().find(x => /index\.html/.test(x.webContents.getURL())); b.setContentSize(W, H); }, [W, H]);
      await w.waitForTimeout(600);
      const bad = [];
      for (const tab of tabs) {
        await ev(t => { window.djaw.openPanel(t); }, tab);
        await w.waitForTimeout(600);
        const found = await ev(() => {
          const out = [];
          const visible = el => { const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) return null; const st = getComputedStyle(el); if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return null; return r; };
          // Controls outside the window.
          for (const el of document.querySelectorAll('.app button, .app select, .app input, .app label')) {
            const r = visible(el); if (!r) continue;
            let clipped = false;
            for (let p = el.parentElement; p; p = p.parentElement) { const st = getComputedStyle(p); if (/(auto|scroll|hidden)/.test(st.overflowX + st.overflowY)) { const pr = p.getBoundingClientRect(); if (r.right <= pr.left || r.left >= pr.right || r.bottom <= pr.top || r.top >= pr.bottom) clipped = true; break; } }
            if (clipped) continue;
            if (r.right > window.innerWidth + 1 || r.left < -1) out.push(`outside: ${el.tagName.toLowerCase()} "${(el.textContent || el.title || '').trim().slice(0, 30)}" ${Math.round(r.left)}…${Math.round(r.right)}`);
          }
          // Buttons overlapping one another (siblings in the same row).
          const btns = [...document.querySelectorAll('.app button, .app select')].map(el => [el, visible(el)]).filter(([, r]) => r);
          for (let i = 0; i < btns.length; i++) for (let j = i + 1; j < btns.length; j++) {
            const [a, ra] = btns[i], [b, rb] = btns[j];
            if (a.contains(b) || b.contains(a)) continue;
            const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left), oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
            if (ox > 3 && oy > 3) {
              // Only when both are actually on top (not one scrolled under a sticky header).
              const cx = (Math.max(ra.left, rb.left) + Math.min(ra.right, rb.right)) / 2, cy = (Math.max(ra.top, rb.top) + Math.min(ra.bottom, rb.bottom)) / 2;
              const top = document.elementFromPoint(cx, cy);
              if (top && (a.contains(top) || b.contains(top))) out.push(`overlap: "${(a.textContent || a.title || '').trim().slice(0, 24)}" / "${(b.textContent || b.title || '').trim().slice(0, 24)}"`);
            }
          }
          return out;
        });
        for (const f of found) bad.push(`${W}x${H} ${tab}: ${f}`);
      }
      check(`every tab fits ${W}×${H} (nothing cut off or overlapping)`, bad.length === 0, bad.slice(0, 12));
    }
    check('no errors', problems.length === 0, problems.slice(0, 5));
  } catch (e) {
    check('run', false, String(e && e.stack || e));
  }
  try { await ev(() => { window.djaw.isDirty = false; }); } catch { /* gone */ }
  await Promise.race([app.close().catch(() => {}), new Promise(r => setTimeout(r, 15000))]);
  fs.writeFileSync(path.join(out, 'ux.json'), JSON.stringify(results, null, 1));
  fs.rmSync(work, { recursive: true, force: true });
  console.log(ok ? 'ux: all good' : 'ux FAILED');
  process.exit(ok ? 0 : 1);
})();
