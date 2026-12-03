// Two tracks of the mix with the transition between them, copied as one piece and pasted into this mix or another
// window's (Ctrl+C / Ctrl+V on the arrangement, the tracks' right-click menu, or the Track menu).
//
// It travels on the system clipboard through the page's own copy / paste events: a line of text ("DJAW: A → B", what
// a text editor gets) and the tracks themselves as JSON under a type of DJAW's own, which only a DJAW window reads.
// Every window of the app (and every DJAW started on this computer) can paste it: the tracks are referred to by their
// files on this computer, which every window reaches, and their analyses come from the shared cache.
import { ipcRenderer, clipboard } from 'electron';
import fs from 'node:fs';
import { L } from '../../core/i18n';
import { Clip, uuid } from '../../core/models';
import { fingerprint } from '../../core/analysis/cache';
import { MixStore } from './store';

export const PAIR_TYPE = 'application/x-djaw-pair+json';
const TEXT_MARK = 'DJAW: ';

export interface PairPayload {
  kind: 'djaw-pair';
  version: 1;
  /** The outgoing track and the incoming one (whose transition, cues and lanes come along). */
  clips: [Clip, Clip];
  /** Tracks layered on either of them (decks C / D). */
  layers: Clip[];
  /** The mix tempo where the pair played (used when pasted into an empty mix). */
  bpm: number;
  /** The mix it came from (for the message). */
  from: string;
}

declare module './store' {
  interface MixStore {
    /** The pair the copy command takes: the selected mix track and the one before it (the first track: it and the next). */
    pairIndexes(): [number, number] | null;
    pairPayload(): PairPayload | null;
    /** Copy / paste through the window's edit commands (menus and buttons; the keys do it themselves). */
    copyPair(): void;
    pastePair(index?: number | null): void;
    /** Whether the clipboard seems to hold a copied pair (for enabling menu items; the paste itself checks). */
    clipboardHasPair(): boolean;
    /** Inserts a copied pair at `index` of the mix (default: after the selected mix track, else at the end). */
    insertPair(p: PairPayload, index?: number | null): boolean;
    /** Set while a copy / paste started from a menu is on its way to the copy / paste event. */
    pairCommand: { kind: 'copy' | 'paste'; index: number | null } | null;
    /** The last pair copied (shown for a moment). */
    pairCopied: { text: string; at: number } | null;
  }
}

const P = MixStore.prototype;

P.pairIndexes = function () {
  const i = this.selectedClipID ? this.index(this.selectedClipID) : null;
  if (i == null || this.clips.length < 2) return null;
  return i === 0 ? [0, 1] : [i - 1, i];
};

P.pairPayload = function () {
  const ix = this.pairIndexes();
  if (!ix) return null;
  const [a, b] = ix.map(i => structuredClone(this.clips[i])) as [Clip, Clip];
  const layers = this.layers.filter(l => l.layerOf === a.id || l.layerOf === b.id).map(l => structuredClone(l));
  const bpm = ix[0] === 0 ? this.masterBPM : (a.tempo ?? this.tempoBefore(ix[0]));
  return { kind: 'djaw-pair', version: 1, clips: [a, b], layers, bpm, from: this.documentTitle };
};

export const pairText = (p: PairPayload) => `${TEXT_MARK}${p.clips[0].title} → ${p.clips[1].title}`;

/** A command from a menu, until its event comes (or briefly: a command that fires no event must not linger). */
function command(s: MixStore, kind: 'copy' | 'paste', index: number | null) {
  const cmd = { kind, index };
  s.pairCommand = cmd;
  setTimeout(() => { if (s.pairCommand === cmd) s.pairCommand = null; }, 1500);
  ipcRenderer.send(kind === 'copy' ? 'edit:copy' : 'edit:paste');
}

P.copyPair = function () { if (this.pairIndexes()) command(this, 'copy', null); };
P.pastePair = function (index = null) { command(this, 'paste', index); };

P.clipboardHasPair = function () {
  try { return clipboard.readText().startsWith(TEXT_MARK); } catch { return false; }
};

/** A copied payload, checked (it comes from outside this window). */
export function readPair(json: string): PairPayload | null {
  try {
    const p = JSON.parse(json) as PairPayload;
    const ok = (c: Clip) => c && typeof c.url === 'string' && typeof c.bpm === 'number' && c.bpm > 0 && typeof c.duration === 'number'
      && Number.isFinite(c.mixInBar) && Number.isFinite(c.mixOutBar) && Number.isFinite(c.transitionBars);
    if (p?.kind !== 'djaw-pair' || !Array.isArray(p.clips) || p.clips.length !== 2 || !p.clips.every(ok)) return null;
    p.layers = Array.isArray(p.layers) ? p.layers.filter(ok) : [];
    if (!(p.bpm > 0)) p.bpm = p.clips[0].bpm;
    return p;
  } catch { return null; }
}

P.insertPair = function (p, index = null) {
  // The same song already loaded here under another path (a copy, an unpacked mix): use that file.
  const loaded = new Map<string, string>();
  for (const c of [...this.clips, ...this.library, ...this.layers]) {
    const fp = this.fingerprints.get(c.url) ?? fingerprint(c.url);
    if (fp) { this.fingerprints.set(c.url, fp); if (!loaded.has(fp)) loaded.set(fp, c.url); }
  }
  const local = (url: string) => {
    if (loaded.size && fs.existsSync(url)) {
      const fp = this.fingerprints.get(url) ?? fingerprint(url);
      if (fp) { this.fingerprints.set(url, fp); const u = loaded.get(fp); if (u) return u; }
    }
    return url;
  };
  const sel = this.selectedClipID ? this.index(this.selectedClipID) : null;
  const target = this.lockSafeIndex(Math.max(0, Math.min(index ?? (sel != null ? sel + 1 : this.clips.length), this.clips.length)));
  this.pushUndo();
  const ids = new Map<string, string>();
  const fresh = (c: Clip): Clip => {
    const n = structuredClone(c);
    n.id = uuid(); ids.set(c.id, n.id);
    n.url = local(n.url);
    n.folder = null;
    n.colorIndex = this.colorCounter++;
    delete n.relativePath; delete n.mediaID;
    return n;
  };
  const [a, b] = p.clips.map(fresh);
  a.lockedPrevID = null;
  b.lockedPrevID = p.clips[1].lockedPrevID === p.clips[0].id ? a.id : null;
  const layers = p.layers.filter(l => ids.has(l.layerOf ?? '')).map(l => { const n = fresh(l); n.layerOf = ids.get(l.layerOf!)!; n.lockedPrevID = null; return n; });
  const wasEmpty = !this.clips.length;
  if (wasEmpty) { this.masterBPM = Math.round(p.bpm * 100) / 100; a.tempo = null; }
  this.clips = [...this.clips.slice(0, target), a, b, ...this.clips.slice(target)];
  this.layers = [...this.layers, ...layers];
  // Tracks now in the mix leave the library (unless the library keeps every track).
  if (!this.keepInLibrary) {
    const inMix = new Set([a.url, b.url]);
    this.library = this.library.filter(c => !inMix.has(c.url));
  }
  for (const c of [a, b, ...layers]) if (!fs.existsSync(c.url)) this.missingFiles.add(c.url);
  this.selectedClipID = b.id;
  this.finishTimingEdit();
  if (wasEmpty) this.fitRequest++;
  this.requestScroll(this.clip(b.id)?.start ?? 0);
  const missing = [a, b, ...layers].filter(c => this.missingFiles.has(c.url));
  if (missing.length) this.alertMessage = L(`次の曲の音声ファイルが見つかりません:\n${missing.map(c => c.title).join('\n')}`, `The audio files of these tracks could not be found:\n${missing.map(c => c.title).join('\n')}`);
  this.changed();
  // Waveforms, analyses and audio of tracks new to this window (saved analyses at once).
  void this.loadAnalyses();
  this.prepareStemsIfNeeded();
  return true;
};

const isTextField = (el: Element | null) => !!el && (el instanceof HTMLInputElement && !['checkbox', 'radio', 'range', 'button', 'color'].includes(el.type)
  || el instanceof HTMLTextAreaElement || (el as HTMLElement).isContentEditable);
const textSelected = () => { const s = window.getSelection(); return !!s && !s.isCollapsed && s.toString().length > 0; };
/** Sheets and dialogs keep the clipboard to themselves. */
const sheetOpen = (s: MixStore) => s.showExport || s.showShortcuts || s.showAutoArrange || s.showPerformanceGuide || !!s.profileEditorTarget || s.showMusicLibrary || !!s.alertMessage;

/** Hooks the window's copy / paste events (once, at start). */
export function installPairClipboard(s: MixStore) {
  // Whether this copy / paste is ours: a menu command, or the keys with no text to copy or field to paste into.
  const ours = (kind: 'copy' | 'paste') => {
    if (s.pairCommand?.kind === kind) return true;
    if (isTextField(document.activeElement) || sheetOpen(s)) return false;
    return kind === 'copy' ? !textSelected() && s.pairIndexes() != null : true;
  };
  // Without a selection the browser only offers copy / paste when "before" is cancelled.
  document.addEventListener('beforecopy', e => { if (ours('copy')) e.preventDefault(); });
  document.addEventListener('beforepaste', e => { if (ours('paste')) e.preventDefault(); });
  document.addEventListener('copy', e => {
    if (!ours('copy')) return;
    s.pairCommand = null;
    const p = s.pairPayload();
    if (!p || !e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', pairText(p));
    e.clipboardData.setData(PAIR_TYPE, JSON.stringify(p));
    s.pairCopied = { text: `${p.clips[0].title} → ${p.clips[1].title}`, at: Date.now() };
    s.changed();
  });
  document.addEventListener('paste', e => {
    const cmd = s.pairCommand?.kind === 'paste' ? s.pairCommand : null;
    if (!ours('paste')) return;
    s.pairCommand = null;
    const json = e.clipboardData?.getData(PAIR_TYPE);
    const p = json ? readPair(json) : null;
    if (!p) {
      // Only a menu command says so (Ctrl+V elsewhere in the window just does nothing).
      if (cmd) { s.alertMessage = L('クリップボードに DJAW の曲（2曲とつなぎ）がありません。\nほかのミックスで曲を選んで Ctrl+C（Mac は ⌘C）でコピーしてください。', 'The clipboard holds no DJAW tracks (two tracks and their transition).\nSelect a track in another mix and copy it with Ctrl+C (⌘C on the Mac).'); s.changed(); }
      return;
    }
    e.preventDefault();
    s.insertPair(p, cmd?.index ?? null);
  });
}
