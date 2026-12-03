import test from 'node:test';
import assert from 'node:assert/strict';
import { Clip, Lanes, Shape, clipEnd, newClip, pt, resetToWholeTrack, transitionStart } from '../src/core/models';
import { layout } from '../src/core/layout';
import { TempoMap } from '../src/core/tempo';
import { MemorySource } from '../src/core/render/source';
import { StretchPool } from '../src/core/render/stretch';
import { RenderSession, type StemSources } from '../src/core/render/session';
import { Sampler } from '../src/core/sampler';
import { CancelFlag, renderPeakRange, renderPeaks } from '../src/core/render/offline';
import { mixWaveformChange, provisionalPeaks, splicePeaks } from '../src/core/render/mixWaveform';

const sr = 44100;

/** A track of short clicks on every beat (bpm), `seconds` long. */
function clickTrack(bpm: number, seconds: number, firstBeat = 0.5) {
  const x = new Float32Array(Math.round(seconds * sr));
  for (let t = firstBeat; t < seconds - 0.1; t += 60 / bpm) {
    const c = Math.round(t * sr);
    for (let i = 0; i < 64; i++) x[c + i] = (i < 2 ? 0.9 : 0.9 * Math.exp(-i / 6)) * (i % 2 ? -1 : 1);
  }
  return x;
}

function clip(url: string, bpm: number, seconds: number, firstBeat = 0.5): Clip {
  const c = newClip({ url, title: url, artist: '', duration: seconds, bpm, firstBeat, trimEnd: seconds });
  resetToWholeTrack(c);
  return c;
}

/** Times (s) of click onsets: where a 1 ms envelope first reaches half of each burst's peak. */
function onsets(x: Float32Array) {
  const w = 44;
  const env = new Float32Array(x.length);
  let acc = 0;
  for (let i = 0; i < x.length; i++) {
    acc += Math.abs(x[i]) - (i >= w ? Math.abs(x[i - w]) : 0);
    env[i] = acc / w;
  }
  let max = 0;
  for (const v of env) max = Math.max(max, v);
  const out: number[] = [];
  let i = 0;
  while (i < env.length) {
    if (env[i] > max * 0.3) {
      let j = i, peak = env[i];
      while (j < env.length && j < i + sr * 0.01) { peak = Math.max(peak, env[j]); j++; }
      let k = i;
      while (k > 0 && env[k - 1] >= peak * 0.5) k--;
      while (k < j && env[k] < peak * 0.5) k++;
      out.push((k - w / 2) / sr);
      i += Math.round(sr * 0.2);
    } else i++;
  }
  return out;
}

async function render(clips: Clip[], master: number, seconds: number, sources: Record<string, Float32Array>, from = 0) {
  const { clips: laid, gridOffset } = layout(clips, master, 0);
  const tempo = TempoMap.build(laid, master);
  const session = await RenderSession.create({
    clips: laid, master, tempo, gridOffset, sampleRate: sr, from,
    open: c => new MemorySource(sr, sources[c.url]), pool: new StretchPool(sr),
  });
  const out = new Float32Array(Math.round(seconds * sr));
  let p = 0;
  while (p < out.length) {
    const n = session.renderNext();
    out.set(session.L.subarray(0, Math.min(n, out.length - p)), p);
    p += n;
  }
  session.stop();
  return { out, clips: laid, tempo };
}

test('a stretched track stays on the beat (no drift)', async () => {
  const src = clickTrack(120, 40);
  const c = clip('a', 120, 40);
  const { out, clips } = await render([c], 126, 36, { a: src });
  const got = onsets(out);
  const r = 126 / 120;
  // Click k of the source plays at start + (0.5 + k·0.5 − trimStart) / rate.
  let worst = 0;
  for (const t of got) {
    const k = Math.round(((t - clips[0].start) * r + clips[0].trimStart - 0.5) / 0.5);
    const want = clips[0].start + (0.5 + k * 0.5 - clips[0].trimStart) / r;
    worst = Math.max(worst, Math.abs(t - want));
  }
  assert.ok(got.length > 60, `clicks found: ${got.length}`);
  assert.ok(worst < 0.0015, `worst beat error ${(worst * 1000).toFixed(2)} ms`);
});

test('starting in the middle gives the same audio as from the start', async () => {
  const src = clickTrack(120, 40);
  const c = clip('a', 120, 40);
  const full = (await render([c], 120, 30, { a: src })).out;
  const part = (await render([c], 120, 10, { a: src }, 20)).out;
  const a = onsets(full).filter(t => t >= 20.2 && t < 29).map(t => t - 20);
  const b = onsets(part).filter(t => t >= 0.2 && t < 9);
  assert.equal(a.length, b.length);
  for (let i = 0; i < a.length; i++) assert.ok(Math.abs(a[i] - b[i]) < 0.001, `click ${i}: ${a[i]} vs ${b[i]}`);
});

test('a cut-in switches on the bar with neither gap nor overlap', async () => {
  const a = clickTrack(120, 30), b = clickTrack(120, 30, 0.25);
  const ca = clip('a', 120, 30), cb = clip('b', 120, 30, 0.25);
  ca.mixOutBar = 8;            // a plays bars 0…8, b comes in at its bar 2
  cb.mixInBar = 2;
  cb.transition = 'cut';
  cb.transitionBars = 0;
  const { out, clips } = await render([ca, cb], 120, 26, { a, b });
  const cut = clips[1].start;
  const got = onsets(out);
  // Beats keep going every 0.5 s across the cut.
  const near = got.filter(t => t > cut - 2 && t < cut + 2);
  for (let i = 1; i < near.length; i++) assert.ok(Math.abs(near[i] - near[i - 1] - 0.5) < 0.0015, `beat spacing at the cut: ${near[i] - near[i - 1]}`);
  // Only one track is heard after the cut (no doubled clicks).
  const after = got.filter(t => t > cut + 0.1 && t < cut + 6);
  assert.ok(after.length >= 10 && after.length <= 12, `clicks after the cut: ${after.length}`);
});

/** Level of one frequency in x[a, b) (Goertzel, normalised). */
function tone(x: Float32Array, hz: number, a: number, b: number) {
  const k = 2 * Math.cos(2 * Math.PI * hz / sr);
  let s1 = 0, s2 = 0;
  for (let i = a; i < b; i++) { const s0 = x[i] + k * s1 - s2; s2 = s1; s1 = s0; }
  return Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - k * s1 * s2)) / (b - a);
}

test('stem lanes turn the separated stems down (vocals, drums, bass, melody)', async () => {
  const sine = (hz: number, n: number, amp = 0.3) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin(2 * Math.PI * hz * i / sr));
  const n = 30 * sr;
  // vocals 440 Hz, drums 1000 Hz, bass 110 Hz, melody 2500 Hz.
  const parts = [sine(440, n), sine(1000, n), sine(110, n), sine(2500, n)];
  const mixed = parts[0].map((_, i) => parts[0][i] + parts[1][i] + parts[2][i] + parts[3][i]);
  const ca = clip('a', 120, 30), cb = clip('b', 120, 30);
  ca.mixOutBar = 8;
  cb.mixInBar = 0;
  cb.transition = 'custom';
  cb.transitionBars = 8;
  let lanes = Lanes.sampled('bassSwap', Shape.defaults('bassSwap'));
  lanes.inVocal = [pt(0, 0), pt(1, 0)];
  lanes.inBass = [pt(0, 0), pt(1, 0)];
  cb.lanes = lanes;
  const run = async (withStems: boolean, fromMid = false) => {
    const { clips: laid, gridOffset } = layout([ca, cb], 120, 0);
    const tempo = TempoMap.build(laid, 120);
    // From the start, or (as the preview does) from inside the transition: the output still counts from 0.
    const from = fromMid ? laid[1].start + 4 : 0, skip = Math.round(tempo.real(from) * sr);
    const session = await RenderSession.create({
      clips: laid, master: 120, tempo, gridOffset, sampleRate: sr, from,
      open: c => new MemorySource(sr, c.url === 'a' ? new Float32Array(n) : mixed), pool: new StretchPool(sr),
      openStems: withStems ? c => (c.url === 'b' ? parts.map(p => new MemorySource(sr, p)) as unknown as StemSources : null) : undefined,
    });
    const out = new Float32Array(Math.round(42 * sr));
    let p = skip;
    while (p < out.length) { const k = session.renderNext(); out.set(session.L.subarray(0, Math.min(k, out.length - p)), p); p += k; }
    session.stop();
    const s = tempo.real(laid[1].start);
    const a = Math.round((s + 6) * sr), b = Math.round((s + 10) * sr);
    return { mid: [440, 1000, 110, 2500].map(hz => tone(out, hz, a, b)), after: tone(out, 440, Math.round((s + 18) * sr), Math.round((s + 21) * sr)) };
  };
  const plain = await run(false), stems = await run(true);
  assert.ok(plain.mid[0] > 0.02, `without stems the vocals are heard: ${plain.mid[0]}`);
  assert.ok(stems.mid[0] < plain.mid[0] * 0.05, `vocals turned down: ${stems.mid[0]} vs ${plain.mid[0]}`);
  assert.ok(stems.mid[2] < plain.mid[2] * 0.05, `bass turned down: ${stems.mid[2]} vs ${plain.mid[2]}`);
  assert.ok(stems.mid[1] > plain.mid[1] * 0.8, `drums kept: ${stems.mid[1]} vs ${plain.mid[1]}`);
  assert.ok(stems.mid[3] > plain.mid[3] * 0.8, `melody kept: ${stems.mid[3]} vs ${plain.mid[3]}`);
  assert.ok(stems.after > plain.mid[0] * 0.5, `vocals back after the transition: ${stems.after}`);
  // The same when playing starts inside the transition (the preview).
  const fromMid = await run(true, true);
  assert.ok(fromMid.mid[0] < plain.mid[0] * 0.05, `from the middle, vocals turned down: ${fromMid.mid[0]} vs ${plain.mid[0]}`);
  assert.ok(fromMid.mid[2] < plain.mid[2] * 0.05, `from the middle, bass turned down: ${fromMid.mid[2]} vs ${plain.mid[2]}`);
  assert.ok(fromMid.mid[1] > plain.mid[1] * 0.8, `from the middle, drums kept: ${fromMid.mid[1]} vs ${plain.mid[1]}`);
  // The outgoing track's stems (the previous track playing from its stems), from the start and from the middle.
  const out = async (fromMid: boolean) => {
    const a = structuredClone(ca), b = structuredClone(cb);
    b.lanes = { ...Lanes.sampled('bassSwap', Shape.defaults('bassSwap')), outVocal: [pt(0, 0), pt(1, 0)], outInstrumental: [pt(0, 0), pt(1, 0)], inVolume: [pt(0, 0), pt(1, 0)] };
    const { clips: laid, gridOffset } = layout([a, b], 120, 0);
    const tempo = TempoMap.build(laid, 120);
    const from = fromMid ? laid[1].start + 4 : 0, skip = Math.round(tempo.real(from) * sr);
    const session = await RenderSession.create({
      clips: laid, master: 120, tempo, gridOffset, sampleRate: sr, from,
      open: () => new MemorySource(sr, mixed), pool: new StretchPool(sr),
      openStems: c => (c.url === 'a' ? parts.map(p => new MemorySource(sr, p)) as unknown as StemSources : null),
    });
    const buf = new Float32Array(Math.round(42 * sr));
    let p = skip;
    while (p < buf.length) { const k = session.renderNext(); buf.set(session.L.subarray(0, Math.min(k, buf.length - p)), p); p += k; }
    session.stop();
    const s = tempo.real(laid[1].start);
    // From the middle: from the very first frame (the time-stretch reads ahead; that must be at the lanes' level too).
    let e = 0; const i0 = fromMid ? skip : Math.round((s + 6) * sr), i1 = fromMid ? skip + sr : Math.round((s + 10) * sr);
    for (let i = i0; i < i1; i++) e += buf[i] * buf[i];
    return Math.sqrt(e / (i1 - i0));
  };
  const o0 = await out(false), o1 = await out(true);
  assert.ok(o0 < 0.01 && o1 < 0.01, `outgoing stems at 0 are silent: from the start ${o0}, from the middle ${o1}`);
  // Presets that keep one stem draw the others too.
  lanes = Lanes.applyEffectPreset(Lanes.sampled('bassSwap', Shape.defaults('bassSwap')), Lanes.effectPresets('drums')[0], 'drums');
  assert.ok(Lanes.isActive(lanes, 'melody', true) && Lanes.isActive(lanes, 'bass', true) && !Lanes.isActive(lanes, 'drums', true));
});

test('a stem lane step is heard where it is drawn (the time-stretch reads ahead)', async () => {
  for (const bpmB of [120, 126]) {
    const n = 30 * sr;
    const tone = Float32Array.from({ length: n }, (_, i) => 0.3 * Math.sin(2 * Math.PI * 440 * i / sr));
    const zero = new Float32Array(n);
    const ca = clip('a', 120, 30), cb = clip('b', bpmB, 30);
    ca.mixOutBar = 8; cb.mixInBar = 0; cb.transition = 'custom'; cb.transitionBars = 8;
    const step = 16.5 / 32;   // between two beats
    cb.lanes = { ...Lanes.sampled('bassSwap', Shape.defaults('bassSwap')), inVolume: [pt(0, 1), pt(1, 1)], inVocal: [pt(0, 1), pt(step - 1e-6, 1), pt(step, 0), pt(1, 0)] };
    const { clips: laid, gridOffset } = layout([ca, cb], 120, 0);
    const tempo = TempoMap.build(laid, 120);
    const session = await RenderSession.create({
      clips: laid, master: 120, tempo, gridOffset, sampleRate: sr,
      open: c => new MemorySource(sr, c.url === 'a' ? zero : tone), pool: new StretchPool(sr),
      openStems: c => (c.url === 'b' ? [tone, zero, zero, zero].map(p => new MemorySource(sr, p)) as unknown as StemSources : null),
    });
    const out = new Float32Array(Math.round(40 * sr));
    let p = 0;
    while (p < out.length) { const k = session.renderNext(); out.set(session.L.subarray(0, Math.min(k, out.length - p)), p); p += k; }
    session.stop();
    const len = Math.min(clipEnd(laid[0], 120), clipEnd(laid[1], 120)) - laid[1].start;
    const expect = tempo.real(laid[1].start + step * len);
    // Where the tone's level (2 ms windows) falls under a tenth of what it was just before the step.
    const w = 88, level = (i: number) => { let e = 0; for (let k = 0; k < w; k++) e += out[i + k] * out[i + k]; return Math.sqrt(e / w); };
    const before = level(Math.round((expect - 0.03) * sr));
    let heard = -1;
    for (let i = Math.round((expect - 0.2) * sr); i + w < out.length; i += w / 4) {
      if (level(i) < before * 0.1) { heard = (i + w / 2) / sr; break; }
    }
    assert.ok(before > 0.05 && Math.abs(heard - expect) < 0.01, `${bpmB} BPM: the vocals stop at ${heard.toFixed(4)} s, drawn at ${expect.toFixed(4)} s`);
  }
});

test('mix waveform: re-rendering only the changed stretch matches a full render', async () => {
  const srcs = { a: clickTrack(120, 40), b: clickTrack(120, 40, 0.25), c: clickTrack(128, 40, 0.3) };
  const make = () => {
    const ca = clip('a', 120, 40), cb = clip('b', 120, 40, 0.25), cc = clip('c', 128, 40, 0.3);
    ca.mixOutBar = 14; cb.mixInBar = 0; cb.mixOutBar = 14; cb.transitionBars = 4; cc.mixInBar = 0; cc.transitionBars = 4;
    return [ca, cb, cc];
  };
  const before = make();
  const after = structuredClone(before);
  after[1].mixOutBar = 12;          // the second track ends 2 bars earlier: the third moves with it
  const inputsOf = (cl: Clip[]) => {
    const { clips, gridOffset } = layout(cl, 124, 0);
    return { clips, master: 124, tempo: TempoMap.build(clips, 124), gridOffset, sampleRate: sr, stems: '' };
  };
  const ia = inputsOf(before), ib = inputsOf(after);
  const mi = (i: typeof ia) => ({ ...i, open: (c: Clip) => new MemorySource(sr, srcs[c.url as 'a']), pool: new StretchPool(sr) });
  const full = async (i: typeof ia) => renderPeaks(mi(i), new CancelFlag(), () => {});
  const old = await full(ia);
  const ch = mixWaveformChange(ia, ib);
  assert.ok(ch, 'a change is found');
  assert.ok(ch!.toReal < ib.tempo.real(ib.clips[2].start) + 30, `only part is rendered again: ${ch!.fromReal.toFixed(2)}…${ch!.toReal.toFixed(2)}`);
  const prov = provisionalPeaks(ch!, old, ib)!;
  const part = await renderPeakRange(mi(ib), old.binsPerSecond, ch!.fromReal, ch!.toReal, new CancelFlag());
  const spliced = splicePeaks(prov, part);
  const exact = await full(ib);
  let worst = 0, n = Math.min(exact.maxs.length, spliced.maxs.length);
  for (let k = 0; k < n; k++) worst = Math.max(worst, Math.abs(exact.maxs[k] - spliced.maxs[k]), Math.abs(exact.mins[k] - spliced.mins[k]));
  assert.ok(Math.abs(exact.maxs.length - spliced.maxs.length) <= 1, `length ${exact.maxs.length} vs ${spliced.maxs.length}`);
  assert.ok(worst < (ch!.exact ? 1e-4 : 2), `worst bin difference ${worst} (exact: ${ch!.exact})`);
  // Moved by whole bins or not, nearly every bin matches.
  let off = 0;
  for (let k = 0; k < n; k++) if (Math.abs(exact.maxs[k] - spliced.maxs[k]) > 0.05) off++;
  assert.ok(off < n * 0.01, `bins that differ: ${off} of ${n}`);
});

test('sampler hits land on their beat, the same from the start or the middle', async () => {
  const shot = Float32Array.from({ length: 2000 }, (_, i) => (i < 4 ? 0.9 : 0));   // a click
  const c = clip('a', 120, 30);
  const { clips, gridOffset } = layout([c], 120, 0);
  const tempo = TempoMap.build(clips, 120);
  const samples = [Sampler.newSample('shot.wav', 'shot', 0)];
  const hits = [{ ...Sampler.newHit(samples[0].id, 8), repeats: 3, every: 0.5 }, Sampler.newHit(samples[0].id, 20)];
  const input = Sampler.expand(samples, hits, 120, gridOffset);
  const render = async (from: number) => {
    const session = await RenderSession.create({
      clips, master: 120, tempo, gridOffset, sampleRate: sr, from,
      open: () => new MemorySource(sr, new Float32Array(30 * sr)), pool: new StretchPool(sr),
      sampler: { input, open: () => new MemorySource(sr, shot) },
    });
    const start = session.absoluteFrame;
    const out = new Float32Array(Math.round(14 * sr) - start);
    let p = 0;
    while (p < out.length) { const k = session.renderNext(); out.set(session.L.subarray(0, Math.min(k, out.length - p)), p); p += k; }
    session.stop();
    return { start, out };
  };
  const a = await render(0);
  const clicks: number[] = [];
  for (let i = 0; i < a.out.length; i++) if (a.out[i] > 0.5 && (i === 0 || a.out[i - 1] < 0.5)) clicks.push(a.start + i);
  const expect = [8, 8.5, 9, 9.5, 20].map(b => Math.round(tempo.real(Sampler.timeOfBeat(b, 120, gridOffset)) * sr));
  assert.deepEqual(clicks, expect, 'every play on its exact frame');
  const b = await render(Sampler.timeOfBeat(9, 120, gridOffset) - 0.01);
  for (let i = 0; i < b.out.length; i++) assert.equal(b.out[i], a.out[b.start - a.start + i], `frame ${b.start + i} differs`);
});

test('a layered track plays on its mix track’s bar, at the mix tempo, for its own bars', async () => {
  const { placeLayers } = await import('../src/core/layers');
  const { timelineTimeOfBar } = await import('../src/core/models');
  const master = 120;
  const host = clip('host', 120, 40);
  const layer = clip('layer', 100, 40, 0.3);
  Object.assign(layer, { id: 'L1', layerOf: host.id, layerBar: 4, mixInBar: 2, mixOutBar: 6, fadeInBeats: 0, fadeOutBeats: 0 });
  const { clips: laid, gridOffset } = layout([host], master, 0);
  const tempo = TempoMap.build(laid, master);
  const placed = placeLayers([layer], laid, master);
  const sources: Record<string, Float32Array> = { host: new Float32Array(40 * sr), layer: clickTrack(100, 40, 0.6) };
  const session = await RenderSession.create({
    clips: laid, layers: placed, master, tempo, gridOffset, sampleRate: sr,
    open: c => new MemorySource(sr, sources[c.url]), pool: new StretchPool(sr),
  });
  const out = new Float32Array(20 * sr);
  let p = 0;
  while (p < out.length) { const n = session.renderNext(); out.set(session.L.subarray(0, Math.min(n, out.length - p)), p); p += n; }
  session.stop();
  const got = onsets(out);
  const t0 = timelineTimeOfBar(laid[0], 4, master);
  // 4 bars of the layered track = 16 off-beat clicks, half a second apart at 120 BPM, from the host's bar 4.
  assert.equal(got.length, 16, `clicks: ${got.map(t => t.toFixed(3)).join(' ')}`);
  got.forEach((t, k) => assert.ok(Math.abs(t - (t0 + 0.25 + k * 0.5)) < 0.0015, `click ${k} at ${t.toFixed(4)}, want ${(t0 + 0.25 + k * 0.5).toFixed(4)}`));
});

/** Peak of a buffer. */
const peakOf = (x: Float32Array) => { let m = 0; for (const v of x) m = Math.max(m, Math.abs(v)); return m; };

/** Dominant frequency of x near `around` (Hz), by a fine DFT scan. */
function frequency(x: Float32Array, around: number) {
  let best = 0, bestF = around;
  for (let f = around * 0.85; f <= around * 1.15; f += 0.05) {
    let re = 0, im = 0;
    for (let i = 0; i < x.length; i++) { const a = (2 * Math.PI * f * i) / sr; re += x[i] * Math.cos(a); im += x[i] * Math.sin(a); }
    const p = re * re + im * im;
    if (p > best) { best = p; bestF = f; }
  }
  return bestF;
}

test('key lock off: speed changes by resampling — on the beat, pitch follows the speed, the waveform stays clean', async () => {
  // Beat positions (clicks) as in the stretched case.
  const src = clickTrack(120, 40);
  const c = clip('a', 120, 40); c.keyLock = false;
  const { out, clips } = await render([c], 126, 36, { a: src });
  const r = 126 / 120;
  let worst = 0;
  const got = onsets(out);
  for (const t of got) {
    const k = Math.round(((t - clips[0].start) * r + clips[0].trimStart - 0.5) / 0.5);
    const want = clips[0].start + (0.5 + k * 0.5 - clips[0].trimStart) / r;
    worst = Math.max(worst, Math.abs(t - want));
  }
  assert.ok(got.length > 60 && worst < 0.0015, `clicks ${got.length}, worst ${(worst * 1000).toFixed(2)} ms`);

  // A 440 Hz tone at 0.95× comes out at 418 Hz, with no more than a trace of anything else.
  const tone = new Float32Array(sr * 20);
  for (let i = 0; i < tone.length; i++) tone[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
  const t = clip('t', 120, 20); t.keyLock = false;
  const res = await render([t], 114, 12, { t: tone });
  const seg = res.out.subarray(sr * 4, sr * 6);
  const f = frequency(seg, 418);
  assert.ok(Math.abs(f - 440 * 0.95) < 0.2, `frequency ${f.toFixed(2)} Hz`);
  // Residual after removing the best-fitting sine: below −80 dB of the tone.
  let re = 0, im = 0;
  for (let i = 0; i < seg.length; i++) { const a = (2 * Math.PI * f * i) / sr; re += seg[i] * Math.cos(a); im += seg[i] * Math.sin(a); }
  re *= 2 / seg.length; im *= 2 / seg.length;
  let e = 0, s = 0;
  for (let i = 0; i < seg.length; i++) { const a = (2 * Math.PI * f * i) / sr; const fit = re * Math.cos(a) + im * Math.sin(a); e += (seg[i] - fit) ** 2; s += fit * fit; }
  assert.ok(10 * Math.log10(e / s) < -80, `residual ${(10 * Math.log10(e / s)).toFixed(1)} dB`);
  assert.ok(Math.abs(peakOf(seg) - 0.5) < 0.01, `peak ${peakOf(seg)}`);
});

test('the master limiter keeps peaks under −0.5 dBFS without moving anything in time', async () => {
  // Two loud click tracks overlapping: the sum would reach 1.8.
  const a = clickTrack(120, 30), b = clickTrack(120, 30);
  const ca = clip('a', 120, 30), cb = clip('b', 120, 30);
  cb.transitionBars = 8;
  const { out } = await render([ca, cb], 120, 40, { a, b });
  assert.ok(peakOf(out) <= Math.pow(10, -0.5 / 20) + 1e-4, `peak ${peakOf(out)}`);
  // Single track: clicks where they belong (the limiter's look-ahead is rendered ahead, not added as delay).
  const r1 = await render([clip('a', 120, 30)], 120, 20, { a });
  const first = onsets(r1.out)[0], want = r1.clips[0].start + 0.5 - r1.clips[0].trimStart;
  assert.ok(Math.abs(first - want) < 0.0015, `first click at ${first}, want ${want}`);
});

const loudTrack = (f: number, seconds: number, bpm = 170, offbeat = false) => {
  // A dense, limited track (a loud master).
  const x = new Float32Array(Math.round(seconds * sr)), beat = 60 / bpm;
  for (let i = 0; i < x.length; i++) {
    const t = i / sr, ph = (t + (offbeat ? beat / 2 : 0)) % beat;
    x[i] = Math.tanh((Math.sin(2 * Math.PI * (50 + 150 * Math.exp(-ph * 30)) * ph) * Math.exp(-ph * 4) * 1.2 + ((t * f) % 1 - 0.5) * 0.8) * 2) * 0.98;
  }
  return x;
};
const rmsDb = (x: Float32Array, from: number, to: number) => { let e = 0; const i0 = Math.round(from * sr), i1 = Math.round(to * sr); for (let i = i0; i < i1; i++) e += x[i] * x[i]; return 10 * Math.log10(e / (i1 - i0)); };

test('in a transition each track sounds as drawn: none drops out (the limiter turns the sum down evenly)', async () => {
  // (The incoming kicks fall between the outgoing ones, so how much of the outgoing track is in the mix can be measured.)
  const a = loudTrack(110, 80), b = loudTrack(147, 80, 170, true), silent = new Float32Array(80 * sr);
  const bar = 4 * 60 / 170;
  /** The outgoing track's level in the mix relative to it alone (dB), by projecting the mix onto it. */
  const share = (mix: Float32Array, alone: Float32Array, from: number, to: number) => {
    let xy = 0, xx = 0;
    for (let i = Math.round(from * sr); i < Math.round(to * sr); i++) { xy += mix[i] * alone[i]; xx += alone[i] * alone[i]; }
    return 20 * Math.log10(xy / xx);
  };
  const full = () => [pt(0, 1), pt(1, 1)];
  const cases = {
    // Both faders left up.
    flat: { inVolume: full(), outVolume: full() },
    // The user's mix (hff.djaw): the incoming one at full from the start, the outgoing one held up and faded late.
    lateFade: { inVolume: full(), outVolume: [pt(0, 1, -1), pt(1, 0)] },
  };
  for (const [name, l] of Object.entries(cases)) {
    const ca = clip('a', 170, 80, 0), cb = clip('b', 170, 80, 0);
    ca.mixOutBar = 40; cb.transitionBars = 16; cb.transition = 'custom';
    cb.lanes = { inLow: full(), outLow: full(), inMid: full(), outMid: full(), inHigh: full(), outHigh: full(), ...l };
    const mix = await render([ca, cb], 170, 110, { a, b });
    const alone = await render([ca, cb], 170, 110, { a, b: silent });
    const t0 = mix.clips[1].start;
    const d: number[] = [];
    for (let k = 1; k < 13; k++) d.push(share(mix.out, alone.out, t0 + k * bar, t0 + (k + 1) * bar));
    const lo = Math.min(...d), hi = Math.max(...d);
    assert.ok(lo > -9 && hi - lo < 3, `${name}: the outgoing track in the mix, bar by bar (dB against it alone): ${d.map(x => x.toFixed(1)).join(' ')}`);
    assert.ok(peakOf(mix.out) <= Math.pow(10, -0.5 / 20) + 1e-4, `peak ${peakOf(mix.out)}`);
  }
});

test('kick peaks over the top are rounded off, not answered by turning the whole mix down', async () => {
  // Two beat-matched loud tracks overlapping: a body at about −8 dBFS RMS with a short peak at ~+3 dBFS on every
  // kick (170 BPM). A limiter alone held the whole mix down after every kick (−3…4 dB of level); the soft clipper in
  // front of it takes the short peaks and leaves the level.
  const { Limiter } = await import('../src/core/render/limiter');
  const n = 20 * sr, L = new Float32Array(n), beat = Math.round(sr * 60 / 170);
  let seed = 9;
  for (let i = 0; i < n; i++) {
    seed = (seed * 1103515245 + 12345) >>> 0;
    const ph = i % beat;
    L[i] = ((seed / 2 ** 32) * 2 - 1) * 0.4 + (ph < 6000 ? Math.tanh(4 * Math.sin(2 * Math.PI * 55 * ph / sr)) * 1.3 * Math.exp(-ph / 3000) : 0);
  }
  const level = (x: Float32Array) => rmsDb(x, 2, 19);
  const lim = new Limiter(sr), out = L.slice(), R = L.slice();
  for (let p = 0; p < n; p += 512) lim.process(out.subarray(p, p + 512), R.subarray(p, p + 512), Math.min(512, n - p));
  const loss = level(L) - level(out);
  assert.ok(loss < 1, `the level fell by ${loss.toFixed(2)} dB`);
  assert.ok(peakOf(out) <= Math.pow(10, -0.5 / 20) + 1e-4, `peak ${peakOf(out)}`);
});

test('a loud track keeps its loudness when its speed changes (the stretch does not make it peak and get turned down)', async () => {
  const a = loudTrack(110, 60, 172);
  const level = async (master: number) => {
    const c = clip('a', 172, 60, 0);
    const { out } = await render([c], master, 40, { a });
    return rmsDb(out, 10, 35);
  };
  const same = await level(172), faster = await level(200), slower = await level(150);
  assert.ok(faster > same - 1.2 && slower > same - 1.2, `at its own speed ${same.toFixed(1)} dB, faster ${faster.toFixed(1)}, slower ${slower.toFixed(1)}`);
});

test('a fader step drawn in the transition editor is heard at that moment (also with a tempo change, and with the mix-in before the audio)', async () => {
  // A steady tone for each track; the outgoing fader drops from full to nothing at x = 0.5 (two points there).
  const tone = (f: number, seconds: number) => { const x = new Float32Array(seconds * sr); for (let i = 0; i < x.length; i++) x[i] = 0.3 * Math.sin(2 * Math.PI * f * i / sr); return x; };
  const a = tone(330, 90), silent = new Float32Array(90 * sr);
  const cases: { name: string; tempo: number | null; mixIn: number }[] = [
    { name: 'plain', tempo: null, mixIn: 0 },
    { name: 'tempo change at the transition', tempo: 186, mixIn: 0 },
    { name: 'mix-in two bars before the audio', tempo: null, mixIn: -2 },
  ];
  for (const k of cases) {
    const ca = clip('a', 170, 90, 0), cb = clip('b', 170, 90, 0);
    ca.mixOutBar = 40; cb.transitionBars = 8; cb.transition = 'custom'; cb.mixInBar = k.mixIn;
    if (k.tempo) { cb.tempo = k.tempo; cb.tempoBars = 0; }
    const full = () => [pt(0, 1), pt(1, 1)];
    cb.lanes = { outVolume: [pt(0, 1), pt(0.5, 1), pt(0.5, 0), pt(1, 0)], inVolume: full(), outLow: full(), outMid: full(), outHigh: full(), inLow: full(), inMid: full(), inHigh: full() };
    const { out, clips, tempo } = await render([ca, cb], 170, 85, { a, b: silent });
    const ts = transitionStart(clips[1], 170), len = Math.min(clipEnd(clips[0], 170), clipEnd(clips[1], 170)) - ts;
    const expected = tempo.real(ts + 0.5 * len);
    // Where the tone falls below half its level (10 ms windows).
    const w = Math.round(sr * 0.01);
    let at = -1;
    for (let i = Math.round((expected - 1) * sr); i + w < out.length; i += w / 2) {
      let e = 0; for (let j = 0; j < w; j++) e += out[i + j] * out[i + j];
      if (Math.sqrt(e / w) < 0.3 / Math.SQRT2 / 2) { at = (i + w / 2) / sr; break; }
    }
    assert.ok(at > 0 && Math.abs(at - expected) < 0.03, `${k.name}: the fader step was heard at ${at.toFixed(3)} s, drawn at ${expected.toFixed(3)} s`);
  }
});
