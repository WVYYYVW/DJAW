// Electron main process: the window, the menu bar, file dialogs and the recent-documents list.
import { app, BrowserWindow, dialog, ipcMain, Menu, MenuItemConstructorOptions, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { Updater } from './updater';
import { setUpAnalysisHost } from './analysisHost';
import { AppLanguage, L as coreL, languages, setLanguage } from '../core/i18n';
import '../core/locales';
const isMac = process.platform === 'darwin';

app.setName('DJAW');
// A separate data folder (the automated tests start from a clean one).
if (process.env.DJAW_USER_DATA) app.setPath('userData', process.env.DJAW_USER_DATA);
// Use the GPU as much as possible: drawing the visuals (canvas), and video encoding through the system's hardware
// encoder (NVIDIA / Intel / AMD on Windows, VideoToolbox on the Mac). Set DJAW_NO_GPU=1 to start without these.
if (!process.env.DJAW_NO_GPU && (process.platform === 'win32' || isMac)) {
  app.commandLine.appendSwitch('ignore-gpu-blocklist');       // drivers Chromium is unsure about are used anyway
  app.commandLine.appendSwitch('enable-gpu-rasterization');   // canvas drawing on the GPU
  app.commandLine.appendSwitch('enable-zero-copy');            // drawn frames handed to the encoder without copies
}
// Several windows (each its own mix; starting DJAW again opens another one). Each has a slot number, which picks its
// own autosave file (slot 0: Autosave.djaw, as before; slot n: Autosave-n.djaw).
interface MixWindow { win: BrowserWindow; slot: number; canClose: boolean }
const windows: MixWindow[] = [];
let lastFocused: BrowserWindow | null = null;
/** Preview windows (the visuals) → the mix window that opened them. */
const owners = new Map<number, BrowserWindow>();
const mixWindowOf = (w: BrowserWindow | null | undefined): BrowserWindow | null => {
  if (!w || w.isDestroyed()) return null;
  if (windows.some(x => x.win === w)) return w;
  const o = owners.get(w.webContents.id);
  return o && !o.isDestroyed() ? o : null;
};
/** The window menu commands and dialogs go to: the focused mix window (or the one last focused). */
const currentWindow = () => mixWindowOf(BrowserWindow.getFocusedWindow()) ?? (lastFocused && !lastFocused.isDestroyed() ? lastFocused : null) ?? windows[0]?.win ?? null;
const senderWindow = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) => mixWindowOf(BrowserWindow.fromWebContents(e.sender)) ?? currentWindow();

const L = coreL;
const settingsPath = () => path.join(app.getPath('userData'), 'settings.json');

// Updates (main/updater.ts). Its own small file, so the renderer's settings writes never overwrite it.
const updateStatePath = () => path.join(app.getPath('userData'), 'update.json');
const updater = new Updater(L, currentWindow, () => windows.map(x => x.win), () => { for (const x of windows) x.win.webContents.send('menu', 'requestClose'); }, {
  get: k => { try { return JSON.parse(fs.readFileSync(updateStatePath(), 'utf8'))[k]; } catch { return undefined; } },
  set: (k, v) => {
    let o: Record<string, unknown> = {};
    try { o = JSON.parse(fs.readFileSync(updateStatePath(), 'utf8')); } catch { /* new */ }
    o[k] = v;
    try { fs.writeFileSync(updateStatePath(), JSON.stringify(o)); } catch { /* ignore */ }
  },
});

function readLanguage(): AppLanguage {
  try {
    const s = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    if (typeof s.language === 'string') return s.language as AppLanguage;
  } catch { /* defaults */ }
  return 'system';
}
const applyLanguage = () => setLanguage(readLanguage(), app.getLocale());

function send(command: string, arg?: unknown, to: BrowserWindow | null = currentWindow()) {
  if (to && !to.isDestroyed()) to.webContents.send('menu', command, arg);
}

function buildMenu() {
  const item = (label: string, command: string, accelerator?: string, arg?: unknown): MenuItemConstructorOptions =>
    ({ label, accelerator, click: (_m, w) => send(command, arg, mixWindowOf(w as BrowserWindow | undefined) ?? currentWindow()) });
  const sep: MenuItemConstructorOptions = { type: 'separator' };
  const recent = app.isReady() ? (JSON.parse((() => { try { return fs.readFileSync(settingsPath(), 'utf8'); } catch { return '{}'; } })()).recentDocuments ?? []) as string[] : [];
  const checkUpdates: MenuItemConstructorOptions = { label: L('アップデートを確認…', 'Check for Updates…'), click: () => void updater.check(true) };
  const template: MenuItemConstructorOptions[] = [
    // The Mac's application menu (the first menu is always the app's own there).
    ...(isMac ? [{
      label: 'DJAW',
      submenu: [
        { role: 'about', label: L('DJAW について', 'About DJAW') },
        checkUpdates,
        sep,
        item(L('キーボードショートカット', 'Keyboard Shortcuts'), 'shortcuts'),
        sep,
        { role: 'services', label: L('サービス', 'Services') },
        sep,
        { role: 'hide', label: L('DJAW を隠す', 'Hide DJAW') },
        { role: 'hideOthers', label: L('ほかを隠す', 'Hide Others') },
        { role: 'unhide', label: L('すべてを表示', 'Show All') },
        sep,
        { role: 'quit', label: L('DJAW を終了', 'Quit DJAW') },
      ],
    } as MenuItemConstructorOptions] : []),
    {
      label: L('ファイル', 'File'),
      submenu: [
        item(L('新規ミックス', 'New Mix'), 'new', 'CmdOrCtrl+N'),
        { label: L('新しいウィンドウ', 'New Window'), accelerator: 'CmdOrCtrl+Shift+N', click: () => createWindow({}) },
        item(L('開く…', 'Open…'), 'open', 'CmdOrCtrl+O'),
        {
          label: L('最近使ったミックスを開く', 'Open Recent'),
          submenu: recent.length ? recent.map(p => item(path.basename(p, '.djaw'), 'openRecent', undefined, p)) : [{ label: L('なし', 'None'), enabled: false }],
        },
        sep,
        item(L('曲を追加…', 'Add Tracks…'), 'addTracks', 'CmdOrCtrl+Shift+I'),
        ...(isMac ? [] : [item(L('フォルダから曲を追加…', 'Add Tracks from Folder…'), 'addFolder', 'CmdOrCtrl+Alt+Shift+F')]),
        item(L('ミュージックから追加…', 'Add from Music…'), 'musicLibrary', 'CmdOrCtrl+Alt+Shift+I'),
        sep,
        item(L('保存', 'Save'), 'save', 'CmdOrCtrl+S'),
        item(L('別名で保存…', 'Save As…'), 'saveAs', 'CmdOrCtrl+Shift+S'),
        item(L('曲の音声をファイルに含めて保存（切替）', 'Include Audio When Saving (toggle)'), 'toggleEmbed'),
        sep,
        item(L('書き出し…', 'Export…'), 'export', 'CmdOrCtrl+E'),
        item(L('曲リストをコピー（SoundCloud 用）', 'Copy Track List (for SoundCloud)'), 'copyTrackList', 'CmdOrCtrl+Alt+C'),
        item(L('演奏手順と曲リスト…', 'How to Play & Track List…'), 'performanceGuide', 'CmdOrCtrl+Shift+P'),
        ...(isMac ? [] : [sep, { role: 'quit', label: L('終了', 'Quit') } as MenuItemConstructorOptions]),
      ],
    },
    {
      label: L('編集', 'Edit'),
      submenu: [
        item(L('取り消す', 'Undo'), 'undo', 'CmdOrCtrl+Z'),
        item(L('やり直す', 'Redo'), 'redo', 'CmdOrCtrl+Shift+Z'),
        sep,
        { role: 'cut', label: L('カット', 'Cut') },
        { role: 'copy', label: L('コピー', 'Copy') },
        { role: 'paste', label: L('ペースト', 'Paste') },
        { role: 'selectAll', label: L('すべてを選択', 'Select All') },
        sep,
        item(L('選択した曲を削除', 'Delete Selected Track'), 'delete'),
        item(L('CUE（IN / OUT）を編集', 'Edit Cues (IN / OUT)'), 'cueEditor', 'CmdOrCtrl+K'),
        item(L('ループ・ジャンプを編集', 'Edit Loops & Jumps'), 'loopEditor', 'CmdOrCtrl+L'),
      ],
    },
    {
      label: L('再生', 'Playback'),
      submenu: [
        item(L('再生 / 一時停止（Space）', 'Play / Pause (Space)'), 'togglePlay'),
        item(L('先頭へ戻る', 'Go to Start'), 'toStart', 'Home'),
        item(L('選択した曲のつなぎを試聴', 'Preview Selected Transition'), 'previewTransition', 'CmdOrCtrl+P'),
        sep,
      ],
    },
    {
      label: L('曲', 'Track'),
      submenu: [
        item(L('前の曲を選択', 'Select Previous Track'), 'selectPrev', 'CmdOrCtrl+Up'),
        item(L('次の曲を選択', 'Select Next Track'), 'selectNext', 'CmdOrCtrl+Down'),
        sep,
        item(L('曲順を前へ', 'Move Earlier'), 'moveEarlier', 'CmdOrCtrl+['),
        item(L('曲順を後ろへ', 'Move Later'), 'moveLater', 'CmdOrCtrl+]'),
        sep,
        item(L('つなぎを編集', 'Edit Transition'), 'transitionEditor', 'CmdOrCtrl+T'),
        item(L('つなぎ方をコピー', 'Copy Transition'), 'copyTransition', 'CmdOrCtrl+Alt+Shift+C'),
        item(L('つなぎ方をペースト', 'Paste Transition'), 'pasteTransition', 'CmdOrCtrl+Alt+Shift+V'),
        sep,
        // The keys are the ordinary copy / paste ones (the Edit menu's): shown here, not registered twice.
        { ...item(L('2曲をつなぎごとコピー', 'Copy 2 Tracks with Their Transition'), 'copyPair', isMac ? undefined : 'Ctrl+C'), registerAccelerator: false },
        { ...item(L('2曲をつなぎごとペースト', 'Paste 2 Tracks with Their Transition'), 'pastePair', isMac ? undefined : 'Ctrl+V'), registerAccelerator: false },
        sep,
        item(L('曲を解析して全体を自動ミックス', 'Analyse & Auto-Mix Everything'), 'autoMix', 'CmdOrCtrl+Shift+M'),
        item(L('おまかせミックス（曲順も）…', 'Auto-Arrange (Order Too)…'), 'autoArrange', 'CmdOrCtrl+Shift+A'),
      ],
    },
    {
      label: L('表示', 'View'),
      submenu: [
        item(L('映像プレビュー', 'Visuals Preview'), 'visualPreview', 'CmdOrCtrl+Alt+V'),
        sep,
        item(L('拡大', 'Zoom In'), 'zoomIn', 'CmdOrCtrl+='),
        item(L('縮小', 'Zoom Out'), 'zoomOut', 'CmdOrCtrl+-'),
        item(L('全体を表示', 'Fit Mix'), 'zoomFit', 'CmdOrCtrl+0'),
        sep,
        item(L('ブラウザ（切替）', 'Browser (toggle)'), 'toggleBrowser', 'CmdOrCtrl+Alt+B'),
        item(L('詳細パネル（切替）', 'Detail Panel (toggle)'), 'toggleInspector', 'CmdOrCtrl+Alt+I'),
        item(L('詳細パネルを大きく表示（切替）', 'Maximize Detail Panel (toggle)'), 'maximizePanel', 'CmdOrCtrl+Alt+F'),
        item(L('全体ビュー（EQ・フェーダー・FX・つなぎを一望）', 'Overview (EQ, faders, FX and transitions at a glance)'), 'overview', 'CmdOrCtrl+Alt+O'),
        item(L('デッキ', 'Decks'), 'toggleDecks', 'CmdOrCtrl+Shift+D'),
        item(L('ミキサー（切替）', 'Mixer (toggle)'), 'toggleMixer', 'CmdOrCtrl+Shift+X'),
        item(L('ミックス波形（切替）', 'Mix Waveform (toggle)'), 'toggleMixWaveform'),
        item(L('サンプラーのレーン（切替）', 'Sampler Lane (toggle)'), 'toggleSamplerLane'),
        item(L('サンプラー', 'Sampler'), 'toggleSampler', 'CmdOrCtrl+Shift+B'),
        sep,
        {
          label: L('言語', 'Language'),
          submenu: [
            item(L('システムに合わせる', 'System'), 'language', undefined, 'system'),
            ...languages.map(x => item(x.name, 'language', undefined, x.id)),
          ],
        },
        sep,
        { role: 'toggleDevTools', label: L('開発者ツール', 'Developer Tools') },
      ],
    },
    {
      label: L('ヘルプ', 'Help'),
      submenu: [item(L('キーボードショートカット', 'Keyboard Shortcuts'), 'shortcuts', 'CmdOrCtrl+/'), ...(isMac ? [] : [sep, checkUpdates])],
    },
    ...(isMac ? [{ role: 'windowMenu', label: L('ウインドウ', 'Window') } as MenuItemConstructorOptions] : []),
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('child-process-gone', (_e, d) => console.error('[DJAW] child process gone:', d.type, d.reason, d.exitCode, d.name ?? ''));

/** Smallest slot no open window uses. */
const freeSlot = () => { let n = 0; while (windows.some(x => x.slot === n)) n++; return n; };

/**
 * A new mix window. `file`: a .djaw to open in it; `first`: the window DJAW starts with (it may reopen the last mix and
 * looks for updates). A window whose slot has an autosave left from a crash offers to restore it.
 */
function createWindow(o: { file?: string; first?: boolean; slot?: number }) {
  applyLanguage();
  const slot = o.slot ?? freeSlot();
  // A new window a little down and right of the one it was opened from.
  const from = currentWindow();
  const at = from && !o.first ? (() => { const [x, y] = from.getPosition(); return { x: x + 28, y: y + 28 }; })() : {};
  const win = new BrowserWindow({
    width: 1440, height: 900, minWidth: 1000, minHeight: 640, ...at,
    backgroundColor: '#121316', title: 'DJAW', show: false,
    // The DJAW icon (the installed app has it built in; this also shows it when started from the source).
    icon: path.join(__dirname, '..', 'assets', process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      nodeIntegrationInWorker: true,
      backgroundThrottling: false,
      additionalArguments: [
        `--djaw-user-data=${app.getPath('userData')}`,
        `--djaw-app-root=${app.getAppPath()}`,
        `--djaw-locale=${app.getLocale()}`,
        // The app's own executable: on the Mac the renderer runs in a helper app that cannot start Node processes.
        `--djaw-exe=${process.execPath}`,
        `--djaw-window=${slot}`,
      ],
    },
  });
  const entry: MixWindow = { win, slot, canClose: false };
  windows.push(entry);
  lastFocused = win;
  win.on('focus', () => { lastFocused = win; });
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    // A .djaw given on start opens; otherwise the first window may reopen the last mix.
    if (o.file) send('openFile', o.file, win); else if (o.first) send('openLast', undefined, win);
    // Look for a new version a little after start (quietly unless there is one).
    if (o.first) setTimeout(() => void updater.check(false), process.env.DJAW_UPDATE_TEST_DIR ? 1500 : 8000);
  });
  win.on('close', e => {
    if (entry.canClose) return;
    e.preventDefault();
    send('requestClose', undefined, win);
  });
  // The visuals preview (a window the renderer draws into, so it can go on a second screen).
  win.webContents.setWindowOpenHandler(d => d.frameName === 'djaw-visuals'
    ? { action: 'allow', overrideBrowserWindowOptions: { width: 960, height: 600, minWidth: 480, minHeight: 320, backgroundColor: '#000000', autoHideMenuBar: true, fullscreenable: true, title: L('映像プレビュー', 'Visuals Preview'),
      // The preview window is drawn by this window's script and needs no Node of its own (without this it would
      // inherit Node and start a second Node environment in the renderer for nothing).
      webPreferences: { nodeIntegration: false, nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false, contextIsolation: false, sandbox: false } } }
    : { action: 'deny' });
  win.webContents.on('did-create-window', w => {
    w.setMenu(null);
    const id = w.webContents.id;
    owners.set(id, win);
    w.on('closed', () => owners.delete(id));
  });
  win.webContents.on('render-process-gone', (_e, d) => console.error('[DJAW] renderer gone:', d.reason, d.exitCode));
  win.webContents.on('unresponsive', () => console.error('[DJAW] renderer unresponsive'));
  win.on('closed', () => {
    const k = windows.indexOf(entry);
    if (k >= 0) windows.splice(k, 1);
    if (lastFocused === win) lastFocused = windows[windows.length - 1]?.win ?? null;
  });
  buildMenu();
  return win;
}

ipcMain.handle('gpu:status', async () => {
  let devices: string[] = [];
  try {
    const info = await app.getGPUInfo('basic') as { gpuDevice?: { active?: boolean; vendorId?: number; deviceId?: number; driverVendor?: string; deviceString?: string }[] };
    devices = (info.gpuDevice ?? []).filter(d => d.active !== false).map(d => d.deviceString || d.driverVendor || `${d.vendorId?.toString(16)}:${d.deviceId?.toString(16)}`);
  } catch { /* no GPU info */ }
  return { features: app.getGPUFeatureStatus(), devices };
});
ipcMain.handle('dialog:open', async (e, opts) => {
  const w = senderWindow(e);
  const r = w ? await dialog.showOpenDialog(w, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? null : r.filePaths;
});
ipcMain.handle('dialog:save', async (e, opts) => {
  const w = senderWindow(e);
  const r = w ? await dialog.showSaveDialog(w, opts) : await dialog.showSaveDialog(opts);
  return r.canceled ? null : r.filePath;
});
ipcMain.handle('dialog:message', async (e, opts) => { const w = senderWindow(e); return (w ? await dialog.showMessageBox(w, opts) : await dialog.showMessageBox(opts)).response; });
ipcMain.on('recent:add', (_e, file: string) => { app.addRecentDocument(file); buildMenu(); });
ipcMain.on('window:title', (e, title: string) => BrowserWindow.fromWebContents(e.sender)?.setTitle(title));
ipcMain.on('app:close', e => {
  const x = windows.find(w => w.win.webContents === e.sender);
  if (x) { x.canClose = true; x.win.close(); }
});
// The language was changed in one window: the menu, and the other windows, follow.
ipcMain.on('app:relaunchMenu', e => {
  applyLanguage(); buildMenu();
  for (const x of windows) if (x.win.webContents !== e.sender) x.win.webContents.send('menu', 'languageChanged');
});
ipcMain.on('window:new', () => createWindow({}));
// Copy / paste through the window's own edit commands (they fire the page's copy / paste events, which carry DJAW's
// tracks between windows: see renderer/store/pairClipboard.ts).
ipcMain.on('edit:copy', e => e.sender.copy());
ipcMain.on('edit:paste', e => e.sender.paste());
ipcMain.on('shell:show', (_e, p: string) => shell.showItemInFolder(p));

let fileArg = process.argv.find(a => a.toLowerCase().endsWith('.djaw'));
// Mac: a .djaw opened from the Finder (double-click, or dropped on the Dock icon).
app.on('open-file', (e, f) => {
  e.preventDefault();
  if (app.isReady() && windows.length) openInWindow(f); else fileArg = f;
});
/** A .djaw opened while DJAW runs: in the focused window if it has nothing in it, else in a new one. */
async function openInWindow(f: string) {
  const w = currentWindow();
  let empty = false;
  if (w) try { empty = await w.webContents.executeJavaScript('!!window.djaw && window.djaw.isEmptyDocument()'); } catch { /* not ready */ }
  if (w && empty) { send('openFile', f, w); if (w.isMinimized()) w.restore(); w.focus(); } else createWindow({ file: f });
}
app.on('will-quit', () => updater.installOnQuit());
setUpAnalysisHost();
if (!app.requestSingleInstanceLock()) app.quit();
// DJAW started again: another window (with the .djaw it was given, if any).
app.on('second-instance', (_e, argv) => {
  const f = argv.find(a => a.toLowerCase().endsWith('.djaw'));
  if (f) void openInWindow(f); else createWindow({});
});
app.whenReady().then(() => {
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(path.join(__dirname, '..', 'assets', 'icon.png'));
  createWindow({ file: fileArg, first: true, slot: 0 });
  // Windows that were open when DJAW stopped without closing them (their unsaved work is offered back).
  try {
    for (const n of fs.readdirSync(app.getPath('userData'))) {
      const m = /^Autosave-(\d+)\.djaw$/.exec(n);
      if (m && +m[1] > 0 && !windows.some(x => x.slot === +m[1])) createWindow({ slot: +m[1] });
    }
  } catch { /* no data folder yet */ }
});
// The Mac: clicking the Dock icon with no window open.
app.on('activate', () => { if (!windows.length && app.isReady()) createWindow({}); });
app.on('window-all-closed', () => app.quit());
