// How the video visuals show each track's name: on or off, the format, how long it stays up, and the small caption
// afterwards. The same settings in the video export sheet and the live preview window.
import React from 'react';
import { L } from '../../core/i18n';
import { TrackInfoAt, TrackInfoAts, TrackInfoDurations, TrackInfoStyle, TrackInfoStyles, trackInfoAts, trackInfoDurations, trackInfoStyles } from '../../core/visuals';
import { Clip } from '../../core/models';
import { Fmt } from '../format';
import { useStore } from '../hooks';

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
  const at = <select className="track-info-at" value={set.at ?? 'switch'} disabled={off} title={L('曲名カードが出るタイミング（曲ごとに「曲」タブでずらせます）', 'When the card comes in (each track can move it in the Track tab)')}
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

/** A track's name card in the video: where it comes in, moved by beats or bars from what the settings say. */
export function TrackCardTiming({ clip }: { clip: Clip }) {
  const s = useStore();
  const off = clip.infoOffsetBeats ?? 0;
  const k = s.playableClips().findIndex(c => c.id === clip.id);
  const at = k >= 0 ? s.trackTimeline()[k]?.cardAt ?? null : null;
  const move = (d: number) => s.setInfoOffset(clip.id, off + d);
  const label = off === 0 ? L('設定どおり', 'As set') : Math.abs(off) % 4 === 0
    ? L(`${off > 0 ? '+' : '−'}${Math.abs(off) / 4}小節`, `${off > 0 ? '+' : '−'}${Math.abs(off) / 4} bar${Math.abs(off) === 4 ? '' : 's'}`)
    : L(`${off > 0 ? '+' : '−'}${Math.abs(off)}拍`, `${off > 0 ? '+' : '−'}${Math.abs(off)} beat${Math.abs(off) === 1 ? '' : 's'}`);
  return <>
    <div className="form-row">
      <span className="form-label">{TrackInfoAts.title(s.visualInfo.at ?? 'switch')}</span>
      <span className="stepbtns">
        <button title={L('1小節早く', '1 bar earlier')} onClick={() => move(-4)}>«</button>
        <button title={L('1拍早く', '1 beat earlier')} onClick={() => move(-1)}>‹</button>
        <button title={L('1拍遅く', '1 beat later')} onClick={() => move(1)}>›</button>
        <button title={L('1小節遅く', '1 bar later')} onClick={() => move(4)}>»</button>
      </span>
      <span className="mono track-card-offset">{label}</span>
      {off !== 0 && <button className="btn small" onClick={() => s.setInfoOffset(clip.id, 0)}>{L('戻す', 'Reset')}</button>}
    </div>
    {at != null && <div className="form-row"><span className="form-label" />
      <span className="caption">{L(`ミックスの ${Fmt.time(at)} に出ます`, `Comes in at ${Fmt.time(at)} in the mix`)}</span>
      <button className="btn small" title={L('カードが出る少し前から再生', 'Play from just before the card')} onClick={() => { s.seek(Math.max(0, s.tempoMap.referenceAtReal(Math.max(0, at - 2)))); void s.play(); }}>▶ {L('ここから試聴', 'Play from here')}</button>
    </div>}
  </>;
}
