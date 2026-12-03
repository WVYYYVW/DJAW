// The one place the mix is turned into audio (mac/DJAW/Audio/MixRenderSession.swift + PlaybackEngine.swift).
// Export, the mix waveform, the transition checks and the preview all render through this, so what you hear is
// what gets exported. Rendering goes in steps of 512 frames counted from the start of the mix (automation is
// evaluated at the same moments wherever rendering starts); every track's voice starts on its exact frame.
import { AutoState, Automation } from '../automation';
import {
  Clip, Lanes, PlaySegment, clipEnd, keepsKey, pitchCents, semitoneShift, playSegments, rate, sourceAtElapsed,
} from '../models';
import { OutroFX, TempoMap, outro } from '../tempo';
import { DJEQ, Echo, Reverb } from './dsp';
import { FXKernel } from './fxkernel';
import { AudioSource } from './source';
import { MAX_BLOCK, StretchPool, Stretcher } from './stretch';
import { Limiter } from './limiter';
import { Vinyl } from './vinyl';
import { turntableBuffer } from './turntable';
import { SamplerInput, SamplerVoice } from '../sampler';

export const CHUNK = 512;
/** A track's four separated stems (vocals, drums, bass, melody), in the order of STEM_NAMES. */
export type StemSources = [AudioSource, AudioSource, AudioSource, AudioSource];
/** A track's voice keeps running this long after the track ends (echo / reverb tails). */
export const TAIL = 8;

/** The time-stretch rate actually used: never exactly 1, so the stretch always processes the same way. */
export const stretchRate = (r: number) => (Math.abs(r - 1) < 0.00002 ? 1.00002 : r);

/** Frame ranges to play back to back (ClipSchedule.ranges): loops repeat ranges, jumps skip them. */
export function scheduleRanges(segs: PlaySegment[], e0: number, eEnd: number | null, sr: number, fileLength: number) {
  const out: { start: number; count: number }[] = [];
  for (const s of segs) {
    const seg = { ...s };
    if (eEnd != null) {
      if (!(seg.elapsed < eEnd - 1e-6)) break;
      seg.to = Math.min(seg.to, seg.from + (eEnd - seg.elapsed));
    }
    const len = seg.to - seg.from;
    if (!(seg.elapsed + len > e0 + 1e-6)) continue;
    const skip = Math.max(0, e0 - seg.elapsed);
    const a = Math.round((seg.from + skip) * sr);
    const b = Math.min(fileLength, Math.round(seg.to * sr));
    if (b > a) out.push({ start: Math.max(0, a), count: b - Math.max(0, a) });
  }
  return out;
}

/**
 * What one clip plays from `e0` on, as one stream of source frames (BufferFeeder): its pieces (3 ms fade-in at the
 * very start, 5 ms fade-out at a cut), then the brake / backspin, then silence. Index 0 = elapsed `e0`;
 * negative indices are silence.
 */
class ClipStream {
  private pieces: { start: number; count: number }[];
  private outroBuf: [Float32Array, Float32Array] | null = null;
  private total: number;
  private bounds: number[] = [];
  private readonly fadeIn: number;
  private readonly fadeOut: number;
  private readonly cutOut: boolean;

  constructor(private readonly src: AudioSource, clip: Clip, out: OutroFX | null, e0: number, cutOut: boolean, key: string) {
    const sr = src.sampleRate;
    this.pieces = scheduleRanges(playSegments(clip), e0, out?.elapsedStart ?? null, sr, src.frames);
    this.cutOut = cutOut && !out;
    if (out) {
      const p0 = sourceAtElapsed(out.elapsedStart, playSegments(clip), clip.trimStart);
      const buf = turntableBuffer(key, src, out.kind, p0, out.length);
      if (buf) {
        const skip = Math.max(0, Math.floor((e0 - out.elapsedStart) * sr));
        if (skip === 0) this.outroBuf = buf;
        else if (skip < buf[0].length) this.outroBuf = [buf[0].subarray(skip), buf[1].subarray(skip)];
      }
    }
    let acc = 0;
    for (const p of this.pieces) { this.bounds.push(acc); acc += p.count; }
    this.total = acc;
    this.fadeIn = Math.floor(0.003 * sr);
    this.fadeOut = Math.floor(0.005 * sr);
  }

  get isEmpty() { return this.pieces.length === 0 && !this.outroBuf; }

  /** Writes stream frames [i0, i0 + n) into L / R at `off`. */
  read(i0: number, n: number, L: Float32Array, R: Float32Array, off = 0) {
    let i = i0, o = off, left = n;
    if (i < 0) {
      const z = Math.min(left, -i);
      L.fill(0, o, o + z); R.fill(0, o, o + z);
      i += z; o += z; left -= z;
    }
    // Pieces.
    let k = 0;
    while (left > 0 && i < this.total) {
      while (k + 1 < this.pieces.length && this.bounds[k + 1] <= i) k++;
      const p = this.pieces[k];
      const inPiece = i - this.bounds[k];
      const m = Math.min(left, p.count - inPiece);
      this.src.read(p.start + inPiece, m, L, R, o);
      // 3 ms fade-in at the very start of the stream.
      if (k === 0 && inPiece < this.fadeIn) {
        for (let j = 0; j < m && inPiece + j < this.fadeIn; j++) {
          const g = (inPiece + j + 1) / (this.fadeIn + 1);
          L[o + j] *= g; R[o + j] *= g;
        }
      }
      // 5 ms fade-out at the end when the next track cuts in.
      if (this.cutOut && k === this.pieces.length - 1) {
        const fadeStart = p.count - Math.min(this.fadeOut, p.count);
        const m2 = p.count - fadeStart;
        for (let j = 0; j < m; j++) {
          const q = inPiece + j;
          if (q >= fadeStart) {
            const g = 1 - (q - fadeStart + 1) / (m2 + 1);
            L[o + j] *= g; R[o + j] *= g;
          }
        }
      }
      i += m; o += m; left -= m;
    }
    // Brake / backspin.
    if (left > 0 && this.outroBuf) {
      const j0 = i - this.total;
      const len = this.outroBuf[0].length;
      const m = Math.max(0, Math.min(left, len - j0));
      if (m > 0) {
        L.set(this.outroBuf[0].subarray(j0, j0 + m), o);
        R.set(this.outroBuf[1].subarray(j0, j0 + m), o);
        i += m; o += m; left -= m;
      }
    }
    if (left > 0) { L.fill(0, o, o + left); R.fill(0, o, o + left); }
  }
}

/** One track: stream → time-stretch → EQ → DJ FX → echo → reverb → fader. */
class Voice {
  readonly eq: DJEQ;
  readonly fx: FXKernel;
  readonly echo: Echo;
  readonly reverb: Reverb | null;
  private readonly stream: ClipStream;
  /** With stems: drums, bass and melody (the main stream then plays the vocals), mixed at their lane levels. */
  private readonly others: ClipStream[] = [];
  /** Levels of vocals, drums, bass, melody. */
  private stemGains = [1, 1, 1, 1];
  private vL = new Float32Array(0);
  private vR = new Float32Array(0);
  private pos: number;
  private acc = 0;
  /** Key lock off (and no key shift): the speed change by resampling, the pitch following (no time-stretch). */
  private readonly vinyl: Vinyl | null;
  private x = 0;
  /** The peak level of the audio going into the time-stretch lately (held, then let go slowly): see `restorePeaks`. */
  private inPeak = 0;
  private inPeakHold = 0;
  private volume: number | null = null;
  private lastDelay = -1;
  private readonly L = new Float32Array(MAX_BLOCK);
  private readonly R = new Float32Array(MAX_BLOCK);

  constructor(
    readonly index: number,
    readonly endFrame: number,
    readonly clip: Clip,
    next: Clip | undefined,
    tempoNow: number,
    readonly sr: number,
    e0: number,
    src: AudioSource,
    readonly stretcher: Stretcher,
    usesReverb: boolean,
    stems: StemSources | null = null,
    /** The automation where it starts (the stems' levels are applied as the track is read, from the first frame). */
    start: AutoState | null = null,
  ) {
    const out = outro(clip, next), cutOut = next?.transition === 'cut';
    if (stems && start) this.stemGains = Voice.stemLevels(start);
    this.stream = stems ? new ClipStream(stems[0], clip, out, e0, cutOut, clip.url + '|vocals')
      : new ClipStream(src, clip, out, e0, cutOut, clip.url);
    if (stems) for (const [k, name] of [[1, 'drums'], [2, 'bass'], [3, 'melody']] as const) this.others.push(new ClipStream(stems[k], clip, out, e0, cutOut, `${clip.url}|${name}`));
    this.eq = new DJEQ(sr);
    this.fx = new FXKernel(sr, MAX_BLOCK);
    this.echo = new Echo(sr);
    this.echo.setDelay(60 / Math.max(tempoNow, 1) * 0.75);
    this.reverb = usesReverb ? new Reverb(sr) : null;
    this.vinyl = !keepsKey(clip) && semitoneShift(clip) === 0 ? new Vinyl() : null;
    this.pos = 0;
    if (this.vinyl) return;
    // Prime the stretch with silence before the start, then drop its latency: output frame 0 = stream frame 0.
    const r0 = stretchRate(rate(clip, tempoNow));
    const st = this.stretcher;
    st.setPitch(Math.min(24, Math.max(-24, pitchCents(clip, tempoNow) / 100)));
    const lat = st.outputLatency;
    st.seek(r0, (l, r) => this.read(-lat, st.seekLength, l, r));
    this.pos = -lat + st.seekLength;
    let drop = lat;
    while (drop > 0) {
      const n = Math.min(drop, MAX_BLOCK);
      this.pull(n, r0);
      drop -= n;
    }
  }

  get isEmpty() { return this.stream.isEmpty && this.others.every(o => o.isEmpty); }

  /**
   * Seconds between reading the track and hearing it (the time-stretch reads its input and output latency ahead): the stems' levels are applied
   * as the track is read, so they are taken that much ahead, and a stem lane's step is heard where it is drawn.
   */
  get stemLead() { return this.others.length && !this.vinyl ? this.stretcher.seekLength / this.sr / Math.max(0.25, this.lastRate) : 0; }
  private lastRate = 1;
  /** This track's recent level as heard (power after its fader, smoothed over ~0.4 s): see RenderSession.blend. */
  power = -1;

  /** Levels of vocals, drums, bass, melody for an automation state. */
  static stemLevels(s: AutoState) {
    const inst = Math.max(0, s.instrumental);
    return [Math.max(0, s.vocal), inst * Math.max(0, s.drums), inst * Math.max(0, s.bass), inst * Math.max(0, s.melody)];
  }

  /** Stream frames [i0, i0 + n): the track, or its four stems at their lane levels. */
  private read(i0: number, n: number, L: Float32Array, R: Float32Array) {
    this.stream.read(i0, n, L, R);
    if (!this.others.length) return;
    const g = this.stemGains;
    if (g[0] !== 1) for (let i = 0; i < n; i++) { L[i] *= g[0]; R[i] *= g[0]; }
    if (this.vL.length < n) { this.vL = new Float32Array(n * 2); this.vR = new Float32Array(n * 2); }
    const vL = this.vL, vR = this.vR;
    this.others.forEach((o, k) => {
      o.read(i0, n, vL, vR);
      const gk = g[k + 1];
      if (gk === 0) return;
      for (let i = 0; i < n; i++) { L[i] += vL[i] * gk; R[i] += vR[i] * gk; }
    });
  }

  /** Stretched audio for n output frames into this.L / this.R. */
  private pull(n: number, r: number) {
    if (this.vinyl) { this.x = this.vinyl.render(this.x, r, n, this.L, this.R, (i0, c, L, R) => this.read(i0, c, L, R)); return; }
    this.acc += n * r;
    const inN = Math.floor(this.acc);
    this.acc -= inN;
    const st = this.stretcher;
    const iL = st.input(0, inN), iR = st.input(1, inN);
    this.read(this.pos, inN, iL, iR);
    this.pos += inN;
    let p = 0;
    for (let i = 0; i < inN; i++) { const a = Math.abs(iL[i]), b = Math.abs(iR[i]); if (a > p) p = a; if (b > p) p = b; }
    this.trackPeak(p, inN);
    st.process(inN, n, this.L, this.R);
    this.restorePeaks(n);
  }

  /** Input peak: held for ~0.2 s (longer than the stretch's latency), then falling ~12 dB a second. */
  private trackPeak(p: number, frames: number) {
    if (p >= this.inPeak) { this.inPeak = p; this.inPeakHold = Math.round(this.sr * 0.2); return; }
    if (this.inPeakHold > 0) { this.inPeakHold -= frames; return; }
    this.inPeak = Math.max(p, this.inPeak * Math.pow(10, -12 / 20 * frames / this.sr));
  }

  /**
   * The time-stretch (a phase vocoder) rebuilds the sound from its spectrum and loses the phase relations a mastering
   * limiter had set: on a loud, limited track the peaks grow by up to ~9 dB while the loudness stays the same. The master
   * limiter then had to turn the whole track down by several dB — a track got clearly quieter the moment its speed
   * changed (a tempo change, a transition). Here the stretched audio is held to the peak level the track itself had,
   * with a soft knee, so it keeps its loudness and its peaks.
   */
  private restorePeaks(n: number) {
    const P = this.inPeak;
    if (!(P > 0.05)) return;
    const T = P * 0.9, span = P - T;
    const L = this.L, R = this.R;
    for (let i = 0; i < n; i++) {
      const l = L[i], r = R[i];
      if (l > T) L[i] = T + span * Math.tanh((l - T) / span); else if (l < -T) L[i] = -T - span * Math.tanh((-l - T) / span);
      if (r > T) R[i] = T + span * Math.tanh((r - T) / span); else if (r < -T) R[i] = -T - span * Math.tanh((-r - T) / span);
    }
  }

  /** Chain.apply + render: n ≤ MAX_BLOCK frames, added into outL / outR. */
  render(n: number, s: AutoState, tempo: number, beat: number, snapTolerance: number, outL: Float32Array, outR: Float32Array, stemsAt: AutoState | null = null) {
    const c = this.clip;
    const r = this.vinyl ? rate(c, tempo) : stretchRate(rate(c, tempo));
    this.lastRate = r;
    if (!this.vinyl) this.stretcher.setPitch(Math.min(24, Math.max(-24, pitchCents(c, tempo) / 100)));
    if (this.others.length) this.stemGains = Voice.stemLevels(stemsAt ?? s);
    this.pull(n, r);
    const L = this.L, R = this.R;

    if (this.volume === null) this.eq.reset(s.low, s.mid, s.high);
    this.eq.process(L, R, n, s.low, s.mid, s.high);

    const k = this.fx;
    k.target = s.fx;
    k.bpm = c.tempoSync ? tempo : c.bpm;
    if (Math.abs(k.beat - beat) > snapTolerance) { k.beatTarget = beat; k.resync += 1; }
    k.process(L, R, n);

    // Echo: the echo-out transition wins over an echo effect region.
    const beatSec = 60 / Math.max(tempo, 1);
    let wantDelay = beatSec * 0.75;
    let send: number;
    if (s.echoWet > 0) {
      send = s.send; this.echo.wetDry = s.echoWet; this.echo.feedback = 55;
    } else if (s.fx.echo > 0) {
      send = 1; this.echo.wetDry = 15 + 35 * s.fx.echo; this.echo.feedback = 30 + 30 * s.fx.echo;
      wantDelay = beatSec * s.fx.echoDiv;
    } else {
      send = s.send; this.echo.wetDry = 0;
    }
    wantDelay = Math.min(2, wantDelay);
    if (Math.abs(wantDelay - this.lastDelay) > this.lastDelay * 0.01) { this.echo.setDelay(wantDelay); this.lastDelay = wantDelay; }
    this.echo.process(L, R, n, send);

    if (this.reverb) {
      this.reverb.wetDry = 55 * s.fx.reverb;
      this.reverb.process(L, R, n);
    }

    // Fader: glide from the last step's level to this one across the step.
    const v0 = this.volume ?? s.volume, v1 = s.volume;
    this.volume = v1;
    if (v0 === v1) {
      if (v1 !== 0) for (let i = 0; i < n; i++) { outL[i] += L[i] * v1; outR[i] += R[i] * v1; }
    } else {
      for (let i = 0; i < n; i++) {
        const g = v0 + (v1 - v0) * (i + 1) / n;
        outL[i] += L[i] * g; outR[i] += R[i] * g;
      }
    }
  }
}

export interface SessionOptions {
  clips: Clip[];
  /** Only these tracks (default: all). */
  indices?: number[];
  master: number;
  tempo: TempoMap;
  gridOffset: number;
  sampleRate: number;
  /** Timeline (reference) time to start at. */
  from?: number;
  /** Automation states to hold instead of the timeline's (render checks of a track on its own). */
  fixed?: Map<number, AutoState>;
  /** Opens a track's audio (null when it cannot be read). */
  open: (clip: Clip) => AudioSource | null;
  /** Opens a track's separated stems (null when there are none). */
  openStems?: (clip: Clip) => StemSources | null;
  /** Sampler plays and how to open a sample's audio (left out when rendering single tracks). */
  sampler?: { input: SamplerInput; open: (sample: string) => AudioSource | null } | null;
  pool: StretchPool;
  /** Layered tracks, placed (core/layers.ts placeLayers): each renders as a track on its own, added to the mix. */
  layers?: Clip[] | null;
  /** The master limiter (default on; off for the layered tracks' own sessions, which the main one limits). */
  limit?: boolean;
}

export class RenderSession {
  readonly sampleRate: number;
  clips: Clip[];
  private ends: number[];
  private readonly master: number;
  private readonly tempo: TempoMap;
  private readonly gridOffset: number;
  private readonly fixed: Map<number, AutoState>;
  private readonly open: (clip: Clip) => AudioSource | null;
  private readonly openStems: SessionOptions['openStems'];
  private readonly pool: StretchPool;
  private stemSources = new Map<number, StemSources | null>();
  private samplerOpen: ((sample: string) => AudioSource | null) | null = null;
  private sampler: SamplerVoice | null = null;
  private voices: Voice[] = [];
  private sources = new Map<number, AudioSource>();
  private waiting: { index: number; frame: number }[] = [];
  /** Frame of the next output frame. */
  absoluteFrame: number;
  /** Frame of the next rendered frame: `limiter.lookahead` ahead of the output (the limiter's delay). */
  private renderFrame: number;
  private readonly limiter: Limiter | null;
  private primed = false;
  readonly startFrame: number;
  private readonly ownKey: string;
  /** One session per layered track (no neighbours, so only its own fades, levels and effects apply). */
  private layerSessions: RenderSession[] = [];
  private layerKey = '';
  readonly L = new Float32Array(CHUNK);
  readonly R = new Float32Array(CHUNK);
  /** One track at a time, before it is added to the mix (for the overlap's level). */
  private readonly vL = new Float32Array(CHUNK);
  private readonly vR = new Float32Array(CHUNK);
  /** The overlap gain of the last step (both tracks of a transition turned down together): see `blendTarget`. */
  private blend = 1;

  private constructor(o: SessionOptions) {
    this.sampleRate = o.sampleRate;
    this.clips = o.clips;
    this.master = o.master;
    this.tempo = o.tempo;
    this.gridOffset = o.gridOffset;
    this.fixed = o.fixed ?? new Map();
    this.open = o.open;
    this.openStems = o.openStems;
    if (o.sampler && !o.indices) {
      this.samplerOpen = o.sampler.open;
      this.sampler = new SamplerVoice(o.sampler.input, o.tempo, o.sampleRate, o.sampler.open);
    }
    this.pool = o.pool;
    this.ends = o.clips.map(c => clipEnd(c, o.master));
    this.ownKey = RenderSession.structureKey(o.clips, o.master);
    const t0 = o.from ?? 0;
    this.startFrame = Math.round(o.tempo.real(t0) * o.sampleRate);
    this.absoluteFrame = this.startFrame;
    this.renderFrame = this.startFrame;
    this.limiter = o.limit === false ? null : new Limiter(o.sampleRate);
    for (const i of o.indices ?? o.clips.map((_, k) => k)) {
      if (i < 0 || i >= o.clips.length) continue;
      const c = o.clips[i];
      if (!(this.ends[i] > t0)) continue;
      const frame = Math.round(o.tempo.real(c.start) * o.sampleRate);
      if (frame <= this.startFrame) this.addVoice(i, Math.max(0, t0 - c.start) * rate(c, o.master), t0);
      else this.waiting.push({ index: i, frame });
    }
    this.waiting.sort((a, b) => a.frame - b.frame);
    if (o.layers?.length && !o.indices) {
      this.layerKey = RenderSession.structureKey(o.layers, o.master);
      this.layerSessions = o.layers.map(l => new RenderSession({ ...o, clips: [l], layers: null, sampler: null, fixed: undefined, indices: undefined, limit: false }));
    }
  }

  /** Creates a session, preparing enough time-stretch units for the busiest moment of the mix. */
  static async create(o: SessionOptions): Promise<RenderSession> {
    await o.pool.prepare(RenderSession.maxConcurrent(o));
    return new RenderSession(o);
  }

  /** The most voices that ever play at once (tails included). */
  static maxConcurrent(o: SessionOptions) {
    const t0 = o.from ?? 0;
    const ev: [number, number][] = [];
    const all = o.indices ? o.indices.map(i => o.clips[i]) : [...o.clips, ...(o.layers ?? [])];
    for (const c of all) {
      if (!c) continue;
      const e = o.tempo.real(clipEnd(c, o.master)) + TAIL;
      if (e <= o.tempo.real(t0)) continue;
      ev.push([o.tempo.real(c.start), 1], [e, -1]);
    }
    ev.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    let cur = 0, max = 0;
    for (const [, d] of ev) { cur += d; max = Math.max(max, cur); }
    return Math.max(1, max);
  }

  private addVoice(i: number, e0: number, t: number) {
    const c = this.clips[i];
    const end = Math.round((this.tempo.real(this.ends[i]) + TAIL) * this.sampleRate);
    const next = this.clips[i + 1];
    let src = this.sources.get(i);
    if (!src) {
      src = this.open(c) ?? undefined;
      if (!src) return;
      this.sources.set(i, src);
    }
    const st = this.pool.take();
    if (!st) { console.warn('[DJAW] no time-stretch unit free; track skipped', c.title); return; }
    const laneReverb = (c.transition === 'custom' && !!c.lanes && Lanes.usesReverb(c.lanes))
      || (!!next && next.transition === 'custom' && !!next.lanes && Lanes.usesReverb(next.lanes));
    const usesReverb = laneReverb || (c.fx ?? []).some(f => f.kind === 'reverb');
    let stems: StemSources | null = null;
    if (this.openStems && RenderSession.usesStems(c, next)) {
      if (!this.stemSources.has(i)) this.stemSources.set(i, this.openStems(c));
      stems = this.stemSources.get(i) ?? null;
    }
    // Started inside a transition (playing from there), the stems are at their levels from the first frame — before,
    // the time-stretch's first ~0.1 s was read at full level, a burst of what the lanes turn down.
    const lead = stems && !(!keepsKey(c) && semitoneShift(c) === 0) ? st.seekLength / this.sampleRate / Math.max(0.25, stretchRate(rate(c, this.tempo.bpm(Math.max(t, c.start))))) : 0;
    const start = stems ? Automation.state(this.clips, i, lead ? this.tempo.referenceAtReal(this.tempo.real(t) + lead) : t, this.master, this.ends) : null;
    const v = new Voice(i, end, c, next, this.tempo.bpm(Math.max(t, c.start)), this.sampleRate, e0, src, st, usesReverb, stems, start);
    if (v.isEmpty) { this.pool.give(st); return; }
    this.voices.push(v);
  }

  /** Voices playing now (for diagnostics). */
  get voiceCount() { return this.voices.length; }

  stop() {
    for (const v of this.voices) this.pool.give(v.stretcher);
    this.voices = [];
    for (const s of this.sources.values()) s.close();
    this.sources.clear();
    for (const s of this.stemSources.values()) for (const src of s ?? []) src.close();
    this.stemSources.clear();
    this.sampler?.close();
    this.sampler = null;
    for (const l of this.layerSessions) l.stop();
  }

  /** New sampler plays while playing (pads hit live, hits moved): taken over without starting again. */
  updateSampler(input: SamplerInput) {
    if (!this.samplerOpen) return;
    const old = this.sampler;
    this.sampler = new SamplerVoice(input, this.tempo, this.sampleRate, this.samplerOpen);
    old?.close();
  }

  /** Timeline (reference) time of the next frame. */
  get time() { return this.tempo.referenceAtReal(this.absoluteFrame / this.sampleRate); }
  get renderedFrames() { return this.absoluteFrame - this.startFrame; }
  get activeVoices(): number { return this.voices.length + this.layerSessions.reduce((a: number, l) => a + l.activeVoices, 0); }

  /** Length of the next step: up to the next multiple of 512 frames (shorter when a track comes in sooner). */
  get nextChunk(): number {
    let n = CHUNK - (((this.renderFrame % CHUNK) + CHUNK) % CHUNK);
    const w = this.waiting[0];
    if (w && w.frame > this.renderFrame && w.frame - this.renderFrame < n) n = w.frame - this.renderFrame;
    for (const l of this.layerSessions) n = Math.min(n, l.nextChunk);
    return n;
  }

  /** Renders the next step into L / R; returns the number of frames. */
  renderNext(): number {
    const lim = this.limiter;
    if (lim && !this.primed) {
      // Render the limiter's look-ahead first, so the output is not late.
      this.primed = true;
      for (let left = lim.lookahead; left > 0;) {
        const n = Math.min(left, this.nextChunk);
        this.renderMix(n);
        lim.process(this.L, this.R, n);
        left -= n;
      }
    }
    const n = this.nextChunk;
    this.renderMix(n);
    lim?.process(this.L, this.R, n);
    this.absoluteFrame += n;
    return n;
  }

  /** The mix (own tracks, sampler, layered tracks) for the next n rendered frames, into L / R. */
  private renderMix(n: number) {
    this.renderOwn(n);
    for (const l of this.layerSessions) {
      l.renderOwn(n);
      for (let k = 0; k < n; k++) { this.L[k] += l.L[k]; this.R[k] += l.R[k]; }
    }
  }

  /** This session's own tracks (and sampler) for the next `n` frames, into L / R. */
  private renderOwn(n: number) {
    while (this.waiting.length && this.waiting[0].frame <= this.renderFrame) {
      const w = this.waiting.shift()!;
      this.addVoice(w.index, 0, this.clips[w.index].start);
    }
    if (this.voices.some(v => v.endFrame < this.renderFrame)) {
      for (const v of this.voices) if (v.endFrame < this.renderFrame) this.pool.give(v.stretcher);
      this.voices = this.voices.filter(v => v.endFrame >= this.renderFrame);
    }
    const sr = this.sampleRate;
    const t = this.tempo.referenceAtReal((this.renderFrame + n / 2) / sr);
    const bpm = this.tempo.bpm(t);
    const beat = (t - this.gridOffset) * this.master / 60;
    this.L.fill(0, 0, n);
    this.R.fill(0, 0, n);
    for (const v of this.voices) {
      const fixed = this.fixed.get(v.index);
      const s = fixed ?? Automation.state(this.clips, v.index, t, this.master, this.ends);
      const lead = fixed ? 0 : v.stemLead;
      const ahead = lead > 0 ? Automation.state(this.clips, v.index, this.tempo.referenceAtReal((this.renderFrame + n / 2) / sr + lead), this.master, this.ends) : null;
      if (!this.limiter) { v.render(n, s, bpm, beat, 0.02, this.L, this.R, ahead); continue; }
      this.vL.fill(0, 0, n); this.vR.fill(0, 0, n);
      v.render(n, s, bpm, beat, 0.02, this.vL, this.vR, ahead);
      let e = 0;
      for (let k = 0; k < n; k++) e += this.vL[k] * this.vL[k] + this.vR[k] * this.vR[k];
      const p = e / (2 * n), a = 1 - Math.exp(-n / (sr * 0.4));
      v.power = v.power < 0 ? p : v.power + (p - v.power) * a;
      this.voiceBuf.set(v, [this.vL.slice(0, n), this.vR.slice(0, n)]);
    }
    if (this.limiter) {
      // Two tracks overlapping: together they would be louder than one, so both come down a little, by the same amount
      // (their balance stays as drawn), until the mix is about as loud as the louder of them alone.
      const g0 = this.blend, g1 = this.blendTarget();
      this.blend = g1;
      for (const [L, R] of this.voiceBuf.values()) {
        for (let k = 0; k < n; k++) { const g = g0 + (g1 - g0) * (k + 1) / n; this.L[k] += L[k] * g; this.R[k] += R[k] * g; }
      }
      this.voiceBuf.clear();
    }
    this.sampler?.render(this.renderFrame, n, this.L, this.R);
    this.renderFrame += n;
  }

  private readonly voiceBuf = new Map<Voice, [Float32Array, Float32Array]>();

  /**
   * The overlap gain: √(loudest track's power / all of them). 1 with one track (or one far louder than the rest),
   * down to −3 dB with two equally loud ones. From the tracks' smoothed levels, so it moves slowly (no pumping).
   */
  private blendTarget() {
    let sum = 0, max = 0;
    for (const v of this.voices) if (v.power > 1e-7) { sum += v.power; if (v.power > max) max = v.power; }
    return sum > 0 && max < sum ? Math.sqrt(max / sum) : 1;
  }

  /** Takes over changed levels / EQ / effects / curves without starting again. False when audio moves in time. */
  update(clips: Clip[], master: number, layers?: Clip[] | null): boolean {
    if (master !== this.master || clips.length !== this.clips.length || RenderSession.structureKey(clips, master) !== this.ownKey) return false;
    const ls = layers ?? [];
    if (ls.length !== this.layerSessions.length || (ls.length && RenderSession.structureKey(ls, master) !== this.layerKey)) return false;
    this.clips = clips;
    this.ends = clips.map(c => clipEnd(c, master));
    this.layerSessions.forEach((l, k) => l.update([ls[k]], master));
    return true;
  }

  /** Whether a track's transitions use its stems (then it plays from its four stems). */
  static usesStems(c: Clip, next?: Clip) {
    return (!!c.layerParts && c.layerParts !== 'all') || (c.transition === 'custom' && !!c.lanes && Lanes.usesStemsIncoming(c.lanes))
      || (!!next && next.transition === 'custom' && !!next.lanes && Lanes.usesStemsOutgoing(next.lanes));
  }

  /** Everything that decides *which* audio plays *when* (the rest is automation, read every step). */
  static structureKey(clips: Clip[], master: number): string {
    const parts: unknown[] = [master];
    clips.forEach((c, i) => {
      parts.push(c.transition === 'custom' && !!c.lanes && Lanes.usesReverb(c.lanes));
      // Stems in use change the voices.
      parts.push(RenderSession.usesStems(c, clips[i + 1]));
    });
    for (const c of clips) {
      parts.push(c.id, c.url, c.start, c.trimStart, c.trimEnd, c.playLength ?? null, c.edits ?? null, c.bpm, c.firstBeat,
        c.tempo ?? null, c.tempoBars ?? null, c.tempoStart ?? null, c.layerParts ?? null, c.tempoSync, c.keyLock ?? null, c.keyShift ?? null,
        c.transition === 'cut', c.transition === 'brake', c.transition === 'backspin', c.spinBeats ?? null,
        c.mixInBar, c.mixOutBar, c.transitionBars, c.endBar ?? null, c.inNudge ?? null, c.outNudge ?? null,
        (c.fx ?? []).some(f => f.kind === 'reverb'));
    }
    return JSON.stringify(parts);
  }
}
