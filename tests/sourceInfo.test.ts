// The export sheet's recommended format: what the tracks' files are (src/renderer/services/sourceInfo.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { recommend, sourceInfo } from '../src/renderer/services/sourceInfo';

let ffmpeg = false;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); ffmpeg = true; } catch { /* not installed */ }
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'djaw-src-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

function wav(file: string, sr: number, bits: 16 | 24, seconds = 2) {
  const n = sr * seconds, bps = bits / 8, b = Buffer.alloc(44 + n * 2 * bps);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2 * bps, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2 * bps, 28); b.writeUInt16LE(2 * bps, 32);
  b.writeUInt16LE(bits, 34); b.write('data', 36); b.writeUInt32LE(n * 2 * bps, 40);
  for (let i = 0; i < n; i++) { const v = Math.round(Math.sin(i / 20) * 0.3 * (bits === 16 ? 32767 : 8388607)); for (let c = 0; c < 2; c++) { const o = 44 + (i * 2 + c) * bps; if (bits === 16) b.writeInt16LE(v, o); else b.writeIntLE(v, o, 3); } }
  fs.writeFileSync(file, b);
}

test('WAV: lossless, its rate and depth', () => {
  const f = path.join(dir, 'a.wav'); wav(f, 48000, 24);
  assert.deepEqual(sourceInfo(f, 2), { lossless: true, codec: 'WAV', sampleRate: 48000, bitDepth: 24, kbps: null });
});

test('compressed files: codec, rate and bit rate', { skip: !ffmpeg && 'ffmpeg not installed' }, () => {
  const src = path.join(dir, 'src.wav'); wav(src, 44100, 16, 6);
  const mp3 = path.join(dir, 'a.mp3'), m4a = path.join(dir, 'a.m4a'), flac = path.join(dir, 'a.flac');
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c:a', 'libmp3lame', '-b:a', '320k', mp3]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, '-c:a', 'aac', '-b:a', '128k', m4a]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-i', src, flac]);
  const a = sourceInfo(mp3, 6)!, b = sourceInfo(m4a, 6)!, c = sourceInfo(flac, 6)!;
  assert.equal(a.codec, 'MP3'); assert.equal(a.sampleRate, 44100); assert.ok(a.kbps! > 280 && a.kbps! < 340, String(a.kbps));
  assert.equal(b.codec, 'AAC'); assert.equal(b.sampleRate, 44100); assert.ok(b.kbps! > 90 && b.kbps! < 170, String(b.kbps));
  assert.deepEqual([c.lossless, c.codec, c.sampleRate, c.bitDepth], [true, 'FLAC', 44100, 16]);
});

test('the recommendation keeps what the tracks have', () => {
  const mp3 = (kbps: number, sr = 44100) => ({ lossless: false, codec: 'MP3', sampleRate: sr, bitDepth: null, kbps });
  const wavInfo = { lossless: true, codec: 'WAV', sampleRate: 48000, bitDepth: 24, kbps: null };
  assert.deepEqual([recommend([mp3(320), mp3(318)])!.format, recommend([mp3(320)])!.sampleRate, recommend([mp3(320)])!.reason], ['wav24', 44100, 'highLossy']);
  assert.equal(recommend([mp3(128), mp3(192)])!.format, 'aac256');
  assert.deepEqual([recommend([wavInfo, wavInfo, mp3(128)])!.format, recommend([wavInfo, wavInfo, mp3(128)])!.sampleRate], ['wav24', 48000]);
  assert.equal(recommend([mp3(319), mp3(321), mp3(320)])!.sources, 'MP3 320 kbps × 3');
  assert.equal(recommend([]), null);
});
