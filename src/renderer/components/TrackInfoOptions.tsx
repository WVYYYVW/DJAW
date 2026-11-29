// How the video visuals show each track's name: on or off, the format, how long it stays up, and the small caption
// afterwards. The same settings in the video export sheet and the live preview window.
import React, { useEffect, useRef } from 'react';
import { L } from '../../core/i18n';
import { TrackInfoAt, TrackInfoAts, TrackInfoDurations, TrackInfoStyle, TrackInfoStyles, trackInfoAts, trackInfoDurations, trackInfoStyles } from '../../core/visuals';
import { Clip } from '../../core/models';
import { Fmt, clipColor } from '../format';
import { useSize, useStore } from '../hooks';
import { barLabel } from '../../core/models';

export function TrackInfoOptions({ compact }: { compact?: boolean }) {
  const s = useStore();
  const set = s.visualInfo, off = !s.visualShowInfo;
  const update = (p: Partial<typeof set>) => { s.visualInfo = { ...set, ...p }; s.saveSettings(); s.changed(); };
  const durations = trackInfoDurations.includes(set.seconds) ? trackInfoDurations : [...trackInfoDurations, set.seconds].sort((a, b) => (a || 1e9) - (b || 1e9));
  const toggle = <label className={compact ? undefined : 'check'}>
    <input type="checkbox" checked={s.visualShowInfo} onChange={() => { s.visualShowInfo = !s.visualShowInfo; s.changed(); }} />
    {compact ? L('曲名カード', 'Track cards') : L('曲が変わるたびにジャケット・曲名・アーティストを表示', 'Show artwork, title and artist when each track starts')}
  </label>;
  const style = <select className="track-info-style" value={set.style} disabled={off} title={L('曲名の表示形式', 'How the track name is shown')}
    onChange={e => update({ style: e.target.value as TrackInfoStyle })} style={compact ? { maxWidth: 260 } : undefined}>
    {trackInfoStyles.map(v => <option key={v} value={v}>{TrackInfoStyles.title(v)}</option>)}
  </select>;
  const seconds = <select className="track-info-seconds" value={set.seconds} disabled={off || set.style === 'caption'} title={L('表示する長さ', 'How long it stays up')}
    onChange={e => update({ seconds: Number(e.target.value) })}>
    {durations.map(d => <option key={d} value={d}>{TrackInfoDurations.title(d)}</option>)}
  </select>;
  const at = <select className="track-info-at" value={set.at ?? 'switch'} disabled={off} title={L('曲名カードが出るタイミング（全体。曲ごとの設定は「曲」タブ・「つなぎ」タブで）', 'When the card comes in, for all tracks (each track can have its own in the Track or Transition tab)')}
    onChange={e => update({ at: e.target.value as TrackInfoAt })}>
    {trackInfoAts.map(a => <option key={a} value={a}>{TrackInfoAts.title(a)}</option>)}
  </select>;
  const caption = <label className={compact ? undefined : 'check'} title={L('カードが消えた後、曲名を画面の隅に小さく残す', 'After the card goes, keep the name small in the corner')}>
    <input type="checkbox" checked={set.caption} disabled={off || set.style === 'caption'} onChange={() => update({ caption: !set.caption })} />
    {L('後に小さく残す', 'Keep a small caption')}
  </label>;
  if (compact) return <>{toggle}{style}{at}{seconds}{caption}</>;
  return <>
    {toggle}
    <div className="form-row"><span className="form-label">{L('曲名の表示', 'Track names')}</span>{style}{' '}{seconds}</div>
    <div className="form-row"><span className="form-label">{L('出るタイミング', 'Comes in at')}</span>{at}</div>
    <div className="form-row"><span className="form-label" />{caption}</div>
  </>;
}

/** A track's name card in the video: where it comes in (as set for all, or its own choice), moved by beats or bars. */
export function TrackCardTiming({ clip }: { clip: Clip }) {
  const s = useStore();
  const off = clip.infoOffsetBeats ?? 0;
  const k = s.playableClips().findIndex(c => c.id === clip.id);
  const times = s.cardTiming(clip.id);
  const at = times ? s.tempoMap.real(times.card) : null;
  const global = s.visualInfo.at ?? 'switch';
  const first = k === 0;
  const move = (d: number) => s.setInfoOffset(clip.id, off + d);
  const label = off === 0 ? L('ずらさない', 'Not moved') : Math.abs(off) % 4 === 0
    ? L(`${off > 0 ? '+' : '−'}${Math.abs(off) / 4}小節`, `${off > 0 ? '+' : '−'}${Math.abs(off) / 4} bar${Math.abs(off) === 4 ? '' : 's'}`)
    : L(`${off > 0 ? '+' : '−'}${Math.abs(off)}拍`, `${off > 0 ? '+' : '−'}${Math.abs(off)} beat${Math.abs(off) === 1 ? '' : 's'}`);
  return <>
    <CardTimingStrip clip={clip} />
    {!s.visualShowInfo && <div className="caption">{L('曲名カードは今オフです（書き出し画面・映像プレビューでオンにできます）', 'Name cards are off now (turn them on in the export sheet or the visuals preview)')}</div>}
    <div className="form-row">
      <span className="form-label">{L('出るタイミング', 'Comes in at')}</span>
      <select className="track-card-at" value={clip.infoAt ?? ''} disabled={first} onChange={e => s.setInfoAt(clip.id, (e.target.value || null) as TrackInfoAt | null)}
        title={first ? L('1曲目は曲の頭に出ます', 'The first track’s card comes in at its start') : undefined}>
        <option value="">{L(`全体の設定（${TrackInfoAts.title(global)}）`, `As set for all (${TrackInfoAts.title(global)})`)}</option>
        {trackInfoAts.map(a => <option key={a} value={a}>{TrackInfoAts.title(a)}</option>)}
      </select>
    </div>
    <div className="form-row">
      <span className="form-label">{L('ずらす', 'Move')}</span>
      <span className="stepbtns">
        <button title={L('1小節早く', '1 bar earlier')} onClick={() => move(-4)}>«</button>
        <button title={L('1拍早く', '1 beat earlier')} onClick={() => move(-1)}>‹</button>
        <button title={L('1拍遅く', '1 beat later')} onClick={() => move(1)}>›</button>
        <button title={L('1小節遅く', '1 bar later')} onClick={() => move(4)}>»</button>
      </span>
      <span className="mono track-card-offset">{label}</span>
      {(off !== 0 || clip.infoAt) && <button className="btn small" onClick={() => { s.setInfoOffset(clip.id, 0); s.setInfoAt(clip.id, null); }}>{L('戻す', 'Reset')}</button>}
    </div>
    {at != null && <div className="form-row"><span className="form-label" />
      <span className="caption">{L(`ミックスの ${Fmt.time(at)} に出ます`, `Comes in at ${Fmt.time(at)} in the mix`)}</span>
      <button className="btn small" title={L('カードが出る少し前から再生', 'Play from just before the card')} onClick={() => { s.seek(Math.max(0, s.tempoMap.referenceAtReal(Math.max(0, at - 2)))); void s.play(); }}>▶ {L('ここから試聴', 'Play from here')}</button>
    </div>}
  </>;
}

/**
 * The name card's place, shown on the stretch of the mix around the transition into the track (the transition shaded,
 * its start, switch and end marked, bars numbered as in the track) — drag the card along it (it snaps to beats; Alt:
 * quarter beats), double-click to put it back where the setting says.
 */
function CardTimingStrip({ clip }: { clip: Clip }) {
  const s = useStore();
  const [sizeRef, size] = useSize<HTMLDivElement>();
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const t = s.cardTiming(clip.id);
  const k = s.playableClips().findIndex(c => c.id === clip.id);
  const prev = k > 0 ? s.playableClips()[k - 1] : null;
  const bar = s.barLength, beat = bar / 4;
  const from = t ? Math.max(0, t.start - 2 * bar) : 0;
  const to = t ? Math.min(t.trackEnd, Math.max(t.end, t.switchAt, t.card) + 8 * bar) : 1;
  const W = Math.max(1, size.width), H = 70;
  const x = (time: number) => (time - from) / Math.max(1e-6, to - from) * W;
  const timeAt = (px: number) => from + px / W * (to - from);
  // How long the card stays (in mix time), for the bar drawn after it.
  const shownFor = (() => {
    if (!t) return 0;
    const set = s.visualInfo;
    if (set.style === 'caption') return 0;
    const real = s.tempoMap.real(t.card);
    return set.seconds > 0 ? s.tempoMap.referenceAtReal(real + set.seconds) - t.card : to - t.card;
  })();
  useEffect(() => {
    const c = canvas.current;
    if (!c || !t) return;
    const dpr = window.devicePixelRatio || 1;
    c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
    const g = c.getContext('2d')!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    g.fillStyle = 'rgba(255,255,255,0.04)'; g.fillRect(0, 0, W, H);
    // The transition into the track.
    if (t.end > t.start) {
      const grad = g.createLinearGradient(x(t.start), 0, x(t.end), 0);
      grad.addColorStop(0, prev ? clipColor(prev.colorIndex) : 'rgba(255,255,255,0.3)');
      grad.addColorStop(1, clipColor(clip.colorIndex));
      g.globalAlpha = 0.28; g.fillStyle = grad; g.fillRect(x(t.start), 18, x(t.end) - x(t.start), H - 18); g.globalAlpha = 1;
    }
    // Beats and bars (numbered as in the track).
    g.font = '10px system-ui, sans-serif'; g.textBaseline = 'top';
    const firstBeat = Math.ceil((from - s.gridOffset) / beat), lastBeat = Math.floor((to - s.gridOffset) / beat);
    for (let b = firstBeat; b <= lastBeat; b++) {
      const tt = s.gridOffset + b * beat, px = Math.round(x(tt)) + 0.5, isBar = ((b % 4) + 4) % 4 === 0;
      g.strokeStyle = isBar ? 'rgba(255,255,255,0.22)' : 'rgba(255,255,255,0.07)';
      g.beginPath(); g.moveTo(px, isBar ? 16 : 30); g.lineTo(px, H); g.stroke();
      if (isBar && W / ((to - from) / bar) > 22) {
        const sb = s.sourceBar(clip.id, tt + 1e-4);
        if (sb != null) { g.fillStyle = 'rgba(255,255,255,0.45)'; g.fillText(barLabel(Math.round(sb)), px + 3, 18); }
      }
    }
    // The three points the setting can pick.
    const marks: [number, string][] = k > 0 ? [[t.start, L('始まり', 'Start')], [t.switchAt, L('切り替わり', 'Switch')], [t.end, L('終わり', 'End')]] : [[t.start, L('曲の頭', 'Track start')]];
    let lastRight = -1;
    for (const [tt, label] of marks) {
      const px = Math.round(x(tt)) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,0.55)'; g.setLineDash([3, 3]);
      g.beginPath(); g.moveTo(px, 14); g.lineTo(px, H); g.stroke(); g.setLineDash([]);
      const w = g.measureText(label).width;
      const lx = Math.max(lastRight + 4, Math.min(W - w - 2, px - w / 2));
      g.fillStyle = 'rgba(255,255,255,0.75)'; g.fillText(label, lx, 2);
      lastRight = lx + w;
    }
    // The card: where it comes in, and how long it stays.
    const cx = x(t.card), accent = 'rgb(255,214,10)';
    if (shownFor > 0) {
      g.fillStyle = 'rgba(255,214,10,0.22)';
      g.fillRect(cx, H - 22, Math.max(2, x(t.card + shownFor) - cx), 16);
    }
    g.strokeStyle = accent; g.lineWidth = 2;
    g.beginPath(); g.moveTo(cx, 14); g.lineTo(cx, H); g.stroke(); g.lineWidth = 1;
    const tag = L('曲名カード', 'Name card'), tw = g.measureText(tag).width + 10;
    const tx = Math.min(W - tw, Math.max(0, cx - 1));
    g.fillStyle = accent; g.beginPath(); g.roundRect(tx, H - 22, tw, 16, 3); g.fill();
    g.fillStyle = '#000'; g.textBaseline = 'middle'; g.fillText(tag, tx + 5, H - 14);
  });
  if (!t) return null;
  const base = t.base;
  const drag = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const el = e.currentTarget, r = el.getBoundingClientRect();
    s.pushUndo();
    const place = (ev: { clientX: number; altKey: boolean }) => {
      const step = ev.altKey ? 0.25 : 1;
      const beats = Math.round((timeAt(ev.clientX - r.left) - base) / beat / step) * step;
      s.setInfoOffset(clip.id, beats, false);
    };
    place(e);
    el.setPointerCapture(e.pointerId);
    const move = (ev: PointerEvent) => place(ev);
    const up = () => { el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up);
  };
  return (
    <div className="card-strip" ref={sizeRef}>
      <canvas ref={canvas} className="card-strip-canvas" style={{ width: '100%', height: H, cursor: 'ew-resize', display: 'block' }}
        onPointerDown={drag} onDoubleClick={() => s.setInfoOffset(clip.id, 0)}
        title={L('ドラッグで曲名カードの位置を動かす（拍ごと。Alt で 1/4 拍）。ダブルクリックで戻す', 'Drag to move the name card (by beats; Alt: quarter beats). Double-click to put it back')} />
    </div>
  );
}
