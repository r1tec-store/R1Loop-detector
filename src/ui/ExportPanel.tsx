import { useRef, useState } from 'react';
import type { LoopCandidate } from '../engine/types';
import { encodeWav, extractLoop, repeatLoop } from '../engine/wav';
import { exportWithFfmpeg, resetFFmpeg, type ExportSpec } from '../media/ffmpeg';
import { useSession, allCandidates, type Bounds } from './session';
import { useSettings, setSettings } from '../settings';
import { fmtBytes } from './format';

type Target = 'av' | 'video' | 'audio' | 'original' | 'batch';
type Fmt = 'mp4' | 'webm' | 'wav' | 'mp3';

interface Done {
  name: string;
  url: string;
  size: number;
  note: string;
  ok: boolean;
}

export default function ExportPanel({ candidate }: { candidate: LoopCandidate | null }) {
  const selectedLabel = candidate ? `${candidate.stream} loop ${candidate.start.toFixed(2)}–${candidate.end.toFixed(2)} s` : 'no loop selected';
  const s = useSession();
  const st = useSettings();
  const media = s.media!;
  const info = media.info;
  const hasV = info.hasVideo && !!info.fps;
  const hasA = !!s.audio || info.hasAudio;
  const [target, setTarget] = useState<Target>(hasV && hasA ? 'av' : hasV ? 'video' : 'audio');
  const [fmt, setFmt] = useState<Fmt>(hasV ? 'mp4' : 'wav');
  const [mode, setMode] = useState<'accurate' | 'copy'>('accurate');
  const [repeat, setRepeat] = useState(1);
  const [progress, setProgress] = useState<{ f: number; label: string } | null>(null);
  const [done, setDone] = useState<Done[]>([]);
  const [err, setErr] = useState('');
  const abort = useRef<AbortController | null>(null);
  const checked = allCandidates(s.result).filter((c) => s.checked.includes(`${c.stream}:${c.id}`));

  const formats: Fmt[] = target === 'audio' ? ['wav', 'mp3'] : target === 'original' ? [] : target === 'batch' ? ['mp4', 'webm', 'wav', 'mp3'] : ['mp4', 'webm'];
  const f: Fmt = formats.includes(fmt) ? fmt : formats[0] ?? 'mp4';
  const base = media.file.name.replace(/\.[^.]+$/, '').replace(/[^\w.-]+/g, '_').slice(0, 60) || 'media';

  const push = (d: Done) => setDone((x) => [d, ...x]);

  const exportOne = async (b: Bounds, tgt: 'av' | 'video' | 'audio', format: Fmt, name: string) => {
    const fps = info.fps ?? 30;
    // fast path: WAV straight from decoded PCM (sample-accurate at the decode rate, no FFmpeg)
    if (tgt === 'audio' && format === 'wav' && s.audio) {
      const buf = s.audio.buffer;
      const sr = buf.sampleRate;
      const chans = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
      const a = Math.round(b.as * sr);
      const e = Math.round(b.ae * sr);
      let loop = extractLoop(chans, a, e, Math.round((st.exportAudioCrossfadeMs / 1000) * sr));
      if (repeat > 1) loop = repeatLoop(loop, repeat);
      const wav = encodeWav(loop, sr);
      const blob = new Blob([wav], { type: 'audio/wav' });
      push({
        name: `${name}.wav`,
        url: URL.createObjectURL(blob),
        size: blob.size,
        ok: true,
        note: `${e - a} samples × ${repeat} @ ${sr} Hz (decoded PCM${sr !== info.audioSampleRate && info.audioSampleRate ? `, source ${info.audioSampleRate} Hz` : ''}) · samples ${a}–${e}${st.exportAudioCrossfadeMs ? ` · ${st.exportAudioCrossfadeMs} ms equal-power crossfade` : ''}`,
      });
      return;
    }
    const spec: ExportSpec = {
      format,
      includeVideo: tgt !== 'audio' && hasV,
      includeAudio: tgt !== 'video' && info.hasAudio,
      startFrame: b.vs,
      endFrame: b.ve,
      fps,
      audioStart: b.as,
      audioEnd: b.ae,
      mode,
      repeat,
      videoCrossfadeFrames: st.exportVideoCrossfadeFrames,
      audioCrossfadeMs: st.exportAudioCrossfadeMs,
      maxHeight: st.exportMaxHeight,
      baseName: name,
    };
    if (spec.includeAudio && spec.includeVideo && !b.locked && Math.abs(b.ae - b.as - (b.ve - b.vs) / fps) > 0.002)
      throw new Error('Audio and video boundaries have different durations; lock them or export the streams separately.');
    const r = await exportWithFfmpeg(media.file, spec, (fr, label) => setProgress({ f: fr, label }), abort.current?.signal);
    const v = r.validation;
    push({
      name: r.fileName,
      url: URL.createObjectURL(r.blob),
      size: r.blob.size,
      ok: v.ok,
      note:
        (v.expectedFrames !== null ? `frames ${v.frames ?? '?'} / expected ${v.expectedFrames} · ` : '') +
        `duration ${v.durationSec?.toFixed(3) ?? '?'} s (measured by decoding the output)` +
        (mode === 'copy' ? ' · stream copy: cut on keyframes, not frame-accurate' : '') +
        (format === 'mp3' ? ' · MP3 adds encoder delay/padding (~25–50 ms); use WAV for sample-exact loops' : ''),
    });
  };

  const boundsOfCandidate = (c: LoopCandidate): Bounds => {
    const fps = info.fps ?? 30;
    const vs = c.video ? c.video.startFrame : Math.round(c.start * fps);
    const ve = c.video ? c.video.endFrame : Math.max(vs + 1, Math.round(c.end * fps));
    const as = c.stream === 'audio' && c.audio ? c.audio.startSample / c.audio.sampleRate : vs / fps;
    const ae = c.stream === 'audio' && c.audio ? c.audio.endSample / c.audio.sampleRate : ve / fps;
    return { vs, ve, as, ae, locked: c.stream !== 'audio' };
  };

  const run = async () => {
    setErr('');
    abort.current = new AbortController();
    try {
      if (target === 'original') {
        push({ name: media.file.name, url: URL.createObjectURL(media.file), size: media.file.size, ok: true, note: 'Original file, unaltered (no re-encoding).' });
        return;
      }
      setProgress({ f: 0, label: 'Preparing' });
      if (target === 'batch') {
        let i = 0;
        for (const c of checked) {
          i++;
          const tgt: 'av' | 'video' | 'audio' = f === 'wav' || f === 'mp3' ? 'audio' : c.stream === 'video' ? 'video' : c.stream === 'audio' && !hasV ? 'audio' : 'av';
          setProgress({ f: 0, label: `Loop ${i}/${checked.length}` });
          await exportOne(boundsOfCandidate(c), tgt, f, `${base}_${c.stream}_${c.id}_${c.start.toFixed(2)}s`);
        }
      } else {
        const b = s.bounds;
        if (!b) throw new Error('Select a loop first.');
        await exportOne(b, target, f, `${base}_loop_${(target === 'audio' ? b.as : b.vs / (info.fps ?? 30)).toFixed(3)}s`);
      }
    } catch (e) {
      const m = (e as Error).message;
      if (abort.current?.signal.aborted) {
        resetFFmpeg();
        setErr('Export cancelled.');
      } else setErr(m);
    } finally {
      setProgress(null);
    }
  };

  return (
    <div className="card col" data-testid="export-panel">
      <div className="row">
        <h3 style={{ margin: 0 }}>Export</h3>
        <span className="spacer" />
        <span className="tiny muted">{selectedLabel}</span>
      </div>
      <label className="field">
        What
        <select className="input" value={target} onChange={(e) => setTarget(e.target.value as Target)}>
          {hasV && hasA && <option value="av">Audio + video loop (edited boundaries)</option>}
          {hasV && <option value="video">Video loop only</option>}
          {hasA && <option value="audio">Audio loop only</option>}
          <option value="batch" disabled={!checked.length}>
            Selected loops ({checked.length}) — optimised boundaries
          </option>
          <option value="original">Complete original file (unaltered)</option>
        </select>
      </label>
      {formats.length > 0 && (
        <div className="row">
          <div className="seg">
            {formats.map((x) => (
              <button key={x} className={f === x ? 'on' : ''} onClick={() => setFmt(x)}>
                {x.toUpperCase()}
              </button>
            ))}
          </div>
          {!(target === 'audio' && f === 'wav') && (
            <div className="seg">
              <button className={mode === 'accurate' ? 'on' : ''} onClick={() => setMode('accurate')} title="Re-encode: frame/sample-exact">
                Frame-accurate
              </button>
              <button className={mode === 'copy' ? 'on' : ''} onClick={() => setMode('copy')} title="Stream copy: fast, original quality, cuts at keyframes">
                Fast copy
              </button>
            </div>
          )}
        </div>
      )}
      {target !== 'original' && (
        <div className="grid2">
          <label className="field">
            Repeat loop ×
            <input className="input" type="number" min={1} max={100} value={repeat} onChange={(e) => setRepeat(Math.max(1, Math.min(100, Number(e.target.value) || 1)))} />
          </label>
          {target !== 'audio' && hasV ? (
            <label className="field">
              Max height
              <select className="input" value={st.exportMaxHeight} onChange={(e) => setSettings({ exportMaxHeight: Number(e.target.value) })}>
                <option value={0}>Original</option>
                <option value={1080}>1080p</option>
                <option value={720}>720p</option>
                <option value={480}>480p</option>
              </select>
            </label>
          ) : (
            <span />
          )}
          {target !== 'audio' && hasV && mode === 'accurate' && (
            <label className="field">
              Video crossfade (frames, optional)
              <input
                className="input"
                type="number"
                min={0}
                max={60}
                value={st.exportVideoCrossfadeFrames}
                onChange={(e) => setSettings({ exportVideoCrossfadeFrames: Math.max(0, Math.min(60, Number(e.target.value) || 0)) })}
              />
            </label>
          )}
          <label className="field">
            Audio crossfade (ms, optional)
            <input
              className="input"
              type="number"
              min={0}
              max={1000}
              step={5}
              value={st.exportAudioCrossfadeMs}
              onChange={(e) => setSettings({ exportAudioCrossfadeMs: Math.max(0, Math.min(1000, Number(e.target.value) || 0)) })}
            />
          </label>
        </div>
      )}
      <p className="tiny muted" style={{ margin: 0 }}>
        {target === 'audio' && f === 'wav'
          ? 'WAV is written directly from the decoded PCM in your browser (instant).'
          : target === 'original'
            ? 'Downloads your original file byte-for-byte.'
            : 'Encoded locally with FFmpeg.wasm (single-threaded; HD re-encoding can take a while). Crossfades blend the natural continuation after the end into the loop head, keeping the loop length unchanged. The source is never modified.'}
      </p>
      <div className="row">
        <button className="btn primary" onClick={run} disabled={!!progress || (target === 'batch' && !checked.length)} data-testid="export-run">
          Export
        </button>
        {progress && (
          <button className="btn sm danger" onClick={() => abort.current?.abort()}>
            Cancel
          </button>
        )}
      </div>
      {progress && (
        <div>
          <div className="progress">
            <div style={{ width: `${progress.f * 100}%` }} />
          </div>
          <div className="tiny muted">{progress.label}</div>
        </div>
      )}
      {err && <div className="alert bad" style={{ whiteSpace: 'pre-wrap' }}>{err}</div>}
      {done.map((d) => (
        <div key={d.url} className={`alert ${d.ok ? 'good' : 'warn'}`} data-testid="export-result">
          <div className="row">
            <a href={d.url} download={d.name} style={{ fontWeight: 600 }}>
              ⬇ {d.name}
            </a>
            <span className="spacer" />
            <span className="tiny">{fmtBytes(d.size)}</span>
          </div>
          <div className="tiny" style={{ opacity: 0.85 }}>
            {d.ok ? '✓ ' : '⚠ '}
            {d.note}
          </div>
        </div>
      ))}
    </div>
  );
}
