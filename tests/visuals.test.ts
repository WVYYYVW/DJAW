// The two colours of a track's visuals: taken from the artwork, but always far enough apart to stand out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { trackColours } from '../src/core/visuals';

const away = (a: number, b: number) => { const d = Math.abs(a - b) % 1; return Math.min(d, 1 - d); };

test('track colours: the artwork’s colours, with contrast between the two', () => {
  // Two distinct colours on the cover (pink and yellow): both kept.
  let [h1, h2, s] = trackColours({ hue: 0.6, palette: [{ h: 0.92, s: 0.8, v: 0.9 }, { h: 0.15, s: 0.9, v: 1 }] });
  assert.equal(h1, 0.92); assert.equal(h2, 0.15); assert.equal(s, 1);
  // One colour only (a red cover): the second is far round the wheel.
  [h1, h2] = trackColours({ hue: 0.6, palette: [{ h: 0.0, s: 0.8, v: 0.8 }] });
  assert.equal(h1, 0); assert.ok(away(h1, h2) >= 0.35, `one colour: ${h2}`);
  // Two close colours (red and orange): the second is replaced, on the orange side.
  [h1, h2] = trackColours({ hue: 0.6, palette: [{ h: 0.98, s: 0.8, v: 0.8 }, { h: 0.06, s: 0.8, v: 0.8 }] });
  assert.ok(away(h1, h2) >= 0.35 && ((h2 - h1 + 1.5) % 1) - 0.5 > 0, `close colours: ${h1} ${h2}`);
  // A muted cover stays vivid enough; a grey one uses the track's colour.
  [, , s] = trackColours({ hue: 0.6, palette: [{ h: 0.3, s: 0.25, v: 0.6 }] });
  assert.ok(s >= 0.8, `muted: ${s}`);
  [h1, h2] = trackColours({ hue: 0.6, palette: [{ h: 0.3, s: 0.06, v: 0.7 }] });
  assert.equal(h1, 0.6); assert.ok(away(h1, h2) >= 0.35);
});
