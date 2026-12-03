// What the tracks' own files are (lossless or compressed, sample rate, bit depth or bit rate), read from their headers,
// for the export sheet's recommended format.
import fs from 'node:fs';
import path from 'node:path';

export interface SourceInfo {
  lossless: boolean;
  /** e.g. "MP3", "WAV", "FLAC". */
  codec: string;
  sampleRate: number | null;
  bitDepth: number | null;
  /** Average bit rate of a compressed file (kbps). */
  kbps: number | null;
}

const cache = new Map<string, SourceInfo | null>();

/** The file's format (null: unreadable). `duration` (seconds) gives a compressed file's average bit rate. */
export function sourceInfo(file: string, duration: number): SourceInfo | null {
  const key = `${file}|${Math.round(duration)}`;
  if (cache.has(key)) return cache.get(key)!;
  let info: SourceInfo | null = null;
  try { info = read(file, duration); } catch { info = null; }
  cache.set(key, info);
  return info;
}

function read(file: string, duration: number): SourceInfo | null {
  const size = fs.statSync(file).size;
  const fd = fs.openSync(file, 'r');
  try {
    const head = Buffer.alloc(Math.min(size, 256 * 1024));
    fs.readSync(fd, head, 0, head.length, 0);
    const kbps = (bytes: number) => duration > 1 ? Math.round(bytes * 8 / duration / 1000) : null;
    const tag = head.toString('latin1', 0, 4), form = head.toString('latin1', 8, 12);
    if (tag === 'RIFF' && form === 'WAVE') {
      const fmt = chunk(head, 12, 'fmt ', 'le');
      if (fmt < 0) return { lossless: true, codec: 'WAV', sampleRate: null, bitDepth: null, kbps: null };
      const format = head.readUInt16LE(fmt);
      return { lossless: format === 1 || format === 3 || format === 0xfffe, codec: 'WAV', sampleRate: head.readUInt32LE(fmt + 4), bitDepth: head.readUInt16LE(fmt + 14), kbps: null };
    }
    if (tag === 'FORM' && (form === 'AIFF' || form === 'AIFC')) {
      const comm = chunk(head, 12, 'COMM', 'be');
      return { lossless: true, codec: 'AIFF', sampleRate: comm >= 0 ? extended(head, comm + 8) : null, bitDepth: comm >= 0 ? head.readUInt16BE(comm + 6) : null, kbps: null };
    }
    if (tag === 'fLaC') {
      // STREAMINFO: 20 bits of sample rate, then channels, then bits per sample.
      const p = 8;
      const sr = (head[p + 10] << 12) | (head[p + 11] << 4) | (head[p + 12] >> 4);
      const bits = (((head[p + 12] & 1) << 4) | (head[p + 13] >> 4)) + 1;
      return { lossless: true, codec: 'FLAC', sampleRate: sr || null, bitDepth: bits, kbps: null };
    }
    if (tag === 'OggS') {
      const opus = head.indexOf('OpusHead', 0, 'latin1') >= 0;
      return { lossless: false, codec: opus ? 'Opus' : 'Ogg Vorbis', sampleRate: opus ? 48000 : vorbisRate(head), bitDepth: null, kbps: kbps(size) };
    }
    if (head.toString('latin1', 4, 8) === 'ftyp') {
      const alac = head.indexOf('alac', 0, 'latin1') >= 0 || tail(fd, size).indexOf('alac', 0, 'latin1') >= 0;
      return { lossless: alac, codec: alac ? 'ALAC' : 'AAC', sampleRate: mp4Rate(head) ?? mp4Rate(tail(fd, size)), bitDepth: null, kbps: alac ? null : kbps(size) };
    }
    // MP3 (after an ID3 tag, if any): the first frame header gives the sample rate.
    let p = 0;
    if (tag.startsWith('ID3')) p = 10 + ((head[6] & 0x7f) << 21 | (head[7] & 0x7f) << 14 | (head[8] & 0x7f) << 7 | (head[9] & 0x7f));
    for (let i = p; i < head.length - 4; i++) {
      if (head[i] !== 0xff || (head[i + 1] & 0xe0) !== 0xe0) continue;
      const version = (head[i + 1] >> 3) & 3, layer = (head[i + 1] >> 1) & 3, rateIdx = (head[i + 2] >> 2) & 3;
      if (version === 1 || layer === 0 || rateIdx === 3) continue;
      const base = [44100, 48000, 32000][rateIdx];
      const sr = version === 3 ? base : version === 2 ? base / 2 : base / 4;
      return { lossless: false, codec: layer === 1 ? 'MP3' : 'MPEG', sampleRate: sr, bitDepth: null, kbps: kbps(size - p) };
    }
    const ext = path.extname(file).slice(1).toUpperCase();
    return ext ? { lossless: false, codec: ext, sampleRate: null, bitDepth: null, kbps: kbps(size) } : null;
  } finally {
    fs.closeSync(fd);
  }
}

/** Offset of the data of the first chunk named `id` (RIFF / IFF chunks), or -1. */
function chunk(b: Buffer, from: number, id: string, endian: 'le' | 'be') {
  let p = from;
  while (p + 8 <= b.length) {
    const size = endian === 'le' ? b.readUInt32LE(p + 4) : b.readUInt32BE(p + 4);
    if (b.toString('latin1', p, p + 4) === id) return p + 8;
    p += 8 + size + (size & 1);
  }
  return -1;
}

/** An 80-bit IEEE extended number (AIFF sample rate). */
function extended(b: Buffer, p: number) {
  const exp = ((b[p] & 0x7f) << 8) | b[p + 1];
  const hi = b.readUInt32BE(p + 2);
  return Math.round(hi * Math.pow(2, exp - 16383 - 31)) || null;
}

function vorbisRate(b: Buffer) {
  const p = b.indexOf('\x01vorbis', 0, 'latin1');
  return p >= 0 ? b.readUInt32LE(p + 12) : null;
}

/** The audio sample rate in an MP4's sample description (mp4a / alac), if it is in these bytes. */
function mp4Rate(b: Buffer) {
  for (const name of ['mp4a', 'alac']) {
    const p = b.indexOf(name, 0, 'latin1');
    // AudioSampleEntry: 6 reserved + 2 index + 8 reserved + 2 channels + 2 size + 4 + 16.16 rate.
    if (p >= 0 && p + 32 <= b.length) { const sr = b.readUInt16BE(p + 4 + 24); if (sr >= 8000) return sr; }
  }
  return null;
}

function tail(fd: number, size: number) {
  const n = Math.min(size, 1024 * 1024), b = Buffer.alloc(n);
  fs.readSync(fd, b, 0, n, size - n);
  return b;
}

export interface Recommendation {
  format: 'wav24' | 'aac256';
  sampleRate: 44100 | 48000;
  /** What the tracks are, briefly (e.g. "MP3 320 kbps × 12, WAV 24 bit × 2 · 44.1 kHz"). */
  sources: string;
  reason: 'lossless' | 'highLossy' | 'lowLossy';
}

/** The export format that keeps what the tracks have, and no more. Null: nothing readable. */
export function recommend(infos: SourceInfo[]): Recommendation | null {
  if (!infos.length) return null;
  // Sample rate: what most of the audio is at (48 kHz when most is 48 kHz or more).
  const rates = infos.map(i => i.sampleRate ?? 44100);
  const high = rates.filter(r => r >= 48000 && r % 44100 !== 0).length;
  const sampleRate: 44100 | 48000 = high > rates.length / 2 ? 48000 : 44100;
  const lossless = infos.filter(i => i.lossless).length;
  const lossy = infos.filter(i => !i.lossless);
  const minKbps = lossy.reduce((m, i) => Math.min(m, i.kbps ?? 320), Infinity);
  // Lossless tracks, or good compressed ones (re-encoding them once more would lose a little): WAV keeps all of it.
  // Only low-rate compressed tracks: WAV would only be bigger; M4A keeps what there is.
  const reason = lossless > 0 ? 'lossless' : minKbps >= 224 ? 'highLossy' : 'lowLossy';
  const groups = new Map<string, number>();
  for (const i of infos) {
    const k = i.lossless ? `${i.codec}${i.bitDepth ? ` ${i.bitDepth} bit` : ''}` : `${i.codec}${i.kbps ? ` ${roundKbps(i.kbps)} kbps` : ''}`;
    groups.set(k, (groups.get(k) ?? 0) + 1);
  }
  const sources = [...groups].sort((a, b) => b[1] - a[1]).map(([k, n]) => `${k} × ${n}`).join(', ');
  return { format: reason === 'lowLossy' ? 'aac256' : 'wav24', sampleRate, sources, reason };
}

/** Average bit rates to the usual steps (a 320 kbps MP3 measures 318…322). */
function roundKbps(k: number) {
  const steps = [96, 128, 160, 192, 224, 256, 320];
  const near = steps.reduce((a, b) => Math.abs(b - k) < Math.abs(a - k) ? b : a);
  return Math.abs(near - k) <= near * 0.06 ? near : Math.round(k);
}
