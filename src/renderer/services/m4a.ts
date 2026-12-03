// M4A (AAC) with the computer's own encoder. Electron's WebCodecs has no AAC encoder (on the Mac and on Windows its
// check said "not supported", or never answered at 48 kHz, so M4A could not be chosen or the export waited forever),
// so the mix is written as a WAV first and then converted:
//   · the Mac: `afconvert` (part of macOS; Apple's AAC encoder, 256 kbps);
//   · Windows: Media Foundation through Windows.Media.Transcoding (part of Windows 10 / 11; Microsoft's AAC encoder,
//     whose highest rate is 192 kbps). Windows "N" editions without the Media Feature Pack have none.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface M4AEncoder { name: 'afconvert' | 'mediafoundation'; kbps: number }

let probed: Promise<M4AEncoder | null> | null = null;

/** The encoder this computer has (checked once; null: none). */
export function m4aEncoder(): Promise<M4AEncoder | null> {
  if (!probed) probed = probe().catch(() => null);
  return probed;
}

async function probe(): Promise<M4AEncoder | null> {
  if (process.platform === 'darwin') return fs.existsSync('/usr/bin/afconvert') ? { name: 'afconvert', kbps: 256 } : null;
  if (process.platform === 'win32') {
    // Whether Media Foundation can write AAC here (it cannot on "N" editions and servers): convert a short silence.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'djaw-m4a-'));
    try {
      const src = path.join(dir, 'probe.wav'), dest = path.join(dir, 'probe.m4a');
      fs.writeFileSync(src, silentWav(44100, 0.3));
      const r = await windowsConvert(src, dest, 44100, 60_000);
      return r.ok && fs.existsSync(dest) && fs.statSync(dest).size > 0 ? { name: 'mediafoundation', kbps: 192 } : null;
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
  return null;
}

/** Converts a WAV to M4A (AAC). Rejects with the encoder's message when it fails. */
export async function wavToM4A(src: string, dest: string, sampleRate: number): Promise<void> {
  const enc = await m4aEncoder();
  if (!enc) throw new Error('no AAC encoder');
  try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
  if (enc.name === 'afconvert') {
    const r = await run('/usr/bin/afconvert', ['-f', 'm4af', '-d', `aac@${sampleRate}`, '-b', String(enc.kbps * 1000), '-q', '127', '-s', '0', src, dest], 30 * 60_000);
    if (!r.ok || !fs.existsSync(dest)) throw new Error(`afconvert: ${r.err.trim() || r.out.trim() || 'failed'}`);
    return;
  }
  const r = await windowsConvert(src, dest, sampleRate, 30 * 60_000);
  if (!r.ok || !fs.existsSync(dest)) throw new Error(`Media Foundation: ${(r.err || r.out).trim().split(/\r?\n/).slice(-3).join(' ') || 'failed'}`);
}

function windowsConvert(src: string, dest: string, sampleRate: number, timeout: number) {
  return powershell(`
    ${WINRT}
    $src = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:DJAW_SRC)) ([Windows.Storage.StorageFile])
    $dir = Await ([Windows.Storage.StorageFolder]::GetFolderFromPathAsync($env:DJAW_DIR)) ([Windows.Storage.StorageFolder])
    $dst = Await ($dir.CreateFileAsync($env:DJAW_NAME, [Windows.Storage.CreationCollisionOption]::ReplaceExisting)) ([Windows.Storage.StorageFile])
    $profile = [Windows.Media.MediaProperties.MediaEncodingProfile]::CreateM4a([Windows.Media.MediaProperties.AudioEncodingQuality]::High)
    $profile.Audio.Bitrate = [uint32]192000
    $profile.Audio.SampleRate = [uint32]$env:DJAW_RATE
    $profile.Audio.ChannelCount = [uint32]2
    $tr = New-Object Windows.Media.Transcoding.MediaTranscoder
    $prep = Await ($tr.PrepareFileTranscodeAsync($src, $dst, $profile)) ([Windows.Media.Transcoding.PrepareTranscodeResult])
    if (-not $prep.CanTranscode) { [Console]::Error.WriteLine("cannot transcode: " + $prep.FailureReason); exit 2 }
    AwaitProgress ($prep.TranscodeAsync())
    'done'`, { DJAW_SRC: src, DJAW_DIR: path.dirname(dest), DJAW_NAME: path.basename(dest), DJAW_RATE: String(sampleRate) }, timeout);
}

/** A short silent 16-bit stereo WAV. */
function silentWav(sr: number, seconds: number) {
  const n = Math.round(sr * seconds), b = Buffer.alloc(44 + n * 4);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 4, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20); b.writeUInt16LE(2, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 4, 28); b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 4, 40);
  return b;
}

// PowerShell helpers for WinRT's asynchronous calls (as .NET tasks).
const WINRT = `
  $ErrorActionPreference = 'Stop'
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $m = [System.WindowsRuntimeSystemExtensions].GetMethods()
  $asTask = $m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1' } | Select-Object -First 1
  $asTaskProgress = $m | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncActionWithProgress\`1' } | Select-Object -First 1
  function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }
  function AwaitProgress($op) { $t = $asTaskProgress.MakeGenericMethod([double]).Invoke($null, @($op)); $t.Wait(-1) | Out-Null }
  [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Storage.StorageFolder, Windows.Storage, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.Transcoding.MediaTranscoder, Windows.Media.Transcoding, ContentType = WindowsRuntime] | Out-Null
  [Windows.Media.MediaProperties.MediaEncodingProfile, Windows.Media.MediaProperties, ContentType = WindowsRuntime] | Out-Null
`;

function powershell(script: string, env: Record<string, string>, timeout: number) {
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], timeout, env);
}

function run(cmd: string, args: string[], timeout: number, env: Record<string, string> = {}) {
  return new Promise<{ ok: boolean; out: string; err: string }>(resolve => {
    let out = '', err = '', done = false;
    const p = spawn(cmd, args, { env: { ...process.env, ...env }, windowsHide: true });
    const timer = setTimeout(() => { if (!done) { done = true; p.kill(); resolve({ ok: false, out, err: err + ' (timed out)' }); } }, timeout);
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    p.on('error', e => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, out, err: String(e) }); } });
    p.on('close', code => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: code === 0, out, err }); } });
  });
}
