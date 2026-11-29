// Video export and the live visual preview's track list (mac/DJAW/Store/MixStore.swift startVideoExport,
// MixStore+Profiles.swift previewTrackVisuals).
import fs from 'node:fs';
import { ipcRenderer } from 'electron';
import { L } from '../../core/i18n';
import { Automation } from '../../core/automation';
import { Clip, ClipPalette, clipEnd, transitionStart } from '../../core/models';
import { TrackVisual, VisualStyle, artworkPalette, visualSections } from '../../core/visuals';
import type { TrackVisualMessage } from '../../core/render/video';
import { Jobs } from '../services/jobs';
import { MixStore } from './store';

export type VideoSize = '1920x1080' | '1280x720' | '1080x1920';

declare module './store' {
  interface MixStore {
    exportVideo: boolean;
    visualStyle: VisualStyle;
    videoSize: VideoSize;
    visualShowInfo: boolean;
    visualShowTitle: boolean;
    /** Seconds per stage of the last video export, and whether the GPU encoded it. */
    lastVideoStats: { total: number; frames: number; draw: number; frame: number; hardware: number; seconds: number } | null;
    /** GPU features Chromium uses (from the main process) and the GPU's name. */
    gpuStatus: { features: Record<string, string>; devices: string[] } | null;
    loadGPUStatus(): Promise<void>;
    /** The live visuals preview window is open. */
    showVisualPreview: boolean;
    startVideoExport(): Promise<void>;
    /** Where each track comes in, takes over and ends (real seconds), its colour and structure, without artwork. */
    trackTimeline(): Omit<TrackVisual, 'artwork' | 'palette'>[];
    /**
     * Where a track's name card comes in, in mix time (timeline seconds): the start, middle (switch) and end of the
     * transition into it, the point its setting picks, and that moved by its own offset. Null if not in the mix.
     */
    cardTiming(id: string): CardTimes | null;
    /** Tracks as the visuals see them, for the live preview (artwork from the cache; may still be loading). */
    previewTrackVisuals(): TrackVisual[];
  }
}

const P = MixStore.prototype;
Object.assign(P, { exportVideo: false, visualStyle: 'pulse' as VisualStyle, videoSize: '1920x1080' as VideoSize, visualShowInfo: true, visualShowTitle: true, showVisualPreview: false, lastVideoStats: null, gpuStatus: null });

P.loadGPUStatus = async function () {
  if (this.gpuStatus) return;
  try { this.gpuStatus = await ipcRenderer.invoke('gpu:status'); } catch { this.gpuStatus = { features: {}, devices: [] }; }
  this.changed();
};

P.trackTimeline = function () {
  const tempo = this.tempoMap, master = this.masterBPM;
  const all = this.playableClips();
  const global = this.visualInfo.at ?? 'switch';
  return all.map((c, i) => {
    const start = tempo.real(c.start);
    const sw = Automation.switchTime(all, i, master);
    const landing = tempo.real(sw);
    const end = clipEnd(c, master);
    const card = cardTimes(all, i, master, global).card;
    return {
      title: c.title, artist: c.artist, hue: ClipPalette.hue(c.colorIndex),
      start, landing: Math.max(start, landing), end: tempo.real(end), cardAt: tempo.real(card),
      sections: visualSections(c, this.structures.get(c.url), master, tempo),
    };
  });
};

export interface CardTimes { start: number; switchAt: number; end: number; base: number; card: number; trackEnd: number }

/** The name card's times for track i of the mix (see cardTiming). */
export function cardTimes(all: Clip[], i: number, master: number, global: 'start' | 'switch' | 'end'): CardTimes {
  const c = all[i];
  const trackEnd = clipEnd(c, master);
  const start = i === 0 ? c.start : transitionStart(c, master);
  const switchAt = Math.max(start, Automation.switchTime(all, i, master));
  const end = i === 0 ? start : Math.max(start, Math.min(clipEnd(all[i - 1], master), trackEnd));
  // At the start, the middle (switch) or the end of the transition into it (the track's own choice, else the
  // setting), moved by its own offset.
  const at = c.infoAt ?? global;
  const base = i === 0 ? start : at === 'start' ? start : at === 'end' ? end : switchAt;
  const card = Math.min(trackEnd, Math.max(start, base + (c.infoOffsetBeats ?? 0) * 60 / master));
  return { start, switchAt, end, base, card, trackEnd };
}

P.cardTiming = function (id) {
  const all = this.playableClips();
  const i = all.findIndex(c => c.id === id);
  return i < 0 ? null : cardTimes(all, i, this.masterBPM, this.visualInfo.at ?? 'switch');
};

P.previewTrackVisuals = function () {
  const urls = this.playableClips().map(c => c.url);
  return this.trackTimeline().map((t, i) => {
    const art = this.artwork(urls[i]);
    return { ...t, artwork: art, palette: artworkPalette(art) };
  });
};

P.startVideoExport = async function () {
  const dest: string | null = await ipcRenderer.invoke('dialog:save', {
    title: L('書き出し', 'Export'), defaultPath: this.documentTitle + '.mp4',
    filters: [{ name: 'MP4', extensions: ['mp4'] }],
  });
  if (!dest) return;
  this.pause();
  this.saveSettings();
  this.exportPhase = { kind: 'rendering', progress: 0 };
  this.exportStartedAt = Date.now();
  this.exportSteady = null;
  this.lastVideoStats = null;
  this.changed();
  const [w, h] = this.videoSize.split('x').map(Number);
  await this.ensureStemsForExport();
  const knownPeak = this.exportSampleRate === 44100 ? this.knownMixPeak() : null;
  const mix = this.mixMessage();
  const timeline = this.trackTimeline();
  const tracks: TrackVisualMessage[] = [];
  for (let i = 0; i < timeline.length; i++) {
    let art: Uint8Array | null = null;
    try { art = await this.artworkData(mix.clips[i].url); } catch { art = null; }
    tracks.push({ ...timeline[i], artwork: art });
  }
  const options = {
    width: w || 1920, height: h || 1080, fps: 30, style: this.visualStyle, showTrackInfo: this.visualShowInfo, trackInfo: this.visualInfo,
    mixTitle: this.visualShowTitle ? this.documentTitle : '', sampleRate: this.exportSampleRate, normalize: this.exportNormalize,
  };
  const job = Jobs.video(mix, dest, options, tracks, knownPeak, p => {
    if (this.exportPhase.kind !== 'rendering') return;
    this.exportPhase = { kind: 'rendering', progress: p };
    // Only the drawing part runs at a steady pace.
    if (!this.exportSteady && p > 0.41) this.exportSteady = { progress: p, at: Date.now() };
    this.changed();
  });
  this.exportJob = job;
  try {
    const r = await job.promise;
    if (r?.stats) console.info('[DJAW] video export (s):', JSON.stringify(r.stats));
    this.lastVideoStats = r?.stats ? { ...(r.stats as never as { total: number; frames: number; draw: number; frame: number; hardware: number }), seconds: this.realMixDuration } : null;
    this.exportPhase = { kind: 'done', path: dest };
  } catch (e) {
    if ((e as Error).message === 'cancelled') { try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ } this.exportPhase = { kind: 'idle' }; }
    else this.exportPhase = { kind: 'failed', message: (e as Error).message };
  }
  this.exportJob = null;
  this.changed();
};
