// What the transition editor shows is what plays: for every built-in style (and shape), the lanes the editor draws
// (effectiveLanes → Lanes.valueOf) give the same values as the curves the engine uses (Automation.incoming/outgoing).
import test from 'node:test';
import assert from 'node:assert/strict';
import { Automation } from '../src/core/automation';
import { Clip, Lanes, Shape, effectiveLanes, newClip, transitionStyles } from '../src/core/models';

const fields = ['volume', 'lowKill', 'midKill', 'highKill', 'echo', 'filter', 'fxEcho', 'fxReverb', 'vocal', 'instrumental'] as const;

function clipWith(style: Clip['transition'], shape: ReturnType<typeof Shape.defaults> | null): Clip {
  const c = newClip({ url: 'x', title: 'x', artist: '', duration: 200, bpm: 170, firstBeat: 0, trimEnd: 200 });
  c.transition = style;
  if (shape) c.shape = shape;
  return c;
}

test('every style: the editor lanes and the engine curves agree', () => {
  const worst: string[] = [];
  for (const style of transitionStyles.filter(s => s !== 'custom')) {
    // The style's own shape, and shapes moved about (as the shape sliders do).
    const shapes = [Shape.defaults(style)];
    let seed = 5;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 2 ** 32; };
    for (let k = 0; k < 12; k++) {
      const sh = JSON.parse(JSON.stringify(Shape.defaults(style)));
      sh.inRise = 0.05 + rnd() * 0.9; sh.outFadeStart = rnd() * 0.9;
      for (const b of [sh.low, sh.mid, sh.high]) { b.point = 0.1 + rnd() * 0.8; b.ramp = rnd() < 0.3 ? 0 : rnd() * 0.4; }
      shapes.push(sh);
    }
    for (const sh of shapes) {
      const c = clipWith(style, sh);
      const lanes = effectiveLanes(c);
      const custom = { ...c, transition: 'custom' as const, lanes };
      for (const incoming of [true, false]) {
        let max = 0, at = '';
        for (let k = 0; k <= 400; k++) {
          const x = k / 400;
          const a = incoming ? Automation.incomingCurve(c, x) : Automation.outgoingCurve(c, x);
          const b = incoming ? Automation.incomingCurve(custom, x) : Automation.outgoingCurve(custom, x);
          for (const f of fields) {
            const d = Math.abs((a as any)[f] - (b as any)[f]);
            if (d > max) { max = d; at = `${f} at x=${x.toFixed(3)}: engine ${(a as any)[f].toFixed(3)}, editor ${(b as any)[f].toFixed(3)}`; }
          }
        }
        if (max > 0.04) worst.push(`${style} ${incoming ? 'in' : 'out'}: ${max.toFixed(3)} (${at})`);
      }
    }
  }
  assert.deepEqual(worst, []);
});
