import test from 'node:test';
import assert from 'node:assert/strict';
import { readProject } from '../src/core/project';
import { layout } from '../src/core/layout';
import { TempoMap } from '../src/core/tempo';
import { clipEnd } from '../src/core/models';
import { fixture } from './fixtures';

const hf = fixture('hyperflip.djaw');

test('layout reproduces the Mac placement of hyperflip.djaw', { skip: !hf }, () => {
  const { file } = readProject(hf!);
  const { clips, gridOffset } = layout(file.clips, file.masterBPM, file.gridOffset);
  for (const [i, c] of clips.entries()) {
    const m = file.clips[i];
    assert.ok(Math.abs(c.start - m.start) < 1e-6, `start ${i}: ${c.start} vs ${m.start}`);
    assert.ok(Math.abs(c.trimStart - m.trimStart) < 1e-6, `trimStart ${i}`);
    assert.ok(Math.abs(c.trimEnd - m.trimEnd) < 1e-6, `trimEnd ${i}: ${c.trimEnd} vs ${m.trimEnd}`);
  }
  assert.ok(Math.abs(gridOffset - file.gridOffset) < 1e-6, `gridOffset ${gridOffset} vs ${file.gridOffset}`);
  const map = TempoMap.build(clips, file.masterBPM);
  const end = Math.max(...clips.map(c => clipEnd(c, file.masterBPM)));
  console.log('mix', end.toFixed(2), 's reference,', map.real(end).toFixed(2), 's real; tempo points', map.points.length);
});

test('a transition whose mix-in bar is before the audio still counts from that bar (lanes on the bars)', async () => {
  const { newClip, resetToWholeTrack, transitionStart, timelineTimeOfBar, pt, Lanes, Shape } = await import('../src/core/models');
  const { Automation } = await import('../src/core/automation');
  const mk = (url: string, bpm: number, firstBeat: number) => { const c = newClip({ url, title: url, artist: '', duration: 120, bpm, firstBeat, trimEnd: 120 }); resetToWholeTrack(c); return c; };
  const a = mk('a', 128, 0.5), b = mk('b', 128, 0.5);
  a.mixOutBar = 32;
  b.mixInBar = -1;               // one bar before its first beat: there is only 0.5 s of audio before bar 0
  b.transitionBars = 8;
  b.transition = 'custom';
  b.lanes = { ...Lanes.sampled('crossfade', Shape.defaults('crossfade')), inVolume: [pt(0, 0), pt(0.4999, 0), pt(0.5, 1), pt(1, 1)] };
  const { clips } = layout([a, b], 128, 0);
  const bar = 240 / 128;
  const ts = transitionStart(clips[1], 128);
  // The track's audio starts after the bar, but the transition counts from it: where the previous track's mix-out is.
  assert.ok(clips[1].start > ts + 0.5, `audio starts later: ${clips[1].start} vs ${ts}`);
  assert.ok(Math.abs(ts - timelineTimeOfBar(clips[0], 32, 128)) < 1e-6, `from the mix-out bar: ${ts}`);
  // The lane's step halfway (4 bars in) is heard exactly on that bar line.
  const at = (t: number) => Automation.state(clips, 1, t, 128).volume;
  assert.ok(at(ts + 4 * bar - 0.01) < 0.01 && at(ts + 4 * bar + 0.01) > 0.9, `step on bar 5: ${at(ts + 4 * bar - 0.01)} ${at(ts + 4 * bar + 0.01)}`);
  // The transition is 8 bars long, as set.
  assert.ok(Math.abs((clipEnd(clips[0], 128) - ts) / bar - 8) < 0.01);
});
